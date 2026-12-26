"""Pluggable web-search provider adapters for missing-website discovery."""

from __future__ import annotations

import logging
import random
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any, Protocol

import requests
from requests.adapters import HTTPAdapter

logger = logging.getLogger(__name__)

DEFAULT_SEARCH_RATE_LIMITS: dict[str, float] = {
    "brave": 50.0,
    "serper": 20.0,
    "tavily": 10.0,
    "searxng": 10.0,
}


def get_default_search_rate_limit(provider_name: str | None) -> float:
    """Return the default max requests/sec for ``provider_name``."""
    if not provider_name:
        return 10.0
    return DEFAULT_SEARCH_RATE_LIMITS.get(provider_name.strip().lower(), 10.0)


@dataclass(frozen=True)
class SearchResult:
    """Single organic search result returned by a search adapter."""

    title: str
    url: str
    snippet: str = ""


class SearchProvider(Protocol):
    """Protocol implemented by all web-search adapters."""

    name: str

    def search(self, query: str, count: int = 5) -> list[SearchResult]: ...


def _raise_for_status(resp: requests.Response) -> None:
    try:
        resp.raise_for_status()
    except requests.HTTPError as exc:
        body = (getattr(resp, "text", "") or "").strip().replace("\n", " ")
        if body:
            raise requests.HTTPError(f"{exc} — {body[:300]}", response=resp) from exc
        raise


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    raw = str(header_value).strip()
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


class _HttpSearchBase:
    """Shared thread-local connection pool, cooldown, and 429/5xx retry logic."""

    name: str = "search"

    def __init__(self, *, timeout: float = 15.0, max_retries: int = 3) -> None:
        self.timeout = timeout
        self.max_retries = max(0, int(max_retries))
        self._local = threading.local()
        self._cooldown_lock = threading.Lock()
        self._cooldown_until = 0.0
        self._retries = 0

    @property
    def retries(self) -> int:
        with self._cooldown_lock:
            return self._retries

    @property
    def session(self) -> requests.Session:
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            adapter = HTTPAdapter(pool_connections=64, pool_maxsize=64)
            sess.mount("https://", adapter)
            sess.mount("http://", adapter)
            self._local.session = sess
        return sess

    def _wait_for_cooldown(self) -> None:
        with self._cooldown_lock:
            remaining = self._cooldown_until - time.monotonic()
        if remaining > 0:
            time.sleep(remaining)

    def _record_retry_cooldown(self, wait_sec: float) -> float:
        with self._cooldown_lock:
            self._retries += 1
            now = time.monotonic()
            target = now + max(0.0, wait_sec)
            if target > self._cooldown_until:
                self._cooldown_until = target
            return max(0.0, self._cooldown_until - now)

    def _increment_retry(self) -> None:
        with self._cooldown_lock:
            self._retries += 1

    def _request(self, method: str, url: str, **kwargs: Any) -> requests.Response:
        kwargs.setdefault("timeout", self.timeout)
        last_exc: Exception | None = None
        for attempt in range(self.max_retries + 1):
            self._wait_for_cooldown()
            try:
                resp = self.session.request(method, url, **kwargs)
                status = getattr(resp, "status_code", 200)
                if status == 429:
                    if attempt >= self.max_retries:
                        _raise_for_status(resp)
                    headers = getattr(resp, "headers", {}) or {}
                    retry_after = _parse_retry_after(
                        headers.get("Retry-After") or headers.get("X-RateLimit-Reset")
                    )
                    base = retry_after if retry_after is not None else min(30.0, 0.5 * (2**attempt))
                    jitter = 0.0 if retry_after == 0.0 else random.uniform(0.05, 0.35)
                    wait_sec = self._record_retry_cooldown(base + jitter)
                    logger.warning(
                        "[%s] HTTP 429 rate-limited; backing off %.2fs (attempt %d/%d)",
                        self.name,
                        wait_sec,
                        attempt + 1,
                        self.max_retries,
                    )
                    if wait_sec > 0:
                        time.sleep(wait_sec)
                    continue
                if status in (500, 502, 503, 504):
                    if attempt >= self.max_retries:
                        _raise_for_status(resp)
                    self._increment_retry()
                    wait_sec = min(16.0, 0.5 * (2**attempt)) + random.uniform(0.05, 0.3)
                    logger.warning(
                        "[%s] HTTP %d transient error; retrying in %.2fs (attempt %d/%d)",
                        self.name,
                        status,
                        wait_sec,
                        attempt + 1,
                        self.max_retries,
                    )
                    time.sleep(wait_sec)
                    continue
                _raise_for_status(resp)
                return resp
            except (requests.Timeout, requests.ConnectionError) as exc:
                last_exc = exc
                if attempt >= self.max_retries:
                    raise
                self._increment_retry()
                wait_sec = min(16.0, 0.5 * (2**attempt)) + random.uniform(0.05, 0.3)
                logger.warning(
                    "[%s] Network error (%s); retrying in %.2fs (attempt %d/%d)",
                    self.name,
                    exc,
                    wait_sec,
                    attempt + 1,
                    self.max_retries,
                )
                time.sleep(wait_sec)
        assert last_exc is not None
        raise last_exc


class BraveSearchProvider(_HttpSearchBase):
    """Brave Search Web API adapter."""

    name = "brave"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://api.search.brave.com/res/v1/web/search",
        timeout: float = 15.0,
        country: str | None = "ALL",
        max_retries: int = 3,
    ) -> None:
        super().__init__(timeout=timeout, max_retries=max_retries)
        self.api_key = api_key
        self.base_url = base_url
        self.country = country

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        params: dict[str, object] = {"q": query, "count": count}
        if self.country:
            params["country"] = self.country
        resp = self._request(
            "GET",
            self.base_url,
            params=params,
            headers={
                "Accept": "application/json",
                "Accept-Encoding": "gzip",
                "X-Subscription-Token": self.api_key,
            },
        )
        data = resp.json()
        items = (data.get("web") or {}).get("results") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("description") or ""),
            )
            for it in items
            if it.get("url")
        ]


class SerperSearchProvider(_HttpSearchBase):
    """Serper.dev Google SERP API adapter."""

    name = "serper"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://google.serper.dev/search",
        timeout: float = 15.0,
        max_retries: int = 3,
    ) -> None:
        super().__init__(timeout=timeout, max_retries=max_retries)
        self.api_key = api_key
        self.base_url = base_url

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = self._request(
            "POST",
            self.base_url,
            json={"q": query, "gl": "lv", "num": count},
            headers={"X-API-KEY": self.api_key, "Content-Type": "application/json"},
        )
        data = resp.json()
        items = data.get("organic") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("link") or ""),
                snippet=str(it.get("snippet") or ""),
            )
            for it in items
            if it.get("link")
        ]


class TavilySearchProvider(_HttpSearchBase):
    """Tavily Search API adapter."""

    name = "tavily"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://api.tavily.com/search",
        timeout: float = 15.0,
        max_retries: int = 3,
    ) -> None:
        super().__init__(timeout=timeout, max_retries=max_retries)
        self.api_key = api_key
        self.base_url = base_url

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = self._request(
            "POST",
            self.base_url,
            json={"api_key": self.api_key, "query": query, "max_results": count},
        )
        data = resp.json()
        items = data.get("results") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("content") or ""),
            )
            for it in items
            if it.get("url")
        ]


class SearXNGSearchProvider(_HttpSearchBase):
    """Self-hosted SearXNG JSON API adapter (no API key required)."""

    name = "searxng"

    def __init__(
        self,
        *,
        base_url: str = "http://localhost:8080",
        timeout: float = 15.0,
        max_retries: int = 3,
    ) -> None:
        super().__init__(timeout=timeout, max_retries=max_retries)
        self.base_url = base_url.rstrip("/")

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = self._request(
            "GET",
            f"{self.base_url}/search",
            params={"q": query, "format": "json"},
        )
        data = resp.json()
        items = (data.get("results") or [])[:count]
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("content") or ""),
            )
            for it in items
            if it.get("url")
        ]


def build_search_provider(
    provider_name: str,
    *,
    api_key: str | None = None,
    base_url: str | None = None,
    timeout: float = 15.0,
    max_retries: int = 3,
) -> SearchProvider:
    """Instantiate a ``SearchProvider`` adapter by name."""
    name = provider_name.strip().lower()
    if name == "brave":
        if not api_key:
            raise ValueError("Brave Search requires an API key (BRAVE_API_KEY or --api-key)")
        return BraveSearchProvider(
            api_key=api_key,
            base_url=base_url or "https://api.search.brave.com/res/v1/web/search",
            timeout=timeout,
            max_retries=max_retries,
        )
    if name == "serper":
        if not api_key:
            raise ValueError("Serper Search requires an API key (SERPER_API_KEY or --api-key)")
        return SerperSearchProvider(
            api_key=api_key,
            base_url=base_url or "https://google.serper.dev/search",
            timeout=timeout,
            max_retries=max_retries,
        )
    if name == "tavily":
        if not api_key:
            raise ValueError("Tavily Search requires an API key (TAVILY_API_KEY or --api-key)")
        return TavilySearchProvider(
            api_key=api_key,
            base_url=base_url or "https://api.tavily.com/search",
            timeout=timeout,
            max_retries=max_retries,
        )
    if name == "searxng":
        return SearXNGSearchProvider(
            base_url=base_url or "http://localhost:8080",
            timeout=timeout,
            max_retries=max_retries,
        )
    raise ValueError(f"Unsupported search provider: {provider_name}")
