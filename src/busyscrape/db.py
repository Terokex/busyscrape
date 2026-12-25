"""SQLite WAL persistence layer for ``busyscrape`` POIs, domains, caches, and ratings."""

from __future__ import annotations

import json
import logging
import os
import sqlite3
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any

logger = logging.getLogger(__name__)


def utc_now_iso() -> str:
    """Return the current UTC timestamp as a second-precision ISO-8601 string."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS places (
    place_id TEXT PRIMARY KEY,
    osm_id TEXT,
    overture_id TEXT,
    name TEXT NOT NULL,
    norm_name TEXT NOT NULL,
    name_en TEXT,
    neighborhood TEXT NOT NULL,
    address TEXT,
    street_norm TEXT,
    phone_norm TEXT,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    raw_category TEXT,
    bucket_category TEXT NOT NULL,
    brand_name TEXT,
    brand_wikidata TEXT,
    raw_website TEXT,
    website_source TEXT,
    match_confidence TEXT,
    overture_confidence REAL,
    is_excluded INTEGER NOT NULL DEFAULT 0,
    exclude_reason TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    removed_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_places_neighborhood_bucket
    ON places(neighborhood, bucket_category, is_excluded, status);
CREATE INDEX IF NOT EXISTS idx_places_osm_id
    ON places(osm_id);
CREATE INDEX IF NOT EXISTS idx_places_overture_id
    ON places(overture_id);

CREATE TABLE IF NOT EXISTS domains (
    domain_key TEXT PRIMARY KEY,
    registrable_domain TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    seed_url TEXT NOT NULL,
    is_custom_domain INTEGER NOT NULL DEFAULT 1,
    builder_platform TEXT,
    website_source TEXT NOT NULL,
    match_confidence TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    status_reason TEXT,
    http_status INTEGER,
    uses_https INTEGER NOT NULL DEFAULT 0,
    load_time_ms INTEGER,
    html_bytes INTEGER,
    cms_platform TEXT,
    has_viewport_meta INTEGER,
    has_favicon INTEGER,
    has_meta_description INTEGER,
    has_og_tags INTEGER,
    has_structured_data INTEGER,
    h1_count INTEGER,
    img_count INTEGER,
    img_missing_alt_count INTEGER,
    detected_languages_json TEXT NOT NULL DEFAULT '[]',
    has_lang_switcher INTEGER,
    copyright_year INTEGER,
    has_contact_form INTEGER,
    booking_or_shop_widget TEXT,
    page_title TEXT,
    meta_description TEXT,
    pages_crawled_count INTEGER NOT NULL DEFAULT 0,
    crawled_urls_json TEXT NOT NULL DEFAULT '[]',
    text_char_count INTEGER NOT NULL DEFAULT 0,
    site_text_clean TEXT,
    primary_name TEXT,
    business_names_json TEXT NOT NULL DEFAULT '[]',
    primary_category TEXT,
    categories_json TEXT NOT NULL DEFAULT '[]',
    primary_neighborhood TEXT,
    neighborhoods_json TEXT NOT NULL DEFAULT '[]',
    location_count INTEGER NOT NULL DEFAULT 0,
    payload_hash TEXT,
    probed_at TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    last_verified_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_domains_status_cat_custom
    ON domains(status, primary_category, is_custom_domain);
CREATE INDEX IF NOT EXISTS idx_domains_neighborhood_cms
    ON domains(primary_neighborhood, cms_platform);

CREATE TABLE IF NOT EXISTS domain_places (
    domain_key TEXT NOT NULL REFERENCES domains(domain_key) ON DELETE CASCADE,
    place_id TEXT NOT NULL REFERENCES places(place_id) ON DELETE CASCADE,
    PRIMARY KEY (domain_key, place_id)
);

CREATE TABLE IF NOT EXISTS search_cache (
    query_hash TEXT PRIMARY KEY,
    place_id TEXT,
    provider TEXT NOT NULL,
    query_text TEXT NOT NULL,
    results_json TEXT NOT NULL,
    queried_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ratings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_key TEXT NOT NULL REFERENCES domains(domain_key) ON DELETE CASCADE,
    payload_hash TEXT NOT NULL,
    prompt_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    overall_score INTEGER NOT NULL,
    lead_tier TEXT NOT NULL,
    site_quality_score INTEGER NOT NULL,
    design_modernity_score INTEGER NOT NULL,
    ux_mobile_score INTEGER NOT NULL,
    technical_seo_score INTEGER NOT NULL,
    conversion_readiness_score INTEGER NOT NULL,
    business_type TEXT NOT NULL,
    niche_tags_json TEXT NOT NULL,
    issues_json TEXT NOT NULL,
    opportunities_json TEXT NOT NULL,
    summary TEXT NOT NULL,
    raw_response_json TEXT NOT NULL,
    rated_at TEXT NOT NULL,
    UNIQUE(domain_key, payload_hash, prompt_hash, model)
);

CREATE INDEX IF NOT EXISTS idx_ratings_score
    ON ratings(overall_score DESC);
CREATE INDEX IF NOT EXISTS idx_ratings_quality
    ON ratings(site_quality_score ASC);
CREATE INDEX IF NOT EXISTS idx_ratings_tier
    ON ratings(lead_tier);

CREATE TABLE IF NOT EXISTS crawl_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    scope_json TEXT NOT NULL,
    status TEXT NOT NULL,
    places_osm INTEGER NOT NULL DEFAULT 0,
    places_overture INTEGER NOT NULL DEFAULT 0,
    places_merged INTEGER NOT NULL DEFAULT 0,
    places_excluded INTEGER NOT NULL DEFAULT 0,
    domains_linked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS rate_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    model TEXT NOT NULL,
    prompt_hash TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    status TEXT NOT NULL,
    total_candidates INTEGER NOT NULL DEFAULT 0,
    cache_hits INTEGER NOT NULL DEFAULT 0,
    rated_api INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    batches_sent INTEGER NOT NULL DEFAULT 0,
    api_requests INTEGER NOT NULL DEFAULT 0,
    fallback_requests INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL
);

CREATE TABLE IF NOT EXISTS rating_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER REFERENCES rate_runs(id) ON DELETE SET NULL,
    domain_key TEXT NOT NULL REFERENCES domains(domain_key) ON DELETE CASCADE,
    model TEXT NOT NULL,
    prompt_hash TEXT NOT NULL,
    error_message TEXT NOT NULL,
    raw_response TEXT,
    occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rating_errors_domain
    ON rating_errors(domain_key, occurred_at);
"""


class Database:
    """SQLite database wrapper managing places, domains, caches, and LLM ratings."""

    def __init__(self, path: str) -> None:
        self.path = path
        if path != ":memory:":
            parent = os.path.dirname(os.path.abspath(path))
            if parent:
                os.makedirs(parent, exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.execute("PRAGMA busy_timeout=30000")
        self.conn.executescript(SCHEMA_SQL)
        self.conn.commit()
        if path != ":memory:":
            logger.info("Opened SQLite database at %s (WAL mode)", path)

    def close(self) -> None:
        """Checkpoint WAL and close the SQLite connection."""
        try:
            self.conn.commit()
            if self.path != ":memory:":
                self.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass
        finally:
            self.conn.close()

    def upsert_place(self, place: dict[str, Any], now: str | None = None) -> None:
        """Insert or update a canonical physical place record."""
        ts = now or utc_now_iso()
        self.conn.execute(
            """
            INSERT INTO places (
                place_id, osm_id, overture_id, name, norm_name, name_en,
                neighborhood, address, street_norm, phone_norm, lat, lon,
                raw_category, bucket_category, brand_name, brand_wikidata,
                raw_website, website_source, match_confidence, overture_confidence,
                is_excluded, exclude_reason, status, first_seen_at, last_seen_at,
                removed_at, updated_at
            ) VALUES (
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, 'active', ?, ?,
                NULL, ?
            )
            ON CONFLICT(place_id) DO UPDATE SET
                osm_id = COALESCE(excluded.osm_id, places.osm_id),
                overture_id = COALESCE(excluded.overture_id, places.overture_id),
                name = excluded.name,
                norm_name = excluded.norm_name,
                name_en = COALESCE(excluded.name_en, places.name_en),
                neighborhood = excluded.neighborhood,
                address = COALESCE(excluded.address, places.address),
                street_norm = COALESCE(excluded.street_norm, places.street_norm),
                phone_norm = COALESCE(excluded.phone_norm, places.phone_norm),
                lat = excluded.lat,
                lon = excluded.lon,
                raw_category = COALESCE(excluded.raw_category, places.raw_category),
                bucket_category = excluded.bucket_category,
                brand_name = COALESCE(excluded.brand_name, places.brand_name),
                brand_wikidata = COALESCE(excluded.brand_wikidata, places.brand_wikidata),
                raw_website = COALESCE(places.raw_website, excluded.raw_website),
                website_source = COALESCE(places.website_source, excluded.website_source),
                match_confidence = COALESCE(places.match_confidence, excluded.match_confidence),
                overture_confidence = COALESCE(excluded.overture_confidence, places.overture_confidence),
                is_excluded = excluded.is_excluded,
                exclude_reason = excluded.exclude_reason,
                status = 'active',
                last_seen_at = excluded.last_seen_at,
                removed_at = NULL,
                updated_at = excluded.updated_at
            """,
            (
                place["place_id"],
                place.get("osm_id"),
                place.get("overture_id"),
                place["name"],
                place["norm_name"],
                place.get("name_en"),
                place["neighborhood"],
                place.get("address"),
                place.get("street_norm"),
                place.get("phone_norm"),
                place["lat"],
                place["lon"],
                place.get("raw_category"),
                place["bucket_category"],
                place.get("brand_name"),
                place.get("brand_wikidata"),
                place.get("raw_website"),
                place.get("website_source"),
                place.get("match_confidence"),
                place.get("overture_confidence"),
                1 if place.get("is_excluded") else 0,
                place.get("exclude_reason"),
                ts,
                ts,
                ts,
            ),
        )

    def mark_missing_places_removed(self, seen_ids: set[str], now: str | None = None) -> int:
        """Mark active places absent from ``seen_ids`` as ``removed``."""
        ts = now or utc_now_iso()
        rows = self.conn.execute(
            "SELECT place_id FROM places WHERE status = 'active'"
        ).fetchall()
        missing = [r["place_id"] for r in rows if r["place_id"] not in seen_ids]
        if not missing:
            return 0
        for pid in missing:
            self.conn.execute(
                "UPDATE places SET status = 'removed', removed_at = ?, updated_at = ? WHERE place_id = ?",
                (ts, ts, pid),
            )
        return len(missing)

    def link_domain_place(
        self,
        *,
        domain_key: str,
        registrable_domain: str,
        canonical_url: str,
        seed_url: str,
        is_custom_domain: bool,
        builder_platform: str | None,
        website_source: str,
        match_confidence: str,
        place_id: str,
        now: str | None = None,
    ) -> None:
        """Upsert a domain record and link it to ``place_id`` via ``domain_places``."""
        ts = now or utc_now_iso()
        self.conn.execute(
            """
            INSERT INTO domains (
                domain_key, registrable_domain, canonical_url, seed_url,
                is_custom_domain, builder_platform, website_source, match_confidence,
                status, first_seen_at, last_seen_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
            ON CONFLICT(domain_key) DO UPDATE SET
                last_seen_at = excluded.last_seen_at,
                updated_at = excluded.updated_at
            """,
            (
                domain_key,
                registrable_domain,
                canonical_url,
                seed_url,
                1 if is_custom_domain else 0,
                builder_platform,
                website_source,
                match_confidence,
                ts,
                ts,
                ts,
            ),
        )
        self.conn.execute(
            "INSERT OR IGNORE INTO domain_places (domain_key, place_id) VALUES (?, ?)",
            (domain_key, place_id),
        )

    def rebuild_domain_rollups(
        self,
        *,
        max_chain_locations: int = 8,
        now: str | None = None,
    ) -> int:
        """Recompute location counts, names, categories, and neighborhoods per domain.

        Returns:
            Number of domains marked ``excluded_chain`` due to exceeding
            ``max_chain_locations``.
        """
        ts = now or utc_now_iso()
        domain_rows = self.conn.execute("SELECT domain_key, status FROM domains").fetchall()
        excluded_count = 0

        for drow in domain_rows:
            dkey = drow["domain_key"]
            places = self.conn.execute(
                """
                SELECT p.name, p.bucket_category, p.neighborhood
                FROM domain_places dp
                JOIN places p ON p.place_id = dp.place_id
                WHERE dp.domain_key = ? AND p.status = 'active' AND p.is_excluded = 0
                ORDER BY p.name ASC
                """,
                (dkey,),
            ).fetchall()

            names: list[str] = []
            seen_names: set[str] = set()
            cats: list[str] = []
            hoods: list[str] = []
            for p in places:
                if p["name"] not in seen_names:
                    names.append(p["name"])
                    seen_names.add(p["name"])
                cats.append(p["bucket_category"])
                hoods.append(p["neighborhood"])

            loc_count = len(places)
            primary_name = names[0] if names else None
            primary_cat = Counter(cats).most_common(1)[0][0] if cats else None
            primary_hood = Counter(hoods).most_common(1)[0][0] if hoods else None
            unique_cats = sorted(set(cats))
            unique_hoods = sorted(set(hoods))

            new_status = drow["status"]
            status_reason = None
            if loc_count > max_chain_locations and drow["status"] not in ("dead", "parked", "redirected_social"):
                new_status = "excluded_chain"
                status_reason = f"location_count={loc_count} > {max_chain_locations}"
                excluded_count += 1

            self.conn.execute(
                """
                UPDATE domains SET
                    primary_name = ?,
                    business_names_json = ?,
                    primary_category = ?,
                    categories_json = ?,
                    primary_neighborhood = ?,
                    neighborhoods_json = ?,
                    location_count = ?,
                    status = ?,
                    status_reason = COALESCE(?, status_reason),
                    updated_at = ?
                WHERE domain_key = ?
                """,
                (
                    primary_name,
                    json.dumps(names, ensure_ascii=False),
                    primary_cat,
                    json.dumps(unique_cats, ensure_ascii=False),
                    primary_hood,
                    json.dumps(unique_hoods, ensure_ascii=False),
                    loc_count,
                    new_status,
                    status_reason,
                    ts,
                    dkey,
                ),
            )
        self.conn.commit()
        return excluded_count

    def get_places_for_search(
        self,
        *,
        neighborhood: str | None = None,
        category: str | None = None,
    ) -> list[sqlite3.Row]:
        """Return active, non-excluded places without a standalone website, prioritized by signal quality."""
        clauses = [
            "status = 'active'",
            "is_excluded = 0",
            "(raw_website IS NULL OR raw_website = '')",
        ]
        params: list[Any] = []
        if neighborhood:
            clauses.append("neighborhood = ?")
            params.append(neighborhood)
        if category:
            clauses.append("bucket_category = ?")
            params.append(category)

        where_sql = " AND ".join(clauses)
        return self.conn.execute(
            f"""
            SELECT *,
                (CASE WHEN osm_id IS NOT NULL AND overture_id IS NOT NULL THEN 3 ELSE 0 END)
                + (CASE WHEN phone_norm IS NOT NULL THEN 2 ELSE 0 END)
                + (CASE WHEN address IS NOT NULL THEN 1 ELSE 0 END)
                + COALESCE(overture_confidence, 0.0) AS priority_score
            FROM places
            WHERE {where_sql}
            ORDER BY priority_score DESC, name ASC
            """,
            params,
        ).fetchall()

    def get_cached_search(self, query_hash: str, ttl_days: int = 90) -> list[dict[str, Any]] | None:
        """Return cached search results if present and fresher than ``ttl_days``."""
        row = self.conn.execute(
            "SELECT results_json, queried_at FROM search_cache WHERE query_hash = ?",
            (query_hash,),
        ).fetchone()
        if not row:
            return None
        try:
            queried_dt = datetime.fromisoformat(row["queried_at"])
            if queried_dt.tzinfo is None:
                queried_dt = queried_dt.replace(tzinfo=timezone.utc)
            if datetime.now(timezone.utc) - queried_dt > timedelta(days=ttl_days):
                return None
        except ValueError:
            return None
        return json.loads(row["results_json"])

    def put_cached_search(
        self,
        *,
        query_hash: str,
        place_id: str | None,
        provider: str,
        query_text: str,
        results: list[dict[str, Any]],
        now: str | None = None,
    ) -> None:
        """Store search results in ``search_cache``."""
        ts = now or utc_now_iso()
        self.conn.execute(
            """
            INSERT OR REPLACE INTO search_cache (
                query_hash, place_id, provider, query_text, results_json, queried_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (query_hash, place_id, provider, query_text, json.dumps(results, ensure_ascii=False), ts),
        )
        self.conn.commit()

    def update_place_website(
        self,
        *,
        place_id: str,
        raw_website: str,
        website_source: str,
        match_confidence: str,
        now: str | None = None,
    ) -> None:
        """Persist a discovered website onto a place row."""
        ts = now or utc_now_iso()
        self.conn.execute(
            """
            UPDATE places SET
                raw_website = ?,
                website_source = ?,
                match_confidence = ?,
                updated_at = ?
            WHERE place_id = ?
            """,
            (raw_website, website_source, match_confidence, ts, place_id),
        )
        self.conn.commit()

    def get_domains_to_probe(
        self,
        *,
        force: bool = False,
        retry_dead: bool = False,
        neighborhood: str | None = None,
        category: str | None = None,
        limit: int | None = None,
    ) -> list[sqlite3.Row]:
        """Select candidate domains for HTTP probing."""
        clauses = ["location_count > 0", "status != 'excluded_chain'"]
        params: list[Any] = []
        if not force:
            if retry_dead:
                clauses.append("status IN ('pending', 'dead')")
            else:
                clauses.append("status = 'pending'")
        if neighborhood:
            clauses.append("(primary_neighborhood = ? OR neighborhoods_json LIKE ?)")
            params.extend([neighborhood, f'%"{neighborhood}"%'])
        if category:
            clauses.append("(primary_category = ? OR categories_json LIKE ?)")
            params.extend([category, f'%"{category}"%'])

        where_sql = " AND ".join(clauses)
        limit_sql = f" LIMIT {int(limit)}" if limit is not None else ""
        return self.conn.execute(
            f"""
            SELECT * FROM domains
            WHERE {where_sql}
            ORDER BY location_count DESC, domain_key ASC
            {limit_sql}
            """,
            params,
        ).fetchall()

    def save_probe_result(
        self,
        domain_key: str,
        fields: dict[str, Any],
        now: str | None = None,
    ) -> None:
        """Persist probed technical/UX signals and clean text for ``domain_key``."""
        ts = now or utc_now_iso()
        verified_at = ts if fields.get("status") == "active" else None
        self.conn.execute(
            """
            UPDATE domains SET
                canonical_url = COALESCE(?, canonical_url),
                status = ?,
                status_reason = ?,
                http_status = ?,
                uses_https = ?,
                load_time_ms = ?,
                html_bytes = ?,
                cms_platform = ?,
                has_viewport_meta = ?,
                has_favicon = ?,
                has_meta_description = ?,
                has_og_tags = ?,
                has_structured_data = ?,
                h1_count = ?,
                img_count = ?,
                img_missing_alt_count = ?,
                detected_languages_json = ?,
                has_lang_switcher = ?,
                copyright_year = ?,
                has_contact_form = ?,
                booking_or_shop_widget = ?,
                page_title = ?,
                meta_description = ?,
                pages_crawled_count = ?,
                crawled_urls_json = ?,
                text_char_count = ?,
                site_text_clean = ?,
                probed_at = ?,
                last_verified_at = COALESCE(?, last_verified_at),
                updated_at = ?
            WHERE domain_key = ?
            """,
            (
                fields.get("canonical_url"),
                fields["status"],
                fields.get("status_reason"),
                fields.get("http_status"),
                1 if fields.get("uses_https") else 0,
                fields.get("load_time_ms"),
                fields.get("html_bytes"),
                fields.get("cms_platform"),
                fields.get("has_viewport_meta"),
                fields.get("has_favicon"),
                fields.get("has_meta_description"),
                fields.get("has_og_tags"),
                fields.get("has_structured_data"),
                fields.get("h1_count"),
                fields.get("img_count"),
                fields.get("img_missing_alt_count"),
                json.dumps(fields.get("detected_languages") or [], ensure_ascii=False),
                fields.get("has_lang_switcher"),
                fields.get("copyright_year"),
                fields.get("has_contact_form"),
                fields.get("booking_or_shop_widget"),
                fields.get("page_title"),
                fields.get("meta_description"),
                fields.get("pages_crawled_count", 0),
                json.dumps(fields.get("crawled_urls") or [], ensure_ascii=False),
                fields.get("text_char_count", 0),
                fields.get("site_text_clean"),
                ts,
                verified_at,
                ts,
                domain_key,
            ),
        )
        self.conn.commit()

    def merge_redirected_domain(
        self,
        *,
        old_domain_key: str,
        target_domain_key: str,
        now: str | None = None,
    ) -> None:
        """Re-point ``domain_places`` from a redirecting domain to an existing canonical domain."""
        ts = now or utc_now_iso()
        target_exists = self.conn.execute(
            "SELECT 1 FROM domains WHERE domain_key = ?", (target_domain_key,)
        ).fetchone()
        if not target_exists:
            return
        place_rows = self.conn.execute(
            "SELECT place_id FROM domain_places WHERE domain_key = ?", (old_domain_key,)
        ).fetchall()
        for pr in place_rows:
            self.conn.execute(
                "INSERT OR IGNORE INTO domain_places (domain_key, place_id) VALUES (?, ?)",
                (target_domain_key, pr["place_id"]),
            )
        self.conn.execute("DELETE FROM domain_places WHERE domain_key = ?", (old_domain_key,))
        self.conn.execute(
            """
            UPDATE domains SET
                status = 'redirected_merged',
                status_reason = ?,
                location_count = 0,
                probed_at = ?,
                updated_at = ?
            WHERE domain_key = ?
            """,
            (f"redirected to {target_domain_key}", ts, ts, old_domain_key),
        )
        self.conn.commit()

    def update_domain_payload_hash(self, domain_key: str, payload_hash: str) -> None:
        """Persist computed ``payload_hash`` onto ``domains``."""
        self.conn.execute(
            "UPDATE domains SET payload_hash = ? WHERE domain_key = ?",
            (payload_hash, domain_key),
        )

    def get_domains_for_export(
        self,
        *,
        include_inactive: bool = False,
        neighborhood: str | None = None,
        category: str | None = None,
        cms: str | None = None,
        custom_only: bool = False,
        builder_only: bool = False,
        limit: int | None = None,
    ) -> list[sqlite3.Row]:
        """Query domains matching export/rating filters."""
        clauses = ["location_count > 0"]
        params: list[Any] = []
        if not include_inactive:
            clauses.append("status = 'active'")
        else:
            clauses.append("status != 'excluded_chain'")
        if neighborhood:
            clauses.append("(primary_neighborhood = ? OR neighborhoods_json LIKE ?)")
            params.extend([neighborhood, f'%"{neighborhood}"%'])
        if category:
            clauses.append("(primary_category = ? OR categories_json LIKE ?)")
            params.extend([category, f'%"{category}"%'])
        if cms:
            clauses.append("LOWER(COALESCE(cms_platform, '')) = LOWER(?)")
            params.append(cms)
        if custom_only:
            clauses.append("is_custom_domain = 1")
        elif builder_only:
            clauses.append("is_custom_domain = 0")

        where_sql = " AND ".join(clauses)
        limit_sql = f" LIMIT {int(limit)}" if limit is not None else ""
        return self.conn.execute(
            f"""
            SELECT * FROM domains
            WHERE {where_sql}
            ORDER BY location_count DESC, domain_key ASC
            {limit_sql}
            """,
            params,
        ).fetchall()

    def get_domain_locations_map(self, domain_keys: list[str] | None = None) -> dict[str, list[dict[str, Any]]]:
        """Return ``{domain_key: [place_dicts...]}`` for joined Riga locations."""
        if domain_keys is not None and not domain_keys:
            return {}
        if domain_keys is None:
            rows = self.conn.execute(
                """
                SELECT dp.domain_key, p.place_id, p.name, p.neighborhood, p.address,
                       p.raw_category, p.bucket_category, p.lat, p.lon
                FROM domain_places dp
                JOIN places p ON p.place_id = dp.place_id
                WHERE p.status = 'active' AND p.is_excluded = 0
                ORDER BY p.name ASC
                """
            ).fetchall()
        else:
            placeholders = ",".join("?" for _ in domain_keys)
            rows = self.conn.execute(
                f"""
                SELECT dp.domain_key, p.place_id, p.name, p.neighborhood, p.address,
                       p.raw_category, p.bucket_category, p.lat, p.lon
                FROM domain_places dp
                JOIN places p ON p.place_id = dp.place_id
                WHERE dp.domain_key IN ({placeholders}) AND p.status = 'active' AND p.is_excluded = 0
                ORDER BY p.name ASC
                """,
                domain_keys,
            ).fetchall()

        out: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            out.setdefault(r["domain_key"], []).append(
                {
                    "place_id": r["place_id"],
                    "name": r["name"],
                    "neighborhood": r["neighborhood"],
                    "address": r["address"],
                    "raw_category": r["raw_category"],
                    "bucket_category": r["bucket_category"],
                    "lat": r["lat"],
                    "lon": r["lon"],
                }
            )
        return out

    def has_cached_rating(
        self,
        *,
        domain_key: str,
        payload_hash: str,
        prompt_hash: str,
        model: str,
    ) -> bool:
        """Check whether a rating already exists for ``(domain_key, payload_hash, prompt_hash, model)``."""
        row = self.conn.execute(
            """
            SELECT 1 FROM ratings
            WHERE domain_key = ? AND payload_hash = ? AND prompt_hash = ? AND model = ?
            LIMIT 1
            """,
            (domain_key, payload_hash, prompt_hash, model),
        ).fetchone()
        return row is not None

    def save_rating(
        self,
        *,
        domain_key: str,
        payload_hash: str,
        prompt_hash: str,
        model: str,
        rating: dict[str, Any],
        raw_response_json: str,
        now: str | None = None,
    ) -> None:
        """Insert or replace a validated LLM site rating."""
        ts = now or utc_now_iso()
        subs = rating["sub_scores"]
        self.conn.execute(
            """
            INSERT OR REPLACE INTO ratings (
                domain_key, payload_hash, prompt_hash, model,
                overall_score, lead_tier, site_quality_score,
                design_modernity_score, ux_mobile_score,
                technical_seo_score, conversion_readiness_score,
                business_type, niche_tags_json, issues_json, opportunities_json,
                summary, raw_response_json, rated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                domain_key,
                payload_hash,
                prompt_hash,
                model,
                rating["overall_score"],
                rating["lead_tier"],
                rating["site_quality_score"],
                subs["design_modernity"],
                subs["ux_mobile"],
                subs["technical_seo"],
                subs["conversion_readiness"],
                rating["business_type"],
                json.dumps(rating.get("niche_tags") or [], ensure_ascii=False),
                json.dumps(rating.get("issues") or [], ensure_ascii=False),
                json.dumps(rating.get("opportunities") or [], ensure_ascii=False),
                rating["summary"],
                raw_response_json,
                ts,
            ),
        )
        self.conn.commit()

    def get_latest_ratings_map(self) -> dict[str, dict[str, Any]]:
        """Return ``{domain_key: latest_rating_dict}`` across all rated domains."""
        rows = self.conn.execute(
            """
            SELECT r.*
            FROM ratings r
            INNER JOIN (
                SELECT domain_key, MAX(id) AS max_id
                FROM ratings
                GROUP BY domain_key
            ) lr ON r.id = lr.max_id
            """
        ).fetchall()
        out: dict[str, dict[str, Any]] = {}
        for r in rows:
            out[r["domain_key"]] = {
                "model": r["model"],
                "overall_score": r["overall_score"],
                "lead_tier": r["lead_tier"],
                "site_quality_score": r["site_quality_score"],
                "sub_scores": {
                    "design_modernity": r["design_modernity_score"],
                    "ux_mobile": r["ux_mobile_score"],
                    "technical_seo": r["technical_seo_score"],
                    "conversion_readiness": r["conversion_readiness_score"],
                },
                "business_type": r["business_type"],
                "niche_tags": json.loads(r["niche_tags_json"]),
                "issues": json.loads(r["issues_json"]),
                "opportunities": json.loads(r["opportunities_json"]),
                "summary": r["summary"],
                "rated_at": r["rated_at"],
            }
        return out

    def start_crawl_run(self, scope: dict[str, Any]) -> int:
        cur = self.conn.execute(
            "INSERT INTO crawl_runs (started_at, scope_json, status) VALUES (?, ?, 'running')",
            (utc_now_iso(), json.dumps(scope, ensure_ascii=False)),
        )
        self.conn.commit()
        return int(cur.lastrowid)

    def finish_crawl_run(
        self,
        run_id: int,
        *,
        status: str,
        places_osm: int,
        places_overture: int,
        places_merged: int,
        places_excluded: int,
        domains_linked: int,
    ) -> None:
        self.conn.execute(
            """
            UPDATE crawl_runs SET
                finished_at = ?,
                status = ?,
                places_osm = ?,
                places_overture = ?,
                places_merged = ?,
                places_excluded = ?,
                domains_linked = ?
            WHERE id = ?
            """,
            (
                utc_now_iso(),
                status,
                places_osm,
                places_overture,
                places_merged,
                places_excluded,
                domains_linked,
                run_id,
            ),
        )
        self.conn.commit()

    def start_rate_run(
        self,
        *,
        model: str,
        prompt_hash: str,
        scope: dict[str, Any],
        total_candidates: int,
    ) -> int:
        cur = self.conn.execute(
            """
            INSERT INTO rate_runs (started_at, model, prompt_hash, scope_json, status, total_candidates)
            VALUES (?, ?, ?, ?, 'running', ?)
            """,
            (utc_now_iso(), model, prompt_hash, json.dumps(scope, ensure_ascii=False), total_candidates),
        )
        self.conn.commit()
        return int(cur.lastrowid)

    def finish_rate_run(self, run_id: int, *, status: str, summary: Any) -> None:
        self.conn.execute(
            """
            UPDATE rate_runs SET
                finished_at = ?,
                status = ?,
                cache_hits = ?,
                rated_api = ?,
                errors = ?,
                batches_sent = ?,
                api_requests = ?,
                fallback_requests = ?,
                prompt_tokens = ?,
                cached_tokens = ?,
                completion_tokens = ?,
                estimated_cost_usd = ?
            WHERE id = ?
            """,
            (
                utc_now_iso(),
                status,
                summary.cache_hits,
                summary.rated_api,
                summary.errors,
                summary.batches_sent,
                summary.api_requests,
                summary.fallback_requests,
                summary.prompt_tokens,
                summary.cached_tokens,
                summary.completion_tokens,
                summary.cost_usd,
                run_id,
            ),
        )
        self.conn.commit()

    def log_rating_error(
        self,
        *,
        run_id: int | None,
        domain_key: str,
        model: str,
        prompt_hash: str,
        error_message: str,
        raw_response: str | None = None,
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO rating_errors (run_id, domain_key, model, prompt_hash, error_message, raw_response, occurred_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (run_id, domain_key, model, prompt_hash, error_message, raw_response, utc_now_iso()),
        )
        self.conn.commit()

    def get_stats(self, *, top_n: int = 10, sort_by: str = "lead_score") -> dict[str, Any]:
        """Compute database coverage statistics and top-rated websites."""
        place_counts = self.conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'active' AND is_excluded = 0 THEN 1 ELSE 0 END) AS active_included,
                SUM(CASE WHEN status = 'active' AND is_excluded = 1 THEN 1 ELSE 0 END) AS excluded,
                SUM(CASE WHEN status = 'active' AND is_excluded = 0 AND raw_website IS NOT NULL AND raw_website != '' THEN 1 ELSE 0 END) AS with_website
            FROM places
            """
        ).fetchone()

        domain_counts = self.conn.execute(
            """
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead,
                SUM(CASE WHEN status = 'parked' THEN 1 ELSE 0 END) AS parked,
                SUM(CASE WHEN status = 'redirected_social' THEN 1 ELSE 0 END) AS redirected_social,
                SUM(CASE WHEN status = 'excluded_chain' THEN 1 ELSE 0 END) AS excluded_chain,
                SUM(CASE WHEN status = 'active' AND is_custom_domain = 1 THEN 1 ELSE 0 END) AS custom_domains,
                SUM(CASE WHEN status = 'active' AND is_custom_domain = 0 THEN 1 ELSE 0 END) AS builder_domains
            FROM domains
            """
        ).fetchone()

        by_hood = [
            dict(r)
            for r in self.conn.execute(
                """
                SELECT primary_neighborhood AS neighborhood, COUNT(*) AS count
                FROM domains
                WHERE status = 'active'
                GROUP BY primary_neighborhood
                ORDER BY count DESC
                """
            ).fetchall()
        ]
        by_cat = [
            dict(r)
            for r in self.conn.execute(
                """
                SELECT primary_category AS category, COUNT(*) AS count
                FROM domains
                WHERE status = 'active'
                GROUP BY primary_category
                ORDER BY count DESC
                """
            ).fetchall()
        ]
        by_cms = [
            dict(r)
            for r in self.conn.execute(
                """
                SELECT COALESCE(cms_platform, 'Unknown') AS cms, COUNT(*) AS count
                FROM domains
                WHERE status = 'active'
                GROUP BY cms
                ORDER BY count DESC
                """
            ).fetchall()
        ]

        rated_count = self.conn.execute(
            "SELECT COUNT(DISTINCT domain_key) AS c FROM ratings"
        ).fetchone()["c"]

        order_clause = {
            "lead_score": "r.overall_score DESC, r.site_quality_score ASC",
            "quality_asc": "r.site_quality_score ASC, r.overall_score DESC",
            "quality_desc": "r.site_quality_score DESC, r.overall_score ASC",
        }.get(sort_by, "r.overall_score DESC")

        top_rows = [
            dict(r)
            for r in self.conn.execute(
                f"""
                SELECT d.domain_key, d.canonical_url, d.primary_name, d.primary_category,
                       d.primary_neighborhood, d.cms_platform, d.is_custom_domain,
                       r.overall_score, r.lead_tier, r.site_quality_score,
                       r.business_type, r.summary
                FROM ratings r
                INNER JOIN (
                    SELECT domain_key, MAX(id) AS max_id
                    FROM ratings
                    GROUP BY domain_key
                ) lr ON r.id = lr.max_id
                JOIN domains d ON d.domain_key = r.domain_key
                WHERE d.status = 'active'
                ORDER BY {order_clause}
                LIMIT ?
                """,
                (top_n,),
            ).fetchall()
        ]

        return {
            "places": {k: (place_counts[k] or 0) for k in place_counts.keys()},
            "domains": {k: (domain_counts[k] or 0) for k in domain_counts.keys()},
            "rated_domains": rated_count or 0,
            "by_neighborhood": by_hood,
            "by_category": by_cat,
            "by_cms": by_cms,
            "top_leads": top_rows,
        }
