import os
import unittest

from busyscrape.config import SearchConfig
from busyscrape.db import Database
from busyscrape.enrich_search import run_search_enrichment, score_homepage_match
from busyscrape.search_providers import SearchResult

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

            # Domain was created and linked
            d = db.conn.execute("SELECT * FROM domains WHERE domain_key = 'bistrolapa.lv'").fetchone()
            self.assertIsNotNone(d)
            self.assertEqual(d["website_source"], "search")
            self.assertEqual(d["match_confidence"], "high")
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
