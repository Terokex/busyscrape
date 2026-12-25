"""Cross-source entity resolution (OSM <-> Overture) and ingestion orchestrator."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from busyscrape.config import IngestConfig
from busyscrape.db import Database, utc_now_iso
from busyscrape.filters import extract_street_number, load_filters_config
from busyscrape.geo import ZoneCollection, haversine_meters
from busyscrape.osm import fetch_osm_places
from busyscrape.overture import fetch_overture_places
from busyscrape.url_utils import NormalizedUrl

logger = logging.getLogger(__name__)


@dataclass
class IngestSummary:
    """Aggregate counts returned by ``run_ingest``."""

    places_osm: int = 0
    places_overture: int = 0
    places_merged: int = 0
    places_total: int = 0
    places_excluded: int = 0
    places_removed: int = 0
    domains_linked: int = 0
    domains_excluded_chain: int = 0


def token_set_ratio(a: str, b: str) -> float:
    """Pure-Python fuzzy token-set similarity (0.0 to 100.0)."""
    from difflib import SequenceMatcher

    ta = set(a.split())
    tb = set(b.split())
    if not ta or not tb:
        return 0.0
    inter = sorted(ta & tb)
    diff_a = sorted(ta - tb)
    diff_b = sorted(tb - ta)

    s_inter = " ".join(inter)
    s_a = " ".join(inter + diff_a).strip()
    s_b = " ".join(inter + diff_b).strip()

    scores = [
        SequenceMatcher(None, s_inter, s_a).ratio() if s_inter else 0.0,
        SequenceMatcher(None, s_inter, s_b).ratio() if s_inter else 0.0,
        SequenceMatcher(None, s_a, s_b).ratio(),
    ]
    return round(max(scores) * 100.0, 2)


def _grid_cell(lat: float, lon: float) -> tuple[int, int]:
    # ~111m lat / ~60m lon cells in Riga
    return int(round(lat * 1000)), int(round(lon * 1000))


def _is_match(osm_p: dict[str, Any], ovt_p: dict[str, Any], radius_m: float) -> bool:
    dist = haversine_meters(osm_p["lat"], osm_p["lon"], ovt_p["lat"], ovt_p["lon"])
    if dist > radius_m:
        return False

    # 1. Exact standalone domain match
    u_osm: NormalizedUrl | None = osm_p.get("_norm_url")
    u_ovt: NormalizedUrl | None = ovt_p.get("_norm_url")
    if u_osm and u_ovt and u_osm.domain_key == u_ovt.domain_key:
        return True

    score = token_set_ratio(osm_p["norm_name"], ovt_p["norm_name"])

    # 2. Phone match + moderate name similarity
    if osm_p.get("phone_norm") and osm_p.get("phone_norm") == ovt_p.get("phone_norm"):
        if score >= 60.0:
            return True

    # 3. Strong name similarity (slightly relaxed when street house number matches)
    num_osm = extract_street_number(osm_p.get("address"))
    num_ovt = extract_street_number(ovt_p.get("address"))
    threshold = 80.0 if (num_osm and num_ovt and num_osm == num_ovt) else 85.0
    return score >= threshold


def merge_osm_and_overture(
    osm_places: list[dict[str, Any]],
    overture_places: list[dict[str, Any]],
    *,
    radius_m: float = 75.0,
) -> tuple[list[dict[str, Any]], int]:
    """Merge Overture POIs into matching OSM POIs within ``radius_m``.

    Never merges solely by coordinates or address (protects indoor markets/arcades).
    Returns ``(canonical_places, merged_count)``.
    """
    grid: dict[tuple[int, int], list[int]] = {}
    canonical = [dict(p) for p in osm_places]
    for idx, p in enumerate(canonical):
        cell = _grid_cell(p["lat"], p["lon"])
        grid.setdefault(cell, []).append(idx)

    merged_count = 0
    matched_osm_indices: set[int] = set()

    for ovt in overture_places:
        cx, cy = _grid_cell(ovt["lat"], ovt["lon"])
        candidate_idxs: list[int] = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                candidate_idxs.extend(grid.get((cx + dx, cy + dy), []))

        best_idx: int | None = None
        best_dist = radius_m + 1.0
        for idx in candidate_idxs:
            if idx in matched_osm_indices:
                continue
            osm_p = canonical[idx]
            if _is_match(osm_p, ovt, radius_m):
                d = haversine_meters(osm_p["lat"], osm_p["lon"], ovt["lat"], ovt["lon"])
                if d < best_dist:
                    best_dist = d
                    best_idx = idx

        if best_idx is not None:
            matched_osm_indices.add(best_idx)
            merged_count += 1
            target = canonical[best_idx]
            target["overture_id"] = ovt["overture_id"]
            target["overture_confidence"] = ovt.get("overture_confidence")
            if not target.get("phone_norm") and ovt.get("phone_norm"):
                target["phone_norm"] = ovt["phone_norm"]
            if not target.get("address") and ovt.get("address"):
                target["address"] = ovt["address"]
                target["street_norm"] = ovt.get("street_norm")
            if not target.get("raw_website") and ovt.get("raw_website"):
                target["raw_website"] = ovt["raw_website"]
                target["website_source"] = "overture"
                target["match_confidence"] = ovt.get("match_confidence") or "verified_tag"
                target["_norm_url"] = ovt.get("_norm_url")
            if target.get("is_excluded") and not ovt.get("is_excluded"):
                # Keep OSM exclusion if OSM explicitly tagged it as excluded
                pass
        else:
            canonical.append(dict(ovt))

    return canonical, merged_count


def run_ingest(db: Database, config: IngestConfig) -> IngestSummary:
    """Execute Stage 1–4: load Riga polygons, ingest OSM + Overture, filter, dedup, and persist."""
    zones = ZoneCollection.from_geojson(config.zones_file)
    filters_cfg = load_filters_config(config.filters_file)
    max_chain = (
        config.max_chain_locations
        if config.max_chain_locations is not None
        else int((filters_cfg.get("chain_blocklist") or {}).get("max_chain_locations", 8))
    )

    run_id = db.start_crawl_run(
        {
            "zones_file": config.zones_file,
            "skip_osm": config.skip_osm,
            "skip_overture": config.skip_overture,
            "dedup_radius_m": config.dedup_radius_m,
            "max_chain_locations": max_chain,
        }
    )

    try:
        osm_places = (
            []
            if config.skip_osm
            else fetch_osm_places(zones, filters_cfg, timeout=config.timeout, proxy=config.proxy)
        )
        ovt_places = (
            []
            if config.skip_overture
            else fetch_overture_places(
                zones,
                filters_cfg,
                release=config.overture_release,
                min_confidence=config.overture_min_confidence,
            )
        )

        canonical, merged_count = merge_osm_and_overture(
            osm_places, ovt_places, radius_m=config.dedup_radius_m
        )

        now = utc_now_iso()
        seen_ids: set[str] = set()
        excluded_count = 0
        domains_linked = 0

        for p in canonical:
            seen_ids.add(p["place_id"])
            if p.get("is_excluded"):
                excluded_count += 1
            db.upsert_place(p, now=now)

            norm_url: NormalizedUrl | None = p.get("_norm_url")
            if not p.get("is_excluded") and norm_url and not norm_url.is_blocked_non_standalone:
                db.link_domain_place(
                    domain_key=norm_url.domain_key,
                    registrable_domain=norm_url.registrable_domain,
                    canonical_url=norm_url.canonical_url,
                    seed_url=norm_url.canonical_url,
                    is_custom_domain=norm_url.is_custom_domain,
                    builder_platform=norm_url.builder_platform,
                    website_source=p.get("website_source") or "osm",
                    match_confidence=p.get("match_confidence") or "verified_tag",
                    place_id=p["place_id"],
                    now=now,
                )
                domains_linked += 1

        removed_count = 0
        if not config.skip_osm and seen_ids:
            removed_count = db.mark_missing_places_removed(seen_ids, now=now)

        chain_excluded = db.rebuild_domain_rollups(max_chain_locations=max_chain, now=now)
        db.commit() if hasattr(db, "commit") else db.conn.commit()

        summary = IngestSummary(
            places_osm=len(osm_places),
            places_overture=len(ovt_places),
            places_merged=merged_count,
            places_total=len(canonical),
            places_excluded=excluded_count,
            places_removed=removed_count,
            domains_linked=domains_linked,
            domains_excluded_chain=chain_excluded,
        )
        db.finish_crawl_run(
            run_id,
            status="completed",
            places_osm=summary.places_osm,
            places_overture=summary.places_overture,
            places_merged=summary.places_merged,
            places_excluded=summary.places_excluded,
            domains_linked=summary.domains_linked,
        )
        logger.info(
            "Ingest complete: osm=%d, overture=%d, merged=%d, total=%d, excluded=%d, domains_linked=%d, chain_excluded=%d",
            summary.places_osm,
            summary.places_overture,
            summary.places_merged,
            summary.places_total,
            summary.places_excluded,
            summary.domains_linked,
            summary.domains_excluded_chain,
        )
        return summary
    except Exception:
        db.finish_crawl_run(
            run_id,
            status="failed",
            places_osm=0,
            places_overture=0,
            places_merged=0,
            places_excluded=0,
            domains_linked=0,
        )
        raise
