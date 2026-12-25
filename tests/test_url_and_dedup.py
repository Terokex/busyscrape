import os
import unittest

from busyscrape.dedup import merge_osm_and_overture, token_set_ratio
from busyscrape.filters import load_filters_config
from busyscrape.geo import ZoneCollection
from busyscrape.osm import parse_overpass_elements
from busyscrape.overture import parse_overture_rows
from busyscrape.url_utils import normalize_url

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ZONES_PATH = os.path.join(ROOT, "config", "riga_zones.geojson")
FILTERS_PATH = os.path.join(ROOT, "config", "filters.json")


class TestUrlAndDedup(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.zones = ZoneCollection.from_geojson(ZONES_PATH)
        cls.filters = load_filters_config(FILTERS_PATH)

    def test_custom_vs_builder_and_social_urls(self) -> None:
        u1 = normalize_url("https://www.kalvecoffee.com/?utm_source=ig", self.filters)
        self.assertIsNotNone(u1)
        assert u1 is not None
        self.assertEqual(u1.domain_key, "kalvecoffee.com")
        self.assertTrue(u1.is_custom_domain)
        self.assertFalse(u1.is_blocked_non_standalone)

        # Builder subdomains stay isolated per tenant
        m1 = normalize_url("https://salon-a.mozello.lv/", self.filters)
        m2 = normalize_url("https://salon-b.mozello.lv/", self.filters)
        self.assertIsNotNone(m1)
        self.assertIsNotNone(m2)
        assert m1 is not None and m2 is not None
        self.assertNotEqual(m1.domain_key, m2.domain_key)
        self.assertFalse(m1.is_custom_domain)
        self.assertEqual(m1.builder_platform, "Mozello")

        # Path-tenant builders (Wix / Google Sites)
        w1 = normalize_url("https://artist.wixsite.com/tattoo-riga", self.filters)
        w2 = normalize_url("https://artist.wixsite.com/ceramic-studio", self.filters)
        assert w1 is not None and w2 is not None
        self.assertEqual(w1.domain_key, "artist.wixsite.com/tattoo-riga")
        self.assertNotEqual(w1.domain_key, w2.domain_key)

        # Bare builder root rejected
        self.assertIsNone(normalize_url("https://mozello.lv", self.filters))

        # Social / Wolt / directory blocked
        ig = normalize_url("https://instagram.com/rigatattoo", self.filters)
        wolt = normalize_url("https://wolt.com/en/lva/riga/restaurant/test", self.filters)
        assert ig is not None and wolt is not None
        self.assertTrue(ig.is_blocked_non_standalone)
        self.assertTrue(wolt.is_blocked_non_standalone)

    def test_osm_overture_dedup_and_market_protection(self) -> None:
        self.assertGreaterEqual(token_set_ratio("mikla", "mikla"), 99.0)

        osm_raw = [
            {
                "type": "node",
                "id": 1001,
                "lat": 56.9592,
                "lon": 24.1088,
                "tags": {
                    "name": "Kafejnīca Mīkla",
                    "amenity": "cafe",
                    "addr:street": "Alberta iela",
                    "addr:housenumber": "12",
                },
            },
            # Two distinct stalls inside Āgenskalna tirgus sharing exact coordinates
            {
                "type": "node",
                "id": 1002,
                "lat": 56.9356,
                "lon": 24.0725,
                "tags": {
                    "name": "Siera Bode",
                    "shop": "cheese",
                    "addr:street": "Nometņu iela",
                    "addr:housenumber": "64",
                },
            },
        ]
        ovt_rows = [
            {
                "id": "ovt-1",
                "name": "Mikla Bakery",
                "lat": 56.9593,
                "lon": 24.1089,
                "basic_category": "cafe",
                "taxonomy_primary": "bakery",
                "taxonomy_hierarchy": ["eat_and_drink", "bakery"],
                "websites": ["https://miklabakery.lv"],
                "phones": ["+37122334455"],
                "addresses": [{"freeform": "Alberta iela 12", "postcode": "LV-1010"}],
                "confidence": 0.91,
            },
            {
                "id": "ovt-2",
                "name": "Ziedu Darbnīca",
                "lat": 56.9356,
                "lon": 24.0725,
                "basic_category": "florist",
                "taxonomy_primary": "florist",
                "taxonomy_hierarchy": ["retail", "florist"],
                "websites": ["https://ziedudarbnica.lv"],
                "phones": [],
                "addresses": [{"freeform": "Nometņu iela 64", "postcode": "LV-1002"}],
                "confidence": 0.85,
            },
        ]

        osm_places = parse_overpass_elements(osm_raw, self.zones, self.filters)
        ovt_places = parse_overture_rows(ovt_rows, self.zones, self.filters)
        merged, merged_count = merge_osm_and_overture(osm_places, ovt_places, radius_m=75.0)

        # Mikla merged; Siera Bode and Ziedu Darbnīca at same market address kept separate!
        self.assertEqual(merged_count, 1)
        self.assertEqual(len(merged), 3)
        mikla = next(p for p in merged if p["osm_id"] == "node/1001")
        self.assertEqual(mikla["overture_id"], "ovt-1")
        self.assertEqual(mikla["raw_website"], "https://miklabakery.lv/")


if __name__ == "__main__":
    unittest.main()
