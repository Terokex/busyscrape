"""Deterministic signal enrichment, restart-stable payload hashing, and LLM input formatting."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from busyscrape.db import Database


def compute_domain_payload_hash(
    domain_row: dict[str, Any],
    locations: list[dict[str, Any]],
) -> str:
    """Compute a restart-stable SHA-256 hash over intrinsic domain & location fields.

    Excludes volatile crawl/verification timestamps so re-running days later
    never invalidates cached LLM ratings unless site content or locations changed.
    """
    intrinsic = {
        "domain_key": domain_row["domain_key"],
        "canonical_url": domain_row["canonical_url"],
        "is_custom_domain": bool(domain_row["is_custom_domain"]),
        "builder_platform": domain_row.get("builder_platform"),
        "business_names": json.loads(domain_row.get("business_names_json") or "[]"),
        "categories": json.loads(domain_row.get("categories_json") or "[]"),
        "neighborhoods": json.loads(domain_row.get("neighborhoods_json") or "[]"),
        "location_count": domain_row.get("location_count", 0),
        "uses_https": bool(domain_row.get("uses_https")),
        "cms_platform": domain_row.get("cms_platform"),
        "has_viewport_meta": domain_row.get("has_viewport_meta"),
        "has_meta_description": domain_row.get("has_meta_description"),
        "has_og_tags": domain_row.get("has_og_tags"),
        "has_structured_data": domain_row.get("has_structured_data"),
        "h1_count": domain_row.get("h1_count"),
        "detected_languages": json.loads(domain_row.get("detected_languages_json") or "[]"),
        "has_lang_switcher": domain_row.get("has_lang_switcher"),
        "copyright_year": domain_row.get("copyright_year"),
        "has_contact_form": domain_row.get("has_contact_form"),
        "booking_or_shop_widget": domain_row.get("booking_or_shop_widget"),
        "page_title": domain_row.get("page_title"),
        "meta_description": domain_row.get("meta_description"),
        "site_text_clean": domain_row.get("site_text_clean"),
        "locations": [
            {
                "name": loc.get("name"),
                "neighborhood": loc.get("neighborhood"),
                "address": loc.get("address"),
                "bucket_category": loc.get("bucket_category"),
            }
            for loc in locations
        ],
    }
    raw = json.dumps(intrinsic, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def build_signals(domain_row: dict[str, Any], locations: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute deterministic website health, SEO, conversion, and gap-flag signals."""
    current_year = datetime.now(timezone.utc).year
    langs = json.loads(domain_row.get("detected_languages_json") or "[]")
    img_count = domain_row.get("img_count") or 0
    img_missing = domain_row.get("img_missing_alt_count") or 0
    alt_missing_pct = round((img_missing / img_count) * 100.0, 1) if img_count > 0 else 0.0
    copyright_yr = domain_row.get("copyright_year")
    load_ms = domain_row.get("load_time_ms")

    gap_flags: list[str] = []
    if not domain_row.get("uses_https"):
        gap_flags.append("no_https")
    if domain_row.get("has_viewport_meta") == 0:
        gap_flags.append("missing_viewport_meta")
    if not domain_row.get("is_custom_domain"):
        gap_flags.append("builder_subdomain")
    if domain_row.get("has_meta_description") == 0:
        gap_flags.append("missing_meta_description")
    if domain_row.get("has_og_tags") == 0:
        gap_flags.append("missing_og_tags")
    if domain_row.get("has_structured_data") == 0:
        gap_flags.append("no_structured_data")
    if (domain_row.get("h1_count") or 0) == 0:
        gap_flags.append("missing_h1")
    if img_count >= 3 and alt_missing_pct >= 50.0:
        gap_flags.append("poor_image_alt_coverage")
    if copyright_yr is not None and copyright_yr <= current_year - 3:
        gap_flags.append(f"outdated_copyright_{copyright_yr}")
    if len(langs) <= 1 and not domain_row.get("has_lang_switcher"):
        gap_flags.append("single_language_only")
    if not domain_row.get("has_contact_form") and (domain_row.get("booking_or_shop_widget") in (None, "none")):
        gap_flags.append("no_form_or_booking_widget")
    if load_ms is not None and load_ms >= 2500:
        gap_flags.append("slow_initial_load")

    return {
        "technical_health": {
            "uses_https": bool(domain_row.get("uses_https")),
            "http_status": domain_row.get("http_status"),
            "load_time_ms": load_ms,
            "cms_platform": domain_row.get("cms_platform") or "Unknown",
            "is_custom_domain": bool(domain_row.get("is_custom_domain")),
            "builder_platform": domain_row.get("builder_platform"),
        },
        "ux_mobile": {
            "has_viewport_meta": bool(domain_row.get("has_viewport_meta")),
            "has_favicon": bool(domain_row.get("has_favicon")),
            "h1_count": domain_row.get("h1_count"),
            "img_count": img_count,
            "img_missing_alt_pct": alt_missing_pct,
            "copyright_year": copyright_yr,
        },
        "seo_metadata": {
            "has_meta_description": bool(domain_row.get("has_meta_description")),
            "has_og_tags": bool(domain_row.get("has_og_tags")),
            "has_structured_data": bool(domain_row.get("has_structured_data")),
            "detected_languages": langs,
            "has_lang_switcher": bool(domain_row.get("has_lang_switcher")),
        },
        "conversion": {
            "has_contact_form": bool(domain_row.get("has_contact_form")),
            "booking_or_shop_widget": domain_row.get("booking_or_shop_widget") or "none",
            "pages_crawled_count": domain_row.get("pages_crawled_count") or 0,
        },
        "local_footprint": {
            "location_count": len(locations),
            "neighborhoods": json.loads(domain_row.get("neighborhoods_json") or "[]"),
            "categories": json.loads(domain_row.get("categories_json") or "[]"),
        },
        "detected_gap_flags": gap_flags,
    }


def format_llm_input_text(
    domain_row: dict[str, Any],
    locations: list[dict[str, Any]],
    signals: dict[str, Any],
    *,
    max_text_chars: int = 3500,
) -> str:
    """Format a clean, information-dense audit prompt payload for a single domain."""
    tech = signals["technical_health"]
    ux = signals["ux_mobile"]
    seo = signals["seo_metadata"]
    conv = signals["conversion"]
    names = json.loads(domain_row.get("business_names_json") or "[]")
    hoods = json.loads(domain_row.get("neighborhoods_json") or "[]")
    cats = json.loads(domain_row.get("categories_json") or "[]")

    loc_lines = [
        f"  - {loc['name']} ({loc['neighborhood']}, {loc['bucket_category']}"
        + (f", {loc['address']}" if loc.get("address") else "")
        + ")"
        for loc in locations[:6]
    ]

    site_text = (domain_row.get("site_text_clean") or "").strip()
    if len(site_text) > max_text_chars:
        site_text = site_text[:max_text_chars].rstrip() + "..."

    lines = [
        f"DOMAIN: {domain_row['domain_key']} ({domain_row['canonical_url']})",
        f"BUSINESS NAMES: {', '.join(names) or domain_row.get('primary_name') or 'Unknown'}",
        f"RIGA LOCATIONS ({len(locations)}): neighborhoods={', '.join(hoods)} | categories={', '.join(cats)}",
        *loc_lines,
        (
            f"TECH & HOSTING: custom_domain={tech['is_custom_domain']} "
            f"builder={tech['builder_platform'] or 'none'} cms={tech['cms_platform']} "
            f"https={tech['uses_https']} http={tech['http_status']} load_ms={tech['load_time_ms']}"
        ),
        (
            f"UX & SEO: viewport={ux['has_viewport_meta']} favicon={ux['has_favicon']} "
            f"meta_desc={seo['has_meta_description']} og={seo['has_og_tags']} "
            f"json_ld={seo['has_structured_data']} h1={ux['h1_count']} "
            f"imgs={ux['img_count']} (missing_alt={ux['img_missing_alt_pct']}%) "
            f"copyright={ux['copyright_year']}"
        ),
        (
            f"LANGUAGES & CONVERSION: langs={','.join(seo['detected_languages']) or 'unknown'} "
            f"switcher={seo['has_lang_switcher']} contact_form={conv['has_contact_form']} "
            f"widget={conv['booking_or_shop_widget']} pages_crawled={conv['pages_crawled_count']}"
        ),
        f"GAP FLAGS: {', '.join(signals['detected_gap_flags']) or 'none'}",
        f"PAGE TITLE: {domain_row.get('page_title') or '(none)'}",
        f"META DESCRIPTION: {domain_row.get('meta_description') or '(none)'}",
        f"WEBSITE TEXT EXCERPT:\n{site_text or '(no visible text extracted)'}",
    ]
    return "\n".join(lines)


def cohort_group_key(rec: dict[str, Any]) -> tuple[str, bool]:
    """Grouping key for batched LLM rating prompt packing."""
    return (
        str(rec.get("primary_category") or "other_local_b2c"),
        bool(rec.get("is_custom_domain")),
    )


def format_cohort_header(rec: dict[str, Any]) -> str:
    """Shared cohort header emitted once per group in batched rating prompts."""
    cat, is_custom = cohort_group_key(rec)
    domain_kind = "custom domain" if is_custom else "website-builder subdomain"
    return f"COHORT: category={cat} | hosting={domain_kind}"


def format_compact_site_for_batch(rec: dict[str, Any], *, max_text_chars: int = 2200) -> str:
    """Compact site block used inside multi-site batched rating prompts."""
    sig = rec["signals"]
    tech = sig["technical_health"]
    ux = sig["ux_mobile"]
    seo = sig["seo_metadata"]
    conv = sig["conversion"]
    txt = (rec.get("site_text_clean") or "").strip()
    if len(txt) > max_text_chars:
        txt = txt[:max_text_chars].rstrip() + "..."
    return (
        f"domain={rec['domain_key']} | name={rec.get('primary_name') or 'Unknown'} | "
        f"locs={rec['location_count']} ({','.join(rec['neighborhoods'])})\n"
        f"tech: cms={tech['cms_platform']} https={tech['uses_https']} load_ms={tech['load_time_ms']} "
        f"viewport={ux['has_viewport_meta']} meta_desc={seo['has_meta_description']} og={seo['has_og_tags']} "
        f"ld={seo['has_structured_data']} langs={','.join(seo['detected_languages'])} "
        f"form={conv['has_contact_form']} widget={conv['booking_or_shop_widget']} copy={ux['copyright_year']}\n"
        f"gaps={','.join(sig['detected_gap_flags']) or 'none'}\n"
        f"title={rec.get('page_title') or ''}\n"
        f"text={txt or '(none)'}"
    )


def build_enriched_records(
    db: Database,
    *,
    include_inactive: bool = False,
    neighborhood: str | None = None,
    category: str | None = None,
    cms: str | None = None,
    custom_only: bool = False,
    builder_only: bool = False,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """Load domains + joined locations, compute deterministic signals, and return canonical records."""
    domain_rows = db.get_domains_for_export(
        include_inactive=include_inactive,
        neighborhood=neighborhood,
        category=category,
        cms=cms,
        custom_only=custom_only,
        builder_only=builder_only,
        limit=limit,
    )
    dkeys = [r["domain_key"] for r in domain_rows]
    locs_map = db.get_domain_locations_map(dkeys)

    records: list[dict[str, Any]] = []
    for row in domain_rows:
        d = dict(row)
        dkey = d["domain_key"]
        locs = locs_map.get(dkey, [])
        payload_hash = compute_domain_payload_hash(d, locs)
        if d.get("payload_hash") != payload_hash:
            db.update_domain_payload_hash(dkey, payload_hash)

        signals = build_signals(d, locs)
        llm_input_text = format_llm_input_text(d, locs, signals)

        records.append(
            {
                "domain_key": dkey,
                "canonical_url": d["canonical_url"],
                "registrable_domain": d["registrable_domain"],
                "is_custom_domain": bool(d["is_custom_domain"]),
                "builder_platform": d.get("builder_platform"),
                "website_source": d["website_source"],
                "match_confidence": d["match_confidence"],
                "status": d["status"],
                "primary_name": d.get("primary_name"),
                "business_names": json.loads(d.get("business_names_json") or "[]"),
                "primary_category": d.get("primary_category"),
                "categories": json.loads(d.get("categories_json") or "[]"),
                "primary_neighborhood": d.get("primary_neighborhood"),
                "neighborhoods": json.loads(d.get("neighborhoods_json") or "[]"),
                "location_count": d.get("location_count", len(locs)),
                "locations": locs,
                "http_status": d.get("http_status"),
                "uses_https": bool(d.get("uses_https")),
                "load_time_ms": d.get("load_time_ms"),
                "cms_platform": d.get("cms_platform"),
                "page_title": d.get("page_title"),
                "meta_description": d.get("meta_description"),
                "site_text_clean": d.get("site_text_clean"),
                "signals": signals,
                "llm_input_text": llm_input_text,
                "payload_hash": payload_hash,
                "first_seen_at": d.get("first_seen_at"),
                "last_verified_at": d.get("last_verified_at"),
            }
        )
    db.conn.commit()
    return records
