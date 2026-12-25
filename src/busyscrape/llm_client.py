"""Lightweight OpenAI-compatible Chat Completions HTTP client."""

from __future__ import annotations

import json
import logging
import random
import re
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

import requests
from requests.adapters import HTTPAdapter

logger = logging.getLogger(__name__)

_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


@dataclass(frozen=True)
class ChatUsage:
    """Token, prompt-cache, and cost metrics returned by an OpenAI-compatible API."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    cached_tokens: int = 0
    cost_usd: float | None = None


@dataclass(frozen=True)
class ChatResponse:
    """Assistant message content paired with parsed ``ChatUsage`` metrics."""

    content: str
    usage: ChatUsage


def _to_int(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    if isinstance(val, (int, float)):
        return max(0, int(val))
    return 0


def extract_usage(data: dict[str, Any]) -> ChatUsage:
    """Extract token, cached-token, and cost metrics from a completion payload."""
    usage = data.get("usage")
    if not isinstance(usage, dict):
        return ChatUsage()

    prompt_tokens = _to_int(usage.get("prompt_tokens"))
    completion_tokens = _to_int(usage.get("completion_tokens"))
    total_tokens = _to_int(usage.get("total_tokens")) or (prompt_tokens + completion_tokens)

    cached_tokens = 0
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict) and details.get("cached_tokens") is not None:
        cached_tokens = _to_int(details.get("cached_tokens"))
    elif usage.get("prompt_cache_hit_tokens") is not None:
        cached_tokens = _to_int(usage.get("prompt_cache_hit_tokens"))
    elif usage.get("cache_read_input_tokens") is not None:
        cached_tokens = _to_int(usage.get("cache_read_input_tokens"))

    raw_cost = usage.get("cost")
    cost_usd = float(raw_cost) if isinstance(raw_cost, (int, float)) and not isinstance(raw_cost, bool) else None

    return ChatUsage(
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cached_tokens=cached_tokens,
        cost_usd=cost_usd,
    )


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    raw = header_value.strip()
    if not raw:
        return None
    try:
        return max(0.0, min(120.0, float(raw)))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, min(120.0, (dt - datetime.now(timezone.utc)).total_seconds()))
    except (TypeError, ValueError):
        return None


def extract_json_object(text: str) -> dict[str, Any]:
    """Parse a JSON object from an LLM response, stripping optional markdown fences."""
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = _FENCE_RE.sub("", cleaned).strip()
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict):
            return obj
    except json.JSONDecodeError:
        pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        obj = json.loads(cleaned[start : end + 1])
        if isinstance(obj, dict):
            return obj
    raise ValueError("Response did not contain a valid JSON object")


class OpenAICompatClient:
    """Minimal ``requests``-based client for OpenAI-compatible ``/chat/completions`` APIs."""

    def __init__(
        self,
        *,
        api_base: str,
        api_key: str | None,
        model: str,
        extra_headers: dict[str, str] | None = None,
        timeout: float = 60.0,
        max_retries: int = 4,
        session_id: str | None = None,
        prompt_cache_key: str | None = None,
    ) -> None:
        self.endpoint = f"{api_base.rstrip('/')}/chat/completions"
        self.api_key = api_key
        self.model = model
        self.extra_headers = dict(extra_headers) if extra_headers else {}
        self.timeout = timeout
        self.max_retries = max(0, max_retries)
        self.session_id = session_id[:256] if session_id else None
        self.prompt_cache_key = prompt_cache_key[:128] if prompt_cache_key else None
        self._local = threading.local()
        self._cooldown_lock = threading.Lock()
        self._cooldown_until = 0.0
        self._consecutive_429s = 0
        self._supports_prompt_cache_key = True
        self._supports_response_format = True

    @property
    def session(self) -> requests.Session:
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            adapter = HTTPAdapter(pool_connections=16, pool_maxsize=16)
            sess.mount("https://", adapter)
            sess.mount("http://", adapter)
            self._local.session = sess
        return sess

    def _wait_for_cooldown(self) -> None:
        with self._cooldown_lock:
            remaining = self._cooldown_until - time.monotonic()
        if remaining > 0:
            time.sleep(remaining)

    def _record_429(self, retry_after_header: str | None, attempt: int) -> float:
        retry_after = _parse_retry_after(retry_after_header)
        with self._cooldown_lock:
            self._consecutive_429s += 1
            exp_step = min(6, max(attempt, self._consecutive_429s - 1))
            base = retry_after if retry_after is not None else min(60.0, float(2**exp_step))
            wait_sec = base + random.uniform(0.1, 0.8)
            now = time.monotonic()
            target = now + wait_sec
            if target > self._cooldown_until:
                self._cooldown_until = target
            return max(0.0, self._cooldown_until - now)

    def _reset_429_streak(self) -> None:
        with self._cooldown_lock:
            self._consecutive_429s = 0

    def chat_with_usage(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        temperature: float = 0.1,
        json_mode: bool = False,
        max_tokens: int | None = None,
    ) -> ChatResponse:
        endpoint_lower = self.endpoint.lower()
        is_openrouter = "openrouter.ai" in endpoint_lower
        is_openai = "api.openai.com" in endpoint_lower

        headers: dict[str, str] = {"Content-Type": "application/json"}
        if self.extra_headers:
            headers.update(self.extra_headers)
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if is_openrouter and self.session_id:
            headers["x-session-id"] = self.session_id

        payload: dict[str, Any] = {
            "model": self.model,
            "temperature": temperature,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        if json_mode and self._supports_response_format:
            payload["response_format"] = {"type": "json_object"}
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        if (is_openrouter or is_openai) and self.prompt_cache_key and self._supports_prompt_cache_key:
            payload["prompt_cache_key"] = self.prompt_cache_key

        last_exc: Exception | None = None
        for attempt in range(self.max_retries + 1):
            self._wait_for_cooldown()
            try:
                resp = self.session.post(
                    self.endpoint,
                    headers=headers,
                    json=payload,
                    timeout=self.timeout,
                )
                if resp.status_code == 400 and "prompt_cache_key" in payload:
                    self._supports_prompt_cache_key = False
                    payload.pop("prompt_cache_key", None)
                    resp = self.session.post(self.endpoint, headers=headers, json=payload, timeout=self.timeout)
                if resp.status_code == 400 and "response_format" in payload:
                    self._supports_response_format = False
                    payload.pop("response_format", None)
                    resp = self.session.post(self.endpoint, headers=headers, json=payload, timeout=self.timeout)
                if resp.status_code == 429:
                    if attempt >= self.max_retries:
                        resp.raise_for_status()
                    backoff = self._record_429(resp.headers.get("Retry-After"), attempt)
                    time.sleep(backoff)
                    continue
                if resp.status_code in (500, 502, 503, 504):
                    if attempt >= self.max_retries:
                        resp.raise_for_status()
                    time.sleep((2**attempt) + random.uniform(0.1, 0.8))
                    continue
                resp.raise_for_status()
                self._reset_429_streak()
                data = resp.json()
                content = str(data["choices"][0]["message"]["content"]).strip()
                usage = extract_usage(data)
                return ChatResponse(content=content, usage=usage)
            except (requests.RequestException, KeyError, IndexError, ValueError) as exc:
                last_exc = exc
                if attempt >= self.max_retries:
                    raise
                time.sleep((2**attempt) + random.uniform(0.1, 0.8))
        assert last_exc is not None
        raise last_exc

    def chat(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        temperature: float = 0.1,
        json_mode: bool = False,
        max_tokens: int | None = None,
    ) -> str:
        return self.chat_with_usage(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            temperature=temperature,
            json_mode=json_mode,
            max_tokens=max_tokens,
        ).content

    def test_connection(self) -> tuple[bool, str]:
        t0 = time.monotonic()
        orig = self.max_retries
        self.max_retries = 0
        try:
            reply = self.chat(
                system_prompt="Reply with OK.",
                user_prompt="ping",
                temperature=0.0,
                json_mode=False,
                max_tokens=16,
            )
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            return True, f"OK ({elapsed_ms:.0f}ms) -> {reply[:40]!r}"
        except Exception as exc:
            return False, str(exc)
        finally:
            self.max_retries = orig
