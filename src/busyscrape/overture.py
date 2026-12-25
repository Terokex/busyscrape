"""Overture Maps (Places v2.0 GeoParquet on AWS S3) ingestion via DuckDB."""

from __future__ import annotations

import logging
from typing import Any

import requests

from busyscrape.filters import (
    classify_and_filter_place,
    fold_latvian,
    normalize_business_name,
    normalize_phone,
)
from busyscrape.geo import ZoneCollection
from busyscrape.url_utils import normalize_url

logger = logging.getLogger(__name__)

STAC_CATALOG_URL = "https://stac.overturemaps.org/catalog.json"
FALLBACK_OVERTURE_RELEASE = "2026-12-16.0"


def resolve_latest_overture_release(timeout: float = 10.0) -> str:
    """Resolve the latest Overture Maps release string via STAC catalog."""
    try:
        resp = requests.get(STAC_CATALOG_URL, timeout=timeout)
        resp.raise_for_status()
        data = resp.json()
        latest = data.get("latest")
        if isinstance(latest, str) and latest.strip():
            return latest.strip()
    except Exception as exc:
        logger.debug("STAC catalog lookup failed (%s); using fallback %s", exc, FALLBACK_OVERTURE_RELEASE)
    return FALLBACK_OVERTURE_RELEASE


def _format_overture_address(addresses: Any) -> tuple[str | None, str | None]:
    if not isinstance(addresses, list) or not addresses:
        return None, None
    first = addresses[0]
    if not isinstance(first, dict):
        return None, None
    freeform = (first.get("freeform") or "").strip()
    postcode = (first.get("postcode") or "").strip()
    parts = [p for p in (freeform, postcode) if p]
    addr = ", ".join(parts) if parts else None
    street_norm = fold_latvian(freeform.split(",")[0]).lower().strip() if freeform else None
    return addr, street_norm


def parse_overture_rows(
    rows: list[dict[str, Any]],
    zones: ZoneCollection,
    filters_cfg: dict[str, Any],
) -> list[dict[str, Any]]:
    """Filter and normalize Overture Places v2.0 row dicts into canonical place dicts."""
    places: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for row in rows:
        ovt_id = str(row.get("id") or "").strip()
        name = str(row.get("name") or "").strip()
        if not ovt_id or not name or ovt_id in seen_ids:
            continue

        lat = row.get("lat")
        lon = row.get("lon")
        if lat is None or lon is None:
            continue
        lat_f, lon_f = float(lat), float(lon)
        neighborhood = zones.find_neighborhood(lat_f, lon_f)
        if not neighborhood:
            continue
        seen_ids.add(ovt_id)

        basic_cat = row.get("basic_category")
        tax_primary = row.get("taxonomy_primary")
        hierarchy = list(row.get("taxonomy_hierarchy") or [])
        alternates = list(row.get("taxonomy_alternates") or [])
        all_cats = [c for c in [tax_primary, basic_cat, *hierarchy, *alternates] if c]
        raw_cat = str(tax_primary or basic_cat or (hierarchy[-1] if hierarchy else "") or "") or None

        websites = row.get("websites") or []
        raw_site = None
        norm_site = None
        for w in websites:
            cand = normalize_url(str(w), filters_cfg)
            if cand and not cand.is_blocked_non_standalone:
                raw_site = cand.canonical_url
                norm_site = cand
                break
        if raw_site is None and websites:
            raw_site_for_chain = str(websites[0])
        else:
            raw_site_for_chain = raw_site

        phones = row.get("phones") or []
        phone_norm = normalize_phone(str(phones[0])) if phones else None
        address, street_norm = _format_overture_address(row.get("addresses"))

        brand_name = row.get("brand_name")
        brand_wikidata = row.get("brand_wikidata")
        decision = classify_and_filter_place(
            source="overture",
            name=name,
            overture_categories=all_cats,
            raw_category=raw_cat,
            brand_name=brand_name,
            brand_wikidata=brand_wikidata,
            raw_website=raw_site_for_chain,
            filters_cfg=filters_cfg,
        )

        conf = row.get("confidence")
        places.append(
            {
                "place_id": f"ovt:{ovt_id}",
                "osm_id": None,
                "overture_id": ovt_id,
                "name": name,
                "norm_name": normalize_business_name(name),
                "name_en": None,
                "neighborhood": neighborhood,
                "address": address,
                "street_norm": street_norm,
                "phone_norm": phone_norm,
                "lat": lat_f,
                "lon": lon_f,
                "raw_category": raw_cat,
                "bucket_category": decision.bucket_category,
                "brand_name": brand_name,
                "brand_wikidata": brand_wikidata,
                "raw_website": raw_site,
                "website_source": "overture" if raw_site else None,
                "match_confidence": "verified_tag" if raw_site else None,
                "overture_confidence": float(conf) if conf is not None else None,
                "is_excluded": not decision.included,
                "exclude_reason": decision.exclude_reason,
                "_norm_url": norm_site,
            }
        )

    return places


def fetch_overture_places(
    zones: ZoneCollection,
    filters_cfg: dict[str, Any],
    *,
    release: str | None = None,
    min_confidence: float = 0.4,
) -> list[dict[str, Any]]:
    """Query Overture Maps Places GeoParquet from AWS S3 via DuckDB.

    Returns ``[]`` with a clear warning if ``duckdb`` is not installed.
    """
    try:
        import duckdb  # type: ignore[import-not-found]
    except ImportError:
        logger.warning(
            "Optional package 'duckdb' is not installed in this Python interpreter; "
            "skipping Overture Maps ingestion. Install with `pip install -e \".[overture]\"` "
            "or run with `--skip-overture`."
        )
        return []

    rel = release or resolve_latest_overture_release()
    min_lon, min_lat, max_lon, max_lat = zones.bbox
    s3_path = f"s3://overturemaps-us-west-2/release/{rel}/theme=places/type=place/*"
    logger.info("Querying Overture Maps release %s via DuckDB S3...", rel)

    con = duckdb.connect(":memory:")
    try:
        con.execute("INSTALL spatial; INSTALL httpfs; LOAD spatial; LOAD httpfs;")
        con.execute("SET s3_region='us-west-2';")
        query = """
            SELECT
                id,
                names.primary AS name,
                basic_category,
                taxonomy.primary AS taxonomy_primary,
                taxonomy.hierarchy AS taxonomy_hierarchy,
                taxonomy.alternates AS taxonomy_alternates,
                websites,
                phones,
                addresses,
                brand.names.primary AS brand_name,
                brand.wikidata AS brand_wikidata,
                confidence,
                ST_Y(geometry) AS lat,
                ST_X(geometry) AS lon
            FROM read_parquet(?, filename=false, hive_partitioning=1)
            WHERE bbox.xmin <= ? AND bbox.xmax >= ?
              AND bbox.ymin <= ? AND bbox.ymax >= ?
              AND COALESCE(operating_status, 'open') != 'permanently_closed'
              AND COALESCE(confidence, 0.0) >= ?
        """
        cur = con.execute(query, [s3_path, max_lon, min_lon, max_lat, min_lat, float(min_confidence)])
        cols = [d[0] for d in cur.description]
        rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        con.close()

    logger.info("Overture returned %d candidate rows in bbox; filtering to Riga zones...", len(rows))
    return parse_overture_rows(rows, zones, filters_cfg)
