"""Batched OpenAI-compatible LLM website audit & redesign-lead rater."""

from __future__ import annotations

import hashlib
import json
import logging
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, Field

from busyscrape.config import RateConfig
from busyscrape.db import Database
from busyscrape.enricher import (
    build_enriched_records,
    cohort_group_key,
    format_cohort_header,
    format_compact_site_for_batch,
)
from busyscrape.exporter import load_prompt_template
from busyscrape.llm_client import ChatResponse, ChatUsage, OpenAICompatClient, extract_json_object
from busyscrape.logging_utils import PeriodicLogger
from busyscrape.progress import ProgressTracker, format_duration

logger = logging.getLogger(__name__)

RATE_BATCH_ADDENDUM = (
    "BATCHED EVALUATION INSTRUCTIONS:\n"
    "You will receive one or more Riga business websites grouped under shared `COHORT:` headers "
    'and labeled by string keys `"0"`, `"1"`, etc. Evaluate each website independently using the '
    "rubric above.\n"
    "Keep lists concise: 2-4 `niche_tags`, 1-4 `issues`, 1-4 `opportunities`, and 1-2 sentences for `summary`.\n"
    'Return ONLY a valid JSON object of the form {"ratings": {"0": {...}, "1": {...}, ...}} '
    "with the exact same string keys and each value matching the schema above."
)


class SiteSubScores(BaseModel):
    """Component sub-scores (1–100) returned by the rating LLM."""

    design_modernity: int = Field(ge=1, le=100)
    ux_mobile: int = Field(ge=1, le=100)
    technical_seo: int = Field(ge=1, le=100)
    conversion_readiness: int = Field(ge=1, le=100)


class SiteRatingResult(BaseModel):
    """Validated structured website audit & redesign-lead rating."""

    overall_score: int = Field(ge=1, le=100)
    lead_tier: Literal["hot_lead", "good_lead", "moderate", "low_priority", "skip"]
    site_quality_score: int = Field(ge=1, le=100)
    sub_scores: SiteSubScores
    business_type: str = Field(min_length=1)
    niche_tags: list[str] = Field(default_factory=list)
    issues: list[str] = Field(default_factory=list)
    opportunities: list[str] = Field(default_factory=list)
    summary: str = Field(min_length=1)


@dataclass
class RateSummary:
    """Aggregate counters and token/cache/cost metrics returned by ``run_rate``."""

    total_candidates: int = 0
    cache_hits: int = 0
    rated_api: int = 0
    errors: int = 0
    batches_sent: int = 0
    api_requests: int = 0
    fallback_requests: int = 0
    prompt_tokens: int = 0
    cached_tokens: int = 0
    completion_tokens: int = 0
    cost_usd: float | None = None

    @property
    def cache_hit_rate_pct(self) -> float:
        if self.prompt_tokens <= 0:
            return 0.0
        return round((self.cached_tokens / self.prompt_tokens) * 100.0, 1)


@dataclass(frozen=True)
class _BatchWorkOutcome:
    resolved: list[tuple[dict[str, Any], SiteRatingResult, str]]
    failed: list[tuple[dict[str, Any], str, str | None]]
    api_reqs: int
    fallback_reqs: int
    prompt_tokens: int
    cached_tokens: int
    completion_tokens: int
    cost_usd: float | None


def _call_llm(
    llm: Any,
    *,
    system_prompt: str,
    user_prompt: str,
) -> ChatResponse:
    if hasattr(llm, "chat_with_usage"):
        return llm.chat_with_usage(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            temperature=0.1,
            json_mode=True,
        )
    content = llm.chat(
        system_prompt=system_prompt,
        user_prompt=user_prompt,
        temperature=0.1,
        json_mode=True,
    )
    return ChatResponse(content=content, usage=ChatUsage())


def _build_batch_user_prompt(batch_records: list[dict[str, Any]]) -> str:
    sections: list[str] = []
    prev_cohort: tuple[Any, ...] | None = None
    for idx, rec in enumerate(batch_records):
        ckey = cohort_group_key(rec)
        if ckey != prev_cohort:
            sections.append(format_cohort_header(rec))
            prev_cohort = ckey
        site_block = format_compact_site_for_batch(rec)
        sections.append(f'["{idx}"]\n{site_block}')
    return "\n\n".join(sections)


def _pack_rate_batches(
    records: list[dict[str, Any]],
    *,
    batch_size: int,
    batch_max_chars: int,
) -> list[list[dict[str, Any]]]:
    max_items = max(1, batch_size)
    max_chars = max(1, batch_max_chars)
    batches: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_chars = 0
    prev_cohort: tuple[Any, ...] | None = None

    for rec in records:
        ckey = cohort_group_key(rec)
        site_len = len(format_compact_site_for_batch(rec)) + 8
        header_len = len(format_cohort_header(rec)) + 2 if ckey != prev_cohort else 0
        added = site_len + header_len
        if cur and (len(cur) >= max_items or (cur_chars + added) > max_chars):
            batches.append(cur)
            cur = []
            cur_chars = 0
            header_len = len(format_cohort_header(rec)) + 2
            added = site_len + header_len
        cur.append(rec)
        cur_chars += added
        prev_cohort = ckey

    if cur:
        batches.append(cur)
    return batches


def _parse_batch_ratings(
    raw_text: str,
    expected_keys: list[str],
) -> tuple[dict[str, tuple[SiteRatingResult, str]], dict[str, str]]:
    obj = extract_json_object(raw_text)
    if isinstance(obj.get("ratings"), dict):
        mapping: dict[str, Any] = obj["ratings"]
    elif len(expected_keys) == 1 and "overall_score" in obj:
        mapping = {expected_keys[0]: obj}
    else:
        mapping = obj

    valid: dict[str, tuple[SiteRatingResult, str]] = {}
    errors: dict[str, str] = {}
    for k in expected_keys:
        item = mapping.get(k)
        if not isinstance(item, dict):
            errors[k] = f"Missing or non-object rating for key '{k}'"
            continue
        try:
            parsed = SiteRatingResult.model_validate(item)
            valid[k] = (parsed, json.dumps(item, ensure_ascii=False))
        except Exception as exc:
            errors[k] = f"Validation failed for key '{k}': {exc}"
    return valid, errors


def _rate_single_item(
    llm: Any,
    rec: dict[str, Any],
    *,
    single_prompt: str,
) -> tuple[SiteRatingResult | None, str | None, str | None, ChatUsage]:
    try:
        resp = _call_llm(
            llm,
            system_prompt=single_prompt,
            user_prompt=rec["llm_input_text"],
        )
        obj = extract_json_object(resp.content)
        parsed = SiteRatingResult.model_validate(obj)
        return parsed, json.dumps(obj, ensure_ascii=False), None, resp.usage
    except Exception as exc:
        return None, None, str(exc), ChatUsage()


def _process_batch(
    llm: Any,
    batch_records: list[dict[str, Any]],
    *,
    single_prompt: str,
    batch_prompt: str,
) -> _BatchWorkOutcome:
    if len(batch_records) == 1:
        rec = batch_records[0]
        parsed, raw_json, err, usage = _rate_single_item(llm, rec, single_prompt=single_prompt)
        if parsed and raw_json:
            return _BatchWorkOutcome([(rec, parsed, raw_json)], [], 1, 0, usage.prompt_tokens, usage.cached_tokens, usage.completion_tokens, usage.cost_usd)
        return _BatchWorkOutcome([], [(rec, err or "unknown error", None)], 1, 0, usage.prompt_tokens, usage.cached_tokens, usage.completion_tokens, usage.cost_usd)

    keys = [str(i) for i in range(len(batch_records))]
    user_prompt = _build_batch_user_prompt(batch_records)
    resolved: list[tuple[dict[str, Any], SiteRatingResult, str]] = []
    failed: list[tuple[dict[str, Any], str, str | None]] = []
    api_reqs = 0
    fb_reqs = 0
    p_tok = c_tok = out_tok = 0
    cost_sum: float | None = None

    try:
        resp = _call_llm(llm, system_prompt=batch_prompt, user_prompt=user_prompt)
        api_reqs += 1
        p_tok += resp.usage.prompt_tokens
        c_tok += resp.usage.cached_tokens
        out_tok += resp.usage.completion_tokens
        if resp.usage.cost_usd is not None:
            cost_sum = (cost_sum or 0.0) + resp.usage.cost_usd
        valid, errors = _parse_batch_ratings(resp.content, keys)
        for k, (parsed, raw_json) in valid.items():
            resolved.append((batch_records[int(k)], parsed, raw_json))
        missing_indices = [int(k) for k in errors]
    except Exception as exc:
        logger.debug("Batch LLM call failed (%s); falling back to single-item calls", exc)
        missing_indices = list(range(len(batch_records)))

    # Automatic single-item fallback for any missing or malformed keys
    for idx in missing_indices:
        rec = batch_records[idx]
        parsed, raw_json, err, usage = _rate_single_item(llm, rec, single_prompt=single_prompt)
        fb_reqs += 1
        p_tok += usage.prompt_tokens
        c_tok += usage.cached_tokens
        out_tok += usage.completion_tokens
        if usage.cost_usd is not None:
            cost_sum = (cost_sum or 0.0) + usage.cost_usd
        if parsed and raw_json:
            resolved.append((rec, parsed, raw_json))
        else:
            failed.append((rec, err or "single-item fallback failed", None))

    return _BatchWorkOutcome(resolved, failed, api_reqs, fb_reqs, p_tok, c_tok, out_tok, cost_sum)


def run_rate(
    db: Database,
    config: RateConfig,
    *,
    llm_client: Any | None = None,
) -> RateSummary:
    """Evaluate active Riga websites with an OpenAI-compatible LLM and cache ratings."""
    single_prompt = load_prompt_template(config.prompt_path)
    batch_prompt = f"{single_prompt}\n\n{RATE_BATCH_ADDENDUM}"
    prompt_hash = hashlib.sha256(single_prompt.encode("utf-8")).hexdigest()[:16]

    records = build_enriched_records(
        db,
        include_inactive=False,
        neighborhood=config.neighborhood,
        category=config.category,
        cms=config.cms,
        limit=config.limit,
    )
    summary = RateSummary(total_candidates=len(records))

    pending: list[dict[str, Any]] = []
    for rec in records:
        if not config.force and db.has_cached_rating(
            domain_key=rec["domain_key"],
            payload_hash=rec["payload_hash"],
            prompt_hash=prompt_hash,
            model=config.model,
        ):
            summary.cache_hits += 1
        else:
            pending.append(rec)

    if config.dry_run:
        logger.info(
            "Rate dry-run: total=%d, cache_hits=%d, pending_api=%d, model=%s",
            summary.total_candidates,
            summary.cache_hits,
            len(pending),
            config.model,
        )
        return summary

    if not pending:
        logger.info("All %d candidate domain(s) already cached for model=%s.", summary.total_candidates, config.model)
        return summary

    pending.sort(key=cohort_group_key)
    batches = _pack_rate_batches(
        pending,
        batch_size=config.batch_size,
        batch_max_chars=config.batch_max_chars,
    )
    summary.batches_sent = len(batches)

    run_id = db.start_rate_run(
        model=config.model,
        prompt_hash=prompt_hash,
        scope={
            "neighborhood": config.neighborhood,
            "category": config.category,
            "cms": config.cms,
            "limit": config.limit,
        },
        total_candidates=summary.total_candidates,
    )

    llm = llm_client or OpenAICompatClient(
        api_base=config.api_base,
        api_key=config.api_key,
        model=config.model,
        extra_headers=config.extra_headers,
        timeout=config.timeout,
        max_retries=config.max_retries,
        session_id=config.session_id or f"busyscrape-{prompt_hash}",
        prompt_cache_key=f"busyscrape:{prompt_hash}:{config.model}",
    )

    tracker = ProgressTracker(total=len(pending))
    throttle = PeriodicLogger(every_n=10, interval_sec=2.0)

    try:
        with ThreadPoolExecutor(max_workers=max(1, config.concurrency)) as pool:
            in_flight: dict[Future[_BatchWorkOutcome], int] = {}
            it = iter(enumerate(batches))
            max_q = max(2, config.concurrency * 2)

            while True:
                while len(in_flight) < max_q:
                    try:
                        bidx, batch = next(it)
                    except StopIteration:
                        break
                    fut = pool.submit(
                        _process_batch,
                        llm,
                        batch,
                        single_prompt=single_prompt,
                        batch_prompt=batch_prompt,
                    )
                    in_flight[fut] = bidx

                if not in_flight:
                    break

                done, _ = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
                for fut in done:
                    in_flight.pop(fut)
                    outcome = fut.result()
                    summary.api_requests += outcome.api_reqs
                    summary.fallback_requests += outcome.fallback_reqs
                    summary.prompt_tokens += outcome.prompt_tokens
                    summary.cached_tokens += outcome.cached_tokens
                    summary.completion_tokens += outcome.completion_tokens
                    if outcome.cost_usd is not None:
                        summary.cost_usd = (summary.cost_usd or 0.0) + outcome.cost_usd

                    for rec, parsed, raw_json in outcome.resolved:
                        db.save_rating(
                            domain_key=rec["domain_key"],
                            payload_hash=rec["payload_hash"],
                            prompt_hash=prompt_hash,
                            model=config.model,
                            rating=parsed.model_dump(),
                            raw_response_json=raw_json,
                        )
                        summary.rated_api += 1

                    for rec, err_msg, raw_resp in outcome.failed:
                        db.log_rating_error(
                            run_id=run_id,
                            domain_key=rec["domain_key"],
                            model=config.model,
                            prompt_hash=prompt_hash,
                            error_message=err_msg,
                            raw_response=raw_resp,
                        )
                        summary.errors += 1

                    tracker.update(len(outcome.resolved) + len(outcome.failed))
                    if throttle.should_log(tracker.completed, tracker.total):
                        logger.info(
                            "[Rate %s] rated=%d errors=%d | %s",
                            tracker.format_count(),
                            summary.rated_api,
                            summary.errors,
                            tracker.format_metrics("sites"),
                        )

        db.finish_rate_run(run_id, status="completed", summary=summary)
    except Exception:
        db.finish_rate_run(run_id, status="failed", summary=summary)
        raise

    logger.info(
        "Rate complete in %s: rated=%d, cache_hits=%d, errors=%d, tokens_in=%d (cached=%.1f%%), tokens_out=%d",
        format_duration(tracker.elapsed()),
        summary.rated_api,
        summary.cache_hits,
        summary.errors,
        summary.prompt_tokens,
        summary.cache_hit_rate_pct,
        summary.completion_tokens,
    )
    return summary
