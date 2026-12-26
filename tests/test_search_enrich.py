import os
import threading
import time
import unittest
from unittest.mock import Mock, patch

import requests

from busyscrape.cli import build_parser
from busyscrape.config import SearchConfig
from busyscrape.db import Database
from busyscrape.enrich_search import run_search_enrichment, score_homepage_match
from busyscrape.search_providers import BraveSearchProvider, SearchResult

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILTERS_PATH = os.path.join(ROOT, "config", "filters.json")


class _FakeSearchProvider:
    name = "fake"

    def __init__(self) -> None:
        self.calls = 0

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        self.calls += 1
        return [
            SearchResult("1188", "https://www.1188.lv/katalogs/bistro-lapa", "Directory"),
            SearchResult("IG", "https://instagram.com/bistrolapa", "Social"),
            SearchResult("Bistro Lapa", "https://bistrolapa.lv/", "Official site"),
        ]


class _ConcurrentFakeProvider:
    name = "brave"

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.calls: list[str] = []

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        time.sleep(0.01)
        with self._lock:
            self.calls.append(query)
        if "Alpha" in query:
            return [SearchResult("Alpha", "https://alpha-salon.lv/", "Riga")]
        if "Beta" in query:
            return [SearchResult("Beta", "https://facebook.com/beta", "FB")]
        return [SearchResult("Gamma", "https://unrelated-gamma.lv/", "Other")]


class TestSearchEnrich(unittest.TestCase):
    def test_homepage_verification_scoring(self) -> None:
        place = {
            "name": "Bistro Lapa",
            "norm_name": "lapa",
            "street_norm": "gertrudes iela",
            "phone_norm": "29112233",
        }
        good_html = (
            "<html lang='lv'><head><title>Bistro Lapa</title></head>"
            "<body><h1>Lapa</h1><p>Ģertrūdes iela 45, Rīga, LV-1011. Tel: +371 29112233</p></body></html>"
        )
        score, conf = score_homepage_match(place, "https://bistrolapa.lv/", good_html)
        self.assertGreaterEqual(score, 6)
        self.assertEqual(conf, "high")

        bad_html = "<html><head><title>Unrelated Corp</title></head><body><p>Tallinn</p></body></html>"
        _, conf_low = score_homepage_match(place, "https://unrelated.ee/", bad_html)
        self.assertEqual(conf_low, "low")

    def test_search_enrichment_with_cache_and_cap(self) -> None:
        db = Database(":memory:")
        try:
            db.upsert_place(
                {
                    "place_id": "osm:node/1",
                    "osm_id": "node/1",
                    "name": "Bistro Lapa",
                    "norm_name": "lapa",
                    "neighborhood": "Centrs",
                    "address": "Ģertrūdes iela 45",
                    "street_norm": "gertrudes iela",
                    "phone_norm": "29112233",
                    "lat": 56.955,
                    "lon": 24.125,
                    "raw_category": "restaurant",
                    "bucket_category": "food_drink",
                }
            )
            db.conn.commit()

            fake_provider = _FakeSearchProvider()
            html_map = {
                "https://bistrolapa.lv/": (
                    "<html lang='lv'><head><title>Bistro Lapa</title></head>"
                    "<body><h1>Bistro Lapa</h1><p>Ģertrūdes iela 45, Rīga. +371 29112233</p></body></html>"
                )
            }
            cfg = SearchConfig(provider="brave", max_queries=5, delay=0.0, filters_file=FILTERS_PATH)
            s1 = run_search_enrichment(
                db,
                cfg,
                provider_override=fake_provider,
                html_fetcher=lambda u: html_map.get(u),
            )
            self.assertEqual(s1.api_queries, 1)
            self.assertEqual(s1.matched_high, 1)
            self.assertEqual(fake_provider.calls, 1)

            d = db.conn.execute("SELECT * FROM domains WHERE domain_key = 'bistrolapa.lv'").fetchone()
            self.assertIsNotNone(d)
            self.assertEqual(d["website_source"], "search")
            self.assertEqual(d["match_confidence"], "high")
        finally:
            db.close()

    def test_brave_search_provider_uses_all_country_and_surfaces_error_body(self) -> None:
        ok_resp = Mock()
        ok_resp.status_code = 200
        ok_resp.raise_for_status.return_value = None
        ok_resp.json.return_value = {
            "web": {
                "results": [
                    {
                        "title": "Apavu remonts",
                        "url": "https://apavuremonts.lv/",
                        "description": "Rīga",
                    }
                ]
            }
        }
        with patch("requests.Session.request", return_value=ok_resp) as mock_req:
            provider = BraveSearchProvider(api_key="test-key")
            results = provider.search('"Apavu" Rīga', count=5)

        mock_req.assert_called_once_with(
            "GET",
            "https://api.search.brave.com/res/v1/web/search",
            params={"q": '"Apavu" Rīga', "count": 5, "country": "ALL"},
            headers={
                "Accept": "application/json",
                "Accept-Encoding": "gzip",
                "X-Subscription-Token": "test-key",
            },
            timeout=15.0,
        )
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0].url, "https://apavuremonts.lv/")

        err_resp = Mock()
        err_resp.status_code = 422
        err_resp.text = '{"error":{"detail":"Unable to validate request parameter(s)"}}'
        err_resp.raise_for_status.side_effect = requests.HTTPError("422 Client Error", response=err_resp)
        with patch("requests.Session.request", return_value=err_resp):
            with self.assertRaises(requests.HTTPError) as ctx:
                BraveSearchProvider(api_key="test-key").search('"Apavu" Rīga', count=5)
        self.assertIn("Unable to validate request parameter(s)", str(ctx.exception))

    def test_brave_search_provider_retries_on_429(self) -> None:
        rate_resp = Mock()
        rate_resp.status_code = 429
        rate_resp.headers = {"Retry-After": "0"}
        rate_resp.text = "rate limited"

        ok_resp = Mock()
        ok_resp.status_code = 200
        ok_resp.raise_for_status.return_value = None
        ok_resp.json.return_value = {
            "web": {"results": [{"title": "Site", "url": "https://site.lv/", "description": "desc"}]}
        }

        with patch("requests.Session.request", side_effect=[rate_resp, ok_resp]) as mock_req:
            provider = BraveSearchProvider(api_key="test-key", max_retries=2)
            results = provider.search('"Site" Rīga', count=5)

        self.assertEqual(mock_req.call_count, 2)
        self.assertEqual(provider.retries, 1)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0].url, "https://site.lv/")

    def test_concurrent_search_pipeline_respects_max_queries_and_cache(self) -> None:
        import hashlib
        from busyscrape.enrich_search import build_search_query

        db = Database(":memory:")
        try:
            places = [
                ("osm:node/10", "Alpha Salon", "alpha salon", "29000001"),
                ("osm:node/11", "Beta Barber", "beta barber", "29000002"),
                ("osm:node/12", "Gamma Nails", "gamma nails", "29000003"),
                ("osm:node/13", "Delta Spa", "delta spa", "29000004"),
                ("osm:node/14", "Cached Cafe", "cached cafe", "29000005"),
            ]
            for pid, name, norm_name, phone in places:
                db.upsert_place(
                    {
                        "place_id": pid,
                        "osm_id": pid.split(":", 1)[1],
                        "name": name,
                        "norm_name": norm_name,
                        "neighborhood": "Centrs",
                        "address": "Brīvības iela 10",
                        "street_norm": "brivibas iela",
                        "phone_norm": phone,
                        "lat": 56.955,
                        "lon": 24.125,
                        "raw_category": "beauty",
                        "bucket_category": "personal_care_body_art",
                    }
                )
            cached_place = {"name": "Cached Cafe", "norm_name": "cached cafe", "street_norm": "brivibas iela"}
            cached_q = build_search_query(cached_place)
            cached_qhash = hashlib.sha256(f"brave:{cached_q}".encode("utf-8")).hexdigest()
            db.put_cached_search(
                query_hash=cached_qhash,
                place_id="osm:node/14",
                provider="brave",
                query_text=cached_q,
                results=[{"title": "Cached Cafe", "url": "https://cachedcafe.lv/", "snippet": "Riga"}],
            )
            db.conn.commit()

            provider = _ConcurrentFakeProvider()
            html_map = {
                "https://alpha-salon.lv/": (
                    "<html lang='lv'><head><title>Alpha Salon</title></head>"
                    "<body><p>Brīvības iela 10, Rīga. +371 29000001</p></body></html>"
                ),
                "https://cachedcafe.lv/": (
                    "<html lang='lv'><head><title>Cached Cafe</title></head>"
                    "<body><p>Brīvības iela 10, Rīga. +371 29000005</p></body></html>"
                ),
                "https://unrelated-gamma.lv/": "<html><head><title>Other</title></head><body>Tallinn</body></html>",
            }
            cfg = SearchConfig(
                provider="brave",
                max_queries=3,
                concurrency=4,
                verify_concurrency=4,
                rate_limit=0,
                delay=0.0,
                filters_file=FILTERS_PATH,
            )
            with self.assertLogs("busyscrape.enrich_search", level="INFO") as log_ctx:
                summary = run_search_enrichment(
                    db,
                    cfg,
                    provider_override=provider,
                    html_fetcher=lambda u: html_map.get(u),
                )

            self.assertEqual(summary.candidates_total, 5)
            self.assertEqual(summary.cache_hits, 1)
            self.assertEqual(summary.api_queries, 3)
            self.assertEqual(len(provider.calls), 3)
            self.assertEqual(summary.matched_high, 2)
            self.assertEqual(summary.rejected, 2)
            joined_logs = "\n".join(log_ctx.output)
            self.assertIn("MATCH [high", joined_logs)
            self.assertIn("MISS ", joined_logs)
        finally:
            db.close()

    def test_search_cli_speed_flags(self) -> None:
        args = build_parser().parse_args(
            [
                "search",
                "-c",
                "40",
                "--verify-concurrency",
                "24",
                "--rate-limit",
                "50",
                "--max-retries",
                "2",
            ]
        )
        self.assertEqual(args.search_concurrency, 40)
        self.assertEqual(args.search_verify_concurrency, 24)
        self.assertEqual(args.search_rate_limit, 50.0)
        self.assertEqual(args.search_max_retries, 2)
        self.assertIsNone(args.delay)


if __name__ == "__main__":
    unittest.main()
