"""Missing-website search enrichment and homepage verification."""

from __future__ import annotations

import hashlib
import logging
import re
import time
from dataclasses import dataclass
from typing import Any, Callable

import requests
from bs4 import BeautifulSoup

from busyscrape.config import SearchConfig
from busyscrape.db import Database, utc_now_iso
from busyscrape.filters import fold_latvian, load_filters_config, normalize_business_name
from busyscrape.progress import ProgressTracker
from busyscrape.search_providers import SearchProvider, SearchResult, build_search_provider
from busyscrape.url_utils import NormalizedUrl, normalize_url

logger = logging.getLogger(__name__)

_POSTCODE_RE = re.compile(r"\blv[- ]?10\d\d\b", re.IGNORECASE)


@dataclass
class SearchSummary:
    """Aggregate counts returned by ``run_search_enrichment``."""

    candidates_total: int = 0
    cache_hits: int = 0
    api_queries: int = 0
    matched_high: int = 0
    matched_medium: int = 0
    rejected: int = 0


def build_search_query(place: dict[str, Any]) -> str:
    """Construct a focused Riga search query for a POI missing a website."""
    name = str(place["name"]).strip()
    norm_name = str(place.get("norm_name") or "").strip()
    street = str(place.get("street_norm") or "").strip()
    if len(norm_name) <= 6 and street:
        return f'"{name}" "{street}" Rīga'
    return f'"{name}" Rīga'


def score_homepage_match(
    place: dict[str, Any],
    url: str,
    html: str,
) -> tuple[int, str]:
    """Score how strongly ``html`` at ``url`` corroborates ``place``.

    Returns ``(score, confidence)`` where confidence is ``'high'``, ``'medium'``,
    or ``'low'``. Does not store any scraped contact info from HTML.
    """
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

    # +3: Known POI phone digits appear on candidate page (boolean verification only)
    known_phone = place.get("phone_norm")
    if known_phone:
        body_digits = "".join(ch for ch in body_text if ch.isdigit())
        if known_phone in body_digits:
            score += 3
            phone_matched = True

    # +2: Normalized business name appears in title / h1 / og:site_name
    norm_name = str(place.get("norm_name") or normalize_business_name(place["name"])).strip()
    if norm_name and len(norm_name) >= 3:
        if norm_name in header_folded:
            score += 2
        else:
            tokens = [t for t in norm_name.split() if len(t) >= 3]
            if tokens and all(t in header_folded for t in tokens):
                score += 2

    # +2: Street name, Riga mention, or LV-10xx postcode
    street_norm = str(place.get("street_norm") or "").strip()
    if (street_norm and street_norm in body_folded) or "riga" in body_folded or _POSTCODE_RE.search(body_folded):
        score += 2

    # +1: .lv TLD or Latvian lang attribute
    html_tag = soup.find("html")
    lang_attr = str(html_tag.get("lang") or "").lower() if html_tag else ""
    if ".lv" in url.lower() or lang_attr.startswith("lv"):
        score += 1

    if score >= 4 or phone_matched:
        return score, "high"
    if score >= 2:
        return score, "medium"
    return score, "low"


def _fetch_html(url: str, timeout: float = 12.0) -> str | None:
    try:
        resp = requests.get(
            url,
            headers={"User-Agent": "busyscrape/0.1.0 (Riga local business verifier)"},
            timeout=timeout,
            allow_redirects=True,
        )
        if resp.status_code >= 400:
            return None
        ctype = (resp.headers.get("Content-Type") or "").lower()
        if "html" not in ctype and "text" not in ctype:
            return None
        return resp.text[:500_000]
    except requests.RequestException:
        return None


def run_search_enrichment(
    db: Database,
    config: SearchConfig,
    *,
    provider_override: SearchProvider | None = None,
    html_fetcher: Callable[[str], str | None] | None = None,
) -> SearchSummary:
    """Enrich places missing a standalone website using web search + homepage verification."""
    filters_cfg = load_filters_config(config.filters_file)
    blocked_chains = {
        d.lower() for d in ((filters_cfg.get("chain_blocklist") or {}).get("domains") or [])
    }

    candidates = db.get_places_for_search(
        neighborhood=config.neighborhood,
        category=config.category,
    )
    summary = SearchSummary(candidates_total=len(candidates))

    if config.dry_run:
        logger.info(
            "Search dry-run: %d candidate place(s) missing a standalone website (max_queries=%d)",
            len(candidates),
            config.max_queries,
        )
        return summary

    provider = provider_override or build_search_provider(
        config.provider,
        api_key=config.api_key,
        base_url=config.base_url or None,
        timeout=config.timeout,
    )
    fetch_fn = html_fetcher or (lambda u: _fetch_html(u, timeout=config.timeout))
    tracker = ProgressTracker(total=min(len(candidates), config.max_queries))
    now = utc_now_iso()

    for row in candidates:
        if summary.api_queries >= config.max_queries:
            logger.info("Reached --max-queries cap (%d); stopping search enrichment.", config.max_queries)
            break

        place = dict(row)
        query = build_search_query(place)
        qhash = hashlib.sha256(f"{provider.name}:{query}".encode("utf-8")).hexdigest()

        cached = db.get_cached_search(qhash, ttl_days=config.cache_ttl_days)
        if cached is not None:
            summary.cache_hits += 1
            results = [
                SearchResult(title=r["title"], url=r["url"], snippet=r.get("snippet", ""))
                for r in cached
            ]
        else:
            try:
                results = provider.search(query, count=5)
                summary.api_queries += 1
                db.put_cached_search(
                    query_hash=qhash,
                    place_id=place["place_id"],
                    provider=provider.name,
                    query_text=query,
                    results=[{"title": r.title, "url": r.url, "snippet": r.snippet} for r in results],
                )
                if config.delay > 0:
                    time.sleep(config.delay)
            except Exception as exc:
                logger.warning("Search failed for %s (%s): %s", place["name"], query, exc)
                summary.api_queries += 1
                continue

        # Filter to top 2 surviving standalone candidate URLs
        surviving: list[NormalizedUrl] = []
        seen_keys: set[str] = set()
        for res in results:
            norm = normalize_url(res.url, filters_cfg)
            if not norm or norm.is_blocked_non_standalone:
                continue
            if norm.registrable_domain in blocked_chains:
                continue
            if norm.domain_key in seen_keys:
                continue
            seen_keys.add(norm.domain_key)
            surviving.append(norm)
            if len(surviving) >= 2:
                break

        accepted = False
        for norm in surviving:
            html = fetch_fn(norm.canonical_url)
            if not html:
                continue
            score, confidence = score_homepage_match(place, norm.canonical_url, html)
            if confidence in ("high", "medium"):
                db.update_place_website(
                    place_id=place["place_id"],
                    raw_website=norm.canonical_url,
                    website_source="search",
                    match_confidence=confidence,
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
                    match_confidence=confidence,
                    place_id=place["place_id"],
                    now=now,
                )
                if confidence == "high":
                    summary.matched_high += 1
                else:
                    summary.matched_medium += 1
                accepted = True
                break

        if not accepted:
            summary.rejected += 1
        tracker.update(1)

    max_chain = int(((filters_cfg.get("chain_blocklist") or {}).get("max_chain_locations", 8)))
    db.rebuild_domain_rollups(max_chain_locations=max_chain, now=now)
    logger.info(
        "Search enrichment complete: candidates=%d, api_queries=%d, cache_hits=%d, high=%d, medium=%d, rejected=%d",
        summary.candidates_total,
        summary.api_queries,
        summary.cache_hits,
        summary.matched_high,
        summary.matched_medium,
        summary.rejected,
    )
    return summary
