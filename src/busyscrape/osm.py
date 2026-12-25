"""OpenStreetMap Overpass API ingestion for Riga B2C POIs."""

from __future__ import annotations

import logging
import time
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

OVERPASS_ENDPOINTS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)


def build_overpass_query(bbox: tuple[float, float, float, float], timeout_sec: int = 45) -> str:
    """Build an Overpass QL query for named storefront POIs within ``bbox``."""
    min_lon, min_lat, max_lon, max_lat = bbox
    bb = f"{min_lat:.6f},{min_lon:.6f},{max_lat:.6f},{max_lon:.6f}"
    return (
        f"[out:json][timeout:{int(timeout_sec)}];\n"
        f"(\n"
        f'  nwr["name"][~"^(amenity|shop|craft|leisure|tourism|healthcare)$"~"."]'
        f'[!"office"][!"disused:amenity"][!"disused:shop"]'
        f'[!"abandoned:amenity"][!"abandoned:shop"]({bb});\n'
        f");\n"
        f"out center tags;"
    )


def _extract_osm_coords(el: dict[str, Any]) -> tuple[float, float] | None:
    if "lat" in el and "lon" in el:
        return float(el["lat"]), float(el["lon"])
    center = el.get("center")
    if isinstance(center, dict) and "lat" in center and "lon" in center:
        return float(center["lat"]), float(center["lon"])
    return None


def _pick_osm_category(tags: dict[str, str], included_keys: list[str]) -> str | None:
    for key in included_keys:
        val = tags.get(key)
        if val:
            return val.split(";")[0].strip()
    return None


def _format_osm_address(tags: dict[str, str]) -> tuple[str | None, str | None]:
    street = tags.get("addr:street")
    housenum = tags.get("addr:housenumber")
    postcode = tags.get("addr:postcode")
    parts = []
    if street:
        parts.append(f"{street} {housenum}".strip() if housenum else street)
    if postcode:
        parts.append(postcode)
    addr = ", ".join(parts) if parts else None
    street_norm = fold_latvian(street).lower().strip() if street else None
    return addr, street_norm


def parse_overpass_elements(
    elements: list[dict[str, Any]],
    zones: ZoneCollection,
    filters_cfg: dict[str, Any],
) -> list[dict[str, Any]]:
    """Filter and normalize raw Overpass JSON elements into place dicts."""
    included_keys: list[str] = list(
        filters_cfg.get("osm_included_keys")
        or ["amenity", "shop", "craft", "leisure", "tourism", "healthcare"]
    )
    places: list[dict[str, Any]] = []
    seen_osm_ids: set[str] = set()

    for el in elements:
        tags = el.get("tags") or {}
        name = (tags.get("name") or "").strip()
        if not name:
            continue
        coords = _extract_osm_coords(el)
        if not coords:
            continue
        lat, lon = coords
        neighborhood = zones.find_neighborhood(lat, lon)
        if not neighborhood:
            continue

        osm_id = f"{el.get('type', 'node')}/{el.get('id')}"
        if osm_id in seen_osm_ids:
            continue
        seen_osm_ids.add(osm_id)

        raw_cat = _pick_osm_category(tags, included_keys)
        raw_site = (
            tags.get("website")
            or tags.get("contact:website")
            or tags.get("url")
            or None
        )
        norm_site = normalize_url(raw_site, filters_cfg) if raw_site else None
        clean_raw_site = (
            norm_site.canonical_url
            if (norm_site and not norm_site.is_blocked_non_standalone)
            else None
        )

        brand_name = tags.get("brand") or tags.get("operator") or None
        brand_wikidata = tags.get("brand:wikidata") or None
        decision = classify_and_filter_place(
            source="osm",
            name=name,
            osm_tags=tags,
            raw_category=raw_cat,
            brand_name=brand_name,
            brand_wikidata=brand_wikidata,
            raw_website=raw_site,
            filters_cfg=filters_cfg,
        )

        address, street_norm = _format_osm_address(tags)
        phone_norm = normalize_phone(tags.get("phone") or tags.get("contact:phone"))

        places.append(
            {
                "place_id": f"osm:{osm_id}",
                "osm_id": osm_id,
                "overture_id": None,
                "name": name,
                "norm_name": normalize_business_name(name),
                "name_en": tags.get("name:en"),
                "neighborhood": neighborhood,
                "address": address,
                "street_norm": street_norm,
                "phone_norm": phone_norm,
                "lat": lat,
                "lon": lon,
                "raw_category": raw_cat,
                "bucket_category": decision.bucket_category,
                "brand_name": brand_name,
                "brand_wikidata": brand_wikidata,
                "raw_website": clean_raw_site,
                "website_source": "osm" if clean_raw_site else None,
                "match_confidence": "verified_tag" if clean_raw_site else None,
                "overture_confidence": None,
                "is_excluded": not decision.included,
                "exclude_reason": decision.exclude_reason,
                "_norm_url": norm_site if (norm_site and not norm_site.is_blocked_non_standalone) else None,
            }
        )

    return places


def fetch_osm_places(
    zones: ZoneCollection,
    filters_cfg: dict[str, Any],
    *,
    timeout: float = 45.0,
    proxy: str | None = None,
) -> list[dict[str, Any]]:
    """Query Overpass API (with mirror fallback) and return normalized Riga places."""
    query = build_overpass_query(zones.bbox, timeout_sec=max(15, int(timeout)))
    proxies = {"http": proxy, "https": proxy} if proxy else None
    headers = {"User-Agent": "busyscrape/0.1.0 (Riga local business discovery)"}

    last_err: Exception | None = None
    for endpoint in OVERPASS_ENDPOINTS:
        for attempt in range(3):
            try:
                logger.info("Querying Overpass API (%s, attempt %d/3)...", endpoint, attempt + 1)
                resp = requests.post(
                    endpoint,
                    data={"data": query},
                    headers=headers,
                    timeout=timeout + 10.0,
                    proxies=proxies,
                )
                if resp.status_code in (429, 502, 503, 504):
                    wait_s = 2.0 * (attempt + 1)
                    logger.warning("Overpass HTTP %d from %s; retrying in %.1fs", resp.status_code, endpoint, wait_s)
                    time.sleep(wait_s)
                    continue
                resp.raise_for_status()
                payload = resp.json()
                elements = payload.get("elements") or []
                logger.info("Overpass returned %d raw elements; filtering to Riga zones...", len(elements))
                return parse_overpass_elements(elements, zones, filters_cfg)
            except (requests.RequestException, ValueError) as exc:
                last_err = exc
                logger.warning("Overpass request failed on %s: %s", endpoint, exc)
                time.sleep(1.5 * (attempt + 1))

    raise RuntimeError(f"All Overpass endpoints failed: {last_err}")
