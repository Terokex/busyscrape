"""Latvian text normalization, B2C category bucketing, and light chain filtering."""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from busyscrape.url_utils import normalize_url

_LV_MAP = str.maketrans(
    {
        "ā": "a",
        "č": "c",
        "ē": "e",
        "ģ": "g",
        "ī": "i",
        "ķ": "k",
        "ļ": "l",
        "ņ": "n",
        "š": "s",
        "ū": "u",
        "ž": "z",
        "Ā": "A",
        "Č": "C",
        "Ē": "E",
        "Ģ": "G",
        "Ī": "I",
        "Ķ": "K",
        "Ļ": "L",
        "Ņ": "N",
        "Š": "S",
        "Ū": "U",
        "Ž": "Z",
    }
)

_LEGAL_FORMS = {"sia", "ik", "as", "ltd", "llc", "ou", "uab", "ab", "gmbh", "inc"}
_GENERIC_NOUNS = {
    "kafejnica",
    "restorans",
    "salons",
    "studija",
    "veikals",
    "bars",
    "cafe",
    "coffee",
    "restaurant",
    "studio",
    "salon",
    "shop",
    "bar",
    "bistro",
    "pub",
}
_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)
_SPACE_RE = re.compile(r"\s+")


def load_filters_config(path: str) -> dict[str, Any]:
    """Load ``config/filters.json``."""
    return json.loads(Path(path).read_text(encoding="utf-8"))


def fold_latvian(text: str) -> str:
    """Fold Latvian diacritics and accents to plain ASCII."""
    mapped = text.translate(_LV_MAP)
    decomposed = unicodedata.normalize("NFKD", mapped)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def normalize_business_name(name: str) -> str:
    """Normalize a business name for fuzzy cross-source matching."""
    folded = fold_latvian(name).lower()
    cleaned = _PUNCT_RE.sub(" ", folded)
    tokens = [t for t in _SPACE_RE.sub(" ", cleaned).strip().split(" ") if t]
    no_legal = [t for t in tokens if t not in _LEGAL_FORMS]
    if no_legal:
        tokens = no_legal
    no_generic = [t for t in tokens if t not in _GENERIC_NOUNS]
    if no_generic:
        tokens = no_generic
    return " ".join(tokens)


def normalize_phone(raw: str | None) -> str | None:
    """Normalize a phone string to its last 8 digits (Latvian local format)."""
    if not raw:
        return None
    digits = "".join(ch for ch in raw if ch.isdigit())
    if len(digits) < 7:
        return None
    return digits[-8:] if len(digits) >= 8 else digits


def extract_street_number(address: str | None) -> str | None:
    """Extract the leading house number token from an address string."""
    if not address:
        return None
    m = re.search(r"\b(\d+[a-zA-Z]?)\b", address)
    return m.group(1).lower() if m else None


def map_category_bucket(raw_category: str | None, filters_cfg: dict[str, Any]) -> str:
    """Map a raw OSM/Overture category string into one of 9 dashboard buckets."""
    if not raw_category:
        return "other_local_b2c"
    cat_norm = raw_category.strip().lower().replace("-", "_").replace(" ", "_")
    buckets: dict[str, list[str]] = filters_cfg.get("category_buckets") or {}
    for bucket, keywords in buckets.items():
        for kw in keywords:
            if cat_norm == kw or kw in cat_norm:
                return bucket
    return "other_local_b2c"


@dataclass(frozen=True)
class FilterDecision:
    included: bool
    bucket_category: str
    exclude_reason: str | None = None


def classify_and_filter_place(
    *,
    source: str,
    name: str,
    osm_tags: dict[str, str] | None = None,
    overture_categories: list[str] | None = None,
    raw_category: str | None = None,
    brand_name: str | None = None,
    brand_wikidata: str | None = None,
    raw_website: str | None = None,
    filters_cfg: dict[str, Any],
) -> FilterDecision:
    """Apply exclusion-first B2C category rules and light chain blocklist."""
    bucket = map_category_bucket(raw_category, filters_cfg)

    # 1. Category exclusions
    if source == "osm" and osm_tags:
        if "office" in osm_tags:
            return FilterDecision(False, bucket, f"osm_office:{osm_tags.get('office')}")
        osm_excl: dict[str, list[str]] = filters_cfg.get("osm_excluded_values") or {}
        for k, vals in osm_excl.items():
            v = osm_tags.get(k)
            if v and v.lower() in {x.lower() for x in vals}:
                return FilterDecision(False, bucket, f"osm_{k}:{v}")
    else:
        ovt_excl = {c.lower() for c in (filters_cfg.get("overture_excluded_categories") or [])}
        for cat in overture_categories or ([raw_category] if raw_category else []):
            clow = cat.lower()
            if clow in ovt_excl:
                return FilterDecision(False, bucket, f"overture_category:{cat}")

    # 2. Light chain blocklist (multinational & big LV chains only)
    chain_cfg = filters_cfg.get("chain_blocklist") or {}
    blocked_domains = {d.lower() for d in (chain_cfg.get("domains") or [])}
    blocked_brands = {fold_latvian(b).lower() for b in (chain_cfg.get("brand_names") or [])}
    blocked_qids = {q.upper() for q in (chain_cfg.get("brand_wikidata") or [])}

    if brand_wikidata and brand_wikidata.upper() in blocked_qids:
        return FilterDecision(False, bucket, f"chain_wikidata:{brand_wikidata}")

    if brand_name:
        bnorm = fold_latvian(brand_name).strip().lower()
        if bnorm in blocked_brands:
            return FilterDecision(False, bucket, f"chain_brand:{brand_name}")

    name_folded = fold_latvian(name).strip().lower()
    for b in blocked_brands:
        if name_folded == b or name_folded.startswith(b + " "):
            return FilterDecision(False, bucket, f"chain_name:{b}")

    if raw_website:
        norm = normalize_url(raw_website, filters_cfg)
        if norm and norm.registrable_domain in blocked_domains:
            return FilterDecision(False, bucket, f"chain_domain:{norm.registrable_domain}")

    return FilterDecision(True, bucket, None)
