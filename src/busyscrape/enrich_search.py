"""Missing-website search enrichment and homepage verification."""

from __future__ import annotations

import hashlib
import logging
import re
import threading
import time
from collections import deque
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import urlparse

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter

from busyscrape.config import SearchConfig
from busyscrape.db import Database, utc_now_iso
from busyscrape.filters import fold_latvian, load_filters_config, normalize_business_name
from busyscrape.logging_utils import PeriodicLogger
from busyscrape.progress import ProgressTracker, format_duration
from busyscrape.search_providers import (
    SearchProvider,
    SearchResult,
    build_search_provider,
    get_default_search_rate_limit,
)
from busyscrape.url_utils import NormalizedUrl, normalize_url

logger = logging.getLogger(__name__)

_POSTCODE_RE = re.compile(r"\blv[- ]?10\d\d\b", re.IGNORECASE)
_FETCH_LOCAL = threading.local()


@dataclass
class SearchSummary:
    """Aggregate counts returned by ``run_search_enrichment``."""

    candidates_total: int = 0
    cache_hits: int = 0
    api_queries: int = 0
    matched_high: int = 0
    matched_medium: int = 0
    rejected: int = 0
    errors: int = 0
    retries: int = 0
    elapsed_sec: float = 0.0


@dataclass
class _SearchTask:
    qhash: str
    query: str
    places: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class _SearchFetchOutcome:
    task: _SearchTask
    results: list[SearchResult]
    elapsed_ms: float
    error: str | None = None


@dataclass
class _VerifyJob:
    place: dict[str, Any]
    query: str
    total_results: int
    surviving: list[NormalizedUrl]
    from_cache: bool
    search_ms: float | None = None


@dataclass
class _VerifyOutcome:
    job: _VerifyJob
    matched_norm: NormalizedUrl | None
    score: int
    confidence: str
    signals: list[str]
    attempts: list[str]
    elapsed_ms: float


class _RateLimiter:
    """Thread-safe smooth pacer that spaces requests at ``rate_per_sec``."""

    def __init__(self, rate_per_sec: float | None) -> None:
        self.rate_per_sec = rate_per_sec if (rate_per_sec is not None and rate_per_sec > 0) else None
        self._interval = (1.0 / self.rate_per_sec) if self.rate_per_sec else 0.0
        self._lock = threading.Lock()
        self._next_allowed = 0.0

    def acquire(self) -> None:
        if self._interval <= 0.0:
            return
        with self._lock:
            now = time.monotonic()
            scheduled = max(now, self._next_allowed)
            self._next_allowed = scheduled + self._interval
            wait_sec = scheduled - now
        if wait_sec > 0.0:
            time.sleep(wait_sec)


def _resolve_effective_qps(config: SearchConfig, provider_name: str) -> float | None:
    if config.rate_limit is not None:
        qps = float(config.rate_limit) if config.rate_limit > 0 else 0.0
    else:
        qps = get_default_search_rate_limit(provider_name)
    if config.delay > 0:
        delay_qps = 1.0 / config.delay
        qps = min(qps, delay_qps) if qps > 0 else delay_qps
    return qps if qps > 0 else None


def _get_verify_session() -> requests.Session:
    sess = getattr(_FETCH_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        adapter = HTTPAdapter(pool_connections=64, pool_maxsize=64)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        _FETCH_LOCAL.session = sess
    return sess


def build_search_query(place: dict[str, Any]) -> str:
    """Construct a focused Riga search query for a POI missing a website."""
    name = str(place["name"]).strip()
    norm_name = str(place.get("norm_name") or "").strip()
    street = str(place.get("street_norm") or "").strip()
    if len(norm_name) <= 6 and street:
        return f'"{name}" "{street}" Rīga'
    return f'"{name}" Rīga'


def explain_homepage_match(
    place: dict[str, Any],
    url: str,
    html: str,
) -> tuple[int, str, list[str]]:
    """Score how strongly ``html`` at ``url`` corroborates ``place`` with signal reasons."""
    soup = BeautifulSoup(html, "lxml")
    title = soup.title.get_text(" ", strip=True) if soup.title else ""
    h1_el = soup.find("h1")
    h1_text = h1_el.get_text(" ", strip=True) if h1_el else ""
    og_el = soup.find("meta", attrs={"property": "og:site_name"})
    og_name = str(og_el.get("content") or "") if og_el else ""

    header_folded = fold_latvian(f"{title} {h1_text} {og_name}").lower()
    body_text = soup.get_text(" ", strip=True)
    body_folded = fold_latvian(body_text).lower()

    score = 0
    phone_matched = False
    reasons: list[str] = []

    known_phone = place.get("phone_norm")
    if known_phone:
        body_digits = "".join(ch for ch in body_text if ch.isdigit())
        if known_phone in body_digits:
            score += 3
            phone_matched = True
            reasons.append("phone+3")

    norm_name = str(place.get("norm_name") or normalize_business_name(place["name"])).strip()
    if norm_name and len(norm_name) >= 3:
        if norm_name in header_folded:
            score += 2
            reasons.append("name+2")
        else:
            tokens = [t for t in norm_name.split() if len(t) >= 3]
            if tokens and all(t in header_folded for t in tokens):
                score += 2
                reasons.append("name+2")

    street_norm = str(place.get("street_norm") or "").strip()
    if (street_norm and street_norm in body_folded) or "riga" in body_folded or _POSTCODE_RE.search(body_folded):
        score += 2
        reasons.append("riga/addr+2")

    html_tag = soup.find("html")
    lang_attr = str(html_tag.get("lang") or "").lower() if html_tag else ""
    if ".lv" in url.lower() or lang_attr.startswith("lv"):
        score += 1
        reasons.append("lv+1")

    if score >= 4 or phone_matched:
        return score, "high", reasons
    if score >= 2:
        return score, "medium", reasons
    return score, "low", reasons


def score_homepage_match(
    place: dict[str, Any],
    url: str,
    html: str,
) -> tuple[int, str]:
    """Score how strongly ``html`` at ``url`` corroborates ``place``.

    Returns ``(score, confidence)`` where confidence is ``'high'``, ``'medium'``,
    or ``'low'``. Does not store any scraped contact info from HTML.
    """
    score, confidence, _ = explain_homepage_match(place, url, html)
    return score, confidence


def _fetch_html_with_reason(url: str, timeout: float = 12.0) -> tuple[str | None, str | None]:
    try:
        resp = _get_verify_session().get(
            url,
            headers={"User-Agent": "busyscrape/0.1.0 (Riga local business verifier)"},
            timeout=(min(5.0, timeout), timeout),
            allow_redirects=True,
        )
        if resp.status_code >= 400:
            return None, f"HTTP {resp.status_code}"
        ctype = (resp.headers.get("Content-Type") or "").lower()
        if "html" not in ctype and "text" not in ctype:
            short_ctype = ctype.split(";", 1)[0].strip() or "unknown"
            return None, f"non-HTML ({short_ctype})"
        return resp.text[:500_000], None
    except requests.Timeout:
        return None, "timeout"
    except requests.RequestException:
        return None, "connection error"


def _fetch_html(url: str, timeout: float = 12.0) -> str | None:
    html, _ = _fetch_html_with_reason(url, timeout=timeout)
    return html


def _short_host(url: str) -> str:
    return urlparse(url).netloc or url[:40]


def _filter_candidates(
    results: list[SearchResult],
    filters_cfg: dict[str, Any],
    blocked_chains: set[str],
) -> tuple[list[NormalizedUrl], list[str]]:
    surviving: list[NormalizedUrl] = []
    seen_keys: set[str] = set()
    filtered_samples: list[str] = []

    for res in results:
        norm = normalize_url(res.url, filters_cfg)
        if not norm:
            if len(filtered_samples) < 3:
                filtered_samples.append(f"{_short_host(res.url)} (invalid)")
            continue
        if norm.is_blocked_non_standalone:
            if len(filtered_samples) < 3:
                filtered_samples.append(f"{norm.registrable_domain} (social/directory)")
            continue
        if norm.registrable_domain in blocked_chains:
            if len(filtered_samples) < 3:
                filtered_samples.append(f"{norm.registrable_domain} (chain)")
            continue
        if norm.domain_key in seen_keys:
            continue
        seen_keys.add(norm.domain_key)
        surviving.append(norm)
        if len(surviving) >= 2:
            break

    return surviving, filtered_samples


def _execute_search_task(
    provider: SearchProvider,
    limiter: _RateLimiter,
    task: _SearchTask,
) -> _SearchFetchOutcome:
    limiter.acquire()
    t0 = time.monotonic()
    try:
        results = provider.search(task.query, count=5)
        return _SearchFetchOutcome(
            task=task,
            results=results,
            elapsed_ms=(time.monotonic() - t0) * 1000.0,
        )
    except Exception as exc:
        return _SearchFetchOutcome(
            task=task,
            results=[],
            elapsed_ms=(time.monotonic() - t0) * 1000.0,
            error=str(exc),
        )


def _execute_verify_job(
    job: _VerifyJob,
    fetch_with_reason: Callable[[str], tuple[str | None, str | None]],
) -> _VerifyOutcome:
    t0 = time.monotonic()
    attempts: list[str] = []
    for norm in job.surviving:
        html, err_reason = fetch_with_reason(norm.canonical_url)
        if not html:
            attempts.append(f"{norm.domain_key}: {err_reason or 'fetch failed'}")
            continue
        score, confidence, signals = explain_homepage_match(job.place, norm.canonical_url, html)
        if confidence in ("high", "medium"):
            return _VerifyOutcome(
                job=job,
                matched_norm=norm,
                score=score,
                confidence=confidence,
                signals=signals,
                attempts=attempts,
                elapsed_ms=(time.monotonic() - t0) * 1000.0,
            )
        attempts.append(f"{norm.domain_key}: score={score}/{confidence}")
    return _VerifyOutcome(
        job=job,
        matched_norm=None,
        score=0,
        confidence="low",
        signals=[],
        attempts=attempts,
        elapsed_ms=(time.monotonic() - t0) * 1000.0,
    )


def _format_place_label(place: dict[str, Any]) -> str:
    hood = place.get("neighborhood")
    return f"{place['name']} ({hood})" if hood else str(place["name"])


def run_search_enrichment(
    db: Database,
    config: SearchConfig,
    *,
    provider_override: SearchProvider | None = None,
    html_fetcher: Callable[[str], str | None] | None = None,
) -> SearchSummary:
    """Enrich places missing a standalone website using concurrent search + homepage verification."""
    t_start = time.monotonic()
    filters_cfg = load_filters_config(config.filters_file)
    blocked_chains = {
        d.lower() for d in ((filters_cfg.get("chain_blocklist") or {}).get("domains") or [])
    }

    candidates = db.get_places_for_search(
        neighborhood=config.neighborhood,
        category=config.category,
    )
    summary = SearchSummary(candidates_total=len(candidates))

    provider_name = provider_override.name if provider_override else config.provider
    effective_qps = _resolve_effective_qps(config, provider_name)
    qps_label = f"{effective_qps:.1f} req/s" if effective_qps else "unlimited"
    search_workers = max(1, int(config.concurrency))
    verify_workers = max(1, int(config.verify_concurrency))

    scope_parts = []
    if config.neighborhood:
        scope_parts.append(f"neighborhood={config.neighborhood}")
    if config.category:
        scope_parts.append(f"category={config.category}")
    scope_str = ", ".join(scope_parts) if scope_parts else "all zones/categories"

    logger.info(
        "Search config: provider=%s | candidates=%d | max_queries=%d | search_workers=%d | verify_workers=%d | rate_limit=%s | timeout=%.1fs | scope=%s",
        provider_name,
        len(candidates),
        config.max_queries,
        search_workers,
        verify_workers,
        qps_label,
        config.timeout,
        scope_str,
    )

    if not candidates:
        logger.info("No candidate places missing a standalone website.")
        return summary

    # Pre-scan cache on main thread and deduplicate live queries against --max-queries
    cached_items: list[tuple[dict[str, Any], str, list[SearchResult]]] = []
    live_tasks_by_hash: dict[str, _SearchTask] = {}
    live_queue: list[_SearchTask] = []

    for row in candidates:
        place = dict(row)
        query = build_search_query(place)
        qhash = hashlib.sha256(f"{provider_name}:{query}".encode("utf-8")).hexdigest()
        cached = db.get_cached_search(qhash, ttl_days=config.cache_ttl_days)
        if cached is not None:
            summary.cache_hits += 1
            results = [
                SearchResult(title=r["title"], url=r["url"], snippet=r.get("snippet", ""))
                for r in cached
            ]
            cached_items.append((place, query, results))
            continue

        if qhash in live_tasks_by_hash:
            live_tasks_by_hash[qhash].places.append(place)
            continue

        if len(live_queue) >= config.max_queries:
            continue

        task = _SearchTask(qhash=qhash, query=query, places=[place])
        live_tasks_by_hash[qhash] = task
        live_queue.append(task)

    queued_places = len(cached_items) + sum(len(t.places) for t in live_queue)

    if config.dry_run:
        est_sec = (len(live_queue) / effective_qps) if (effective_qps and live_queue) else 0.0
        logger.info(
            "Search dry-run: %d total candidate(s) -> %d queued (%d cache hit(s), %d live API quer(ies), est. API time ~%s at %s)",
            len(candidates),
            queued_places,
            len(cached_items),
            len(live_queue),
            format_duration(est_sec),
            qps_label,
        )
        return summary

    if queued_places == 0:
        logger.info("Nothing to query (max_queries=%d).", config.max_queries)
        return summary

    logger.info(
        "Queued %d place(s): %d cache hit(s) + %d live API quer(ies) (max_queries=%d)",
        queued_places,
        len(cached_items),
        len(live_queue),
        config.max_queries,
    )

    provider = provider_override or build_search_provider(
        config.provider,
        api_key=config.api_key,
        base_url=config.base_url or None,
        timeout=config.timeout,
        max_retries=config.max_retries,
    )
    limiter = _RateLimiter(effective_qps)
    if html_fetcher is not None:
        def fetch_with_reason(url: str) -> tuple[str | None, str | None]:
            html = html_fetcher(url)
            return (html, None) if html else (None, "empty/fetch failed")
    else:
        def fetch_with_reason(url: str) -> tuple[str | None, str | None]:
            return _fetch_html_with_reason(url, timeout=config.timeout)

    tracker = ProgressTracker(total=queued_places)
    throttle = PeriodicLogger(every_n=20, interval_sec=2.0)
    verify_queue: deque[_VerifyJob] = deque()
    now = utc_now_iso()
    db_dirty = 0

    def _enqueue_results(
        place: dict[str, Any],
        query: str,
        results: list[SearchResult],
        *,
        from_cache: bool,
        search_ms: float | None = None,
    ) -> None:
        surviving, filtered_samples = _filter_candidates(results, filters_cfg, blocked_chains)
        source_tag = "cache" if from_cache else "live"
        if not surviving:
            summary.rejected += 1
            if not results:
                reason = "0 search results"
            else:
                sample_str = ", ".join(filtered_samples)
                reason = f"{len(results)} results, all filtered ({sample_str})"
            logger.info("MISS  %s — %s [%s]", _format_place_label(place), reason, source_tag)
            tracker.update(1)
            return
        verify_queue.append(
            _VerifyJob(
                place=place,
                query=query,
                total_results=len(results),
                surviving=surviving,
                from_cache=from_cache,
                search_ms=search_ms,
            )
        )

    for place, query, results in cached_items:
        _enqueue_results(place, query, results, from_cache=True)

    max_search_in_flight = max(2, search_workers * 2)
    max_verify_in_flight = max(4, verify_workers * 2)
    max_verify_backlog = max(256, verify_workers * 8)

    search_pool = ThreadPoolExecutor(max_workers=search_workers)
    verify_pool = ThreadPoolExecutor(max_workers=verify_workers)
    live_iter = iter(live_queue)
    search_in_flight: dict[Future[_SearchFetchOutcome], _SearchTask] = {}
    verify_in_flight: dict[Future[_VerifyOutcome], _VerifyJob] = {}
    api_t0 = time.monotonic()

    try:
        while True:
            while (
                len(search_in_flight) < max_search_in_flight
                and len(verify_queue) < max_verify_backlog
            ):
                try:
                    task = next(live_iter)
                except StopIteration:
                    break
                fut = search_pool.submit(_execute_search_task, provider, limiter, task)
                search_in_flight[fut] = task

            while verify_queue and len(verify_in_flight) < max_verify_in_flight:
                job = verify_queue.popleft()
                vfut = verify_pool.submit(_execute_verify_job, job, fetch_with_reason)
                verify_in_flight[vfut] = job

            active_futures: set[Future[Any]] = set(search_in_flight.keys()) | set(verify_in_flight.keys())
            if not active_futures:
                break

            done, _ = wait(active_futures, return_when=FIRST_COMPLETED)
            for fut in done:
                if fut in search_in_flight:
                    task = search_in_flight.pop(fut)
                    outcome = fut.result()
                    summary.api_queries += 1
                    if outcome.error:
                        summary.errors += 1
                        names = ", ".join(str(p["name"]) for p in task.places[:2])
                        if len(task.places) > 2:
                            names += f" (+{len(task.places) - 2})"
                        logger.warning(
                            "Search failed for %s (%s) in %.0fms: %s",
                            names,
                            task.query,
                            outcome.elapsed_ms,
                            outcome.error,
                        )
                        tracker.update(len(task.places))
                    else:
                        db.put_cached_search(
                            query_hash=task.qhash,
                            place_id=task.places[0]["place_id"],
                            provider=provider.name,
                            query_text=task.query,
                            results=[
                                {"title": r.title, "url": r.url, "snippet": r.snippet}
                                for r in outcome.results
                            ],
                        )
                        if logger.isEnabledFor(logging.DEBUG):
                            preview = ", ".join(_short_host(r.url) for r in outcome.results[:5]) or "none"
                            logger.debug(
                                "API %s (%d results, %.0fms): [%s]",
                                task.query,
                                len(outcome.results),
                                outcome.elapsed_ms,
                                preview,
                            )
                        for place in task.places:
                            _enqueue_results(
                                place,
                                task.query,
                                outcome.results,
                                from_cache=False,
                                search_ms=outcome.elapsed_ms,
                            )
                else:
                    verify_in_flight.pop(fut)
                    vout = fut.result()
                    job = vout.job
                    source_tag = "cache" if job.from_cache else "live"
                    checked_count = (
                        len(vout.attempts) + 1 if vout.matched_norm else len(vout.attempts)
                    )
                    timing_str = (
                        f"{job.search_ms:.0f}ms search / {vout.elapsed_ms:.0f}ms verify"
                        if job.search_ms is not None
                        else f"{vout.elapsed_ms:.0f}ms verify"
                    )
                    if vout.matched_norm is not None:
                        norm = vout.matched_norm
                        db.update_place_website(
                            place_id=job.place["place_id"],
                            raw_website=norm.canonical_url,
                            website_source="search",
                            match_confidence=vout.confidence,
                            now=now,
                        )
                        db.link_domain_place(
                            domain_key=norm.domain_key,
                            registrable_domain=norm.registrable_domain,
                            canonical_url=norm.canonical_url,
                            seed_url=norm.canonical_url,
                            is_custom_domain=norm.is_custom_domain,
                            builder_platform=norm.builder_platform,
                            website_source="search",
                            match_confidence=vout.confidence,
                            place_id=job.place["place_id"],
                            now=now,
                        )
                        db_dirty += 1
                        if vout.confidence == "high":
                            summary.matched_high += 1
                        else:
                            summary.matched_medium += 1
                        sig_str = ",".join(vout.signals) if vout.signals else "corroborated"
                        logger.info(
                            "MATCH [%s, score=%d: %s] %s -> %s (%d results, %d checked, %s) [%s]",
                            vout.confidence,
                            vout.score,
                            sig_str,
                            _format_place_label(job.place),
                            norm.canonical_url,
                            job.total_results,
                            checked_count,
                            timing_str,
                            source_tag,
                        )
                    else:
                        summary.rejected += 1
                        attempts_str = "; ".join(vout.attempts) if vout.attempts else "no fetchable URL"
                        logger.info(
                            "MISS  %s — %d results, %d checked (%s, %s) [%s]",
                            _format_place_label(job.place),
                            job.total_results,
                            checked_count,
                            attempts_str,
                            timing_str,
                            source_tag,
                        )
                    tracker.update(1)
                    if db_dirty >= 25:
                        db.conn.commit()
                        db_dirty = 0

                if tracker.completed > 0 and throttle.should_log(tracker.completed, tracker.total):
                    api_elapsed = max(0.001, time.monotonic() - api_t0)
                    api_qps = summary.api_queries / api_elapsed
                    logger.info(
                        "[Search %s] api=%d/%d (%.1f req/s) cache=%d high=%d med=%d miss=%d err=%d | %s",
                        tracker.format_count(),
                        summary.api_queries,
                        len(live_queue),
                        api_qps,
                        summary.cache_hits,
                        summary.matched_high,
                        summary.matched_medium,
                        summary.rejected,
                        summary.errors,
                        tracker.format_metrics("places"),
                    )
    except KeyboardInterrupt:
        logger.warning("Search interrupted by user; saving progress...")
        search_pool.shutdown(wait=False, cancel_futures=True)
        verify_pool.shutdown(wait=False, cancel_futures=True)
        db.conn.commit()
        if summary.matched_high + summary.matched_medium > 0:
            max_chain = int(((filters_cfg.get("chain_blocklist") or {}).get("max_chain_locations", 8)))
            db.rebuild_domain_rollups(max_chain_locations=max_chain, now=now)
        raise
    else:
        search_pool.shutdown(wait=True)
        verify_pool.shutdown(wait=True)

    db.conn.commit()
    max_chain = int(((filters_cfg.get("chain_blocklist") or {}).get("max_chain_locations", 8)))
    db.rebuild_domain_rollups(max_chain_locations=max_chain, now=now)

    summary.retries = int(getattr(provider, "retries", 0))
    summary.elapsed_sec = time.monotonic() - t_start
    matched_total = summary.matched_high + summary.matched_medium
    hit_rate = (matched_total / queued_places * 100.0) if queued_places > 0 else 0.0
    api_qps = (summary.api_queries / summary.elapsed_sec) if (summary.elapsed_sec > 0 and summary.api_queries > 0) else 0.0

    logger.info(
        "Search enrichment complete in %s: processed=%d/%d, matched=%d (%.1f%%: high=%d, med=%d), miss=%d, api_queries=%d (%.1f req/s), cache_hits=%d, errors=%d, retries=%d",
        format_duration(summary.elapsed_sec),
        queued_places,
        summary.candidates_total,
        matched_total,
        hit_rate,
        summary.matched_high,
        summary.matched_medium,
        summary.rejected,
        summary.api_queries,
        api_qps,
        summary.cache_hits,
        summary.errors,
        summary.retries,
    )
    return summary
