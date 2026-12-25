import os
import unittest

from busyscrape.filters import (
    classify_and_filter_place,
    fold_latvian,
    load_filters_config,
    normalize_business_name,
    normalize_phone,
)
from busyscrape.geo import ZoneCollection

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ZONES_PATH = os.path.join(ROOT, "config", "riga_zones.geojson")
FILTERS_PATH = os.path.join(ROOT, "config", "filters.json")


class TestGeoAndFilters(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.zones = ZoneCollection.from_geojson(ZONES_PATH)
        cls.filters = load_filters_config(FILTERS_PATH)

    def test_canonical_riga_landmarks(self) -> None:
        # Town Hall Square -> Vecpilsēta
        self.assertEqual(self.zones.find_neighborhood(56.9474, 24.1062), "Vecpilsēta")
        # Alberta iela -> Centrs
        self.assertEqual(self.zones.find_neighborhood(56.9592, 24.1088), "Centrs")
        # Avotu iela -> Avoti
        self.assertEqual(self.zones.find_neighborhood(56.9520, 24.1365), "Avoti")
        # Miera iela -> Brasa
        self.assertEqual(self.zones.find_neighborhood(56.9700, 24.1350), "Brasa")
        # Āgenskalna tirgus -> Āgenskalns
        self.assertEqual(self.zones.find_neighborhood(56.9356, 24.0725), "Āgenskalns")
        # Outside Riga center (Jūrmala)
        self.assertIsNone(self.zones.find_neighborhood(56.9720, 23.8000))

    def test_latvian_folding_and_name_norm(self) -> None:
        self.assertEqual(fold_latvian("Āgenskalna Kafejnīca Mīkla"), "Agenskalna Kafejnica Mikla")
        self.assertEqual(normalize_business_name("SIA Kafejnīca Mīkla"), "mikla")
        self.assertEqual(normalize_business_name("Kalve Coffee Roasters"), "kalve roasters")
        self.assertEqual(normalize_phone("+371 29 123 456"), "29123456")
        self.assertIsNone(normalize_phone("123"))

    def test_b2c_and_light_chain_filtering(self) -> None:
        # Independent tattoo shop -> included
        d1 = classify_and_filter_place(
            source="osm",
            name="Riga Ink Studio",
            osm_tags={"shop": "tattoo"},
            raw_category="tattoo",
            filters_cfg=self.filters,
        )
        self.assertTrue(d1.included)
        self.assertEqual(d1.bucket_category, "personal_care_body_art")

        # Local mini-chain (Kalve Coffee) -> included under light chain filter
        d2 = classify_and_filter_place(
            source="osm",
            name="Kalve Coffee",
            osm_tags={"amenity": "cafe"},
            raw_category="cafe",
            raw_website="https://kalvecoffee.com",
            filters_cfg=self.filters,
        )
        self.assertTrue(d2.included)
        self.assertEqual(d2.bucket_category, "food_drink")

        # Multinational / big LV chain -> excluded
        d3 = classify_and_filter_place(
            source="osm",
            name="Rimi Mini",
            osm_tags={"shop": "supermarket"},
            raw_category="supermarket",
            brand_wikidata="Q2067258",
            filters_cfg=self.filters,
        )
        self.assertFalse(d3.included)

        # Office / B2B -> excluded
        d4 = classify_and_filter_place(
            source="osm",
            name="Baltic IT Consulting",
            osm_tags={"office": "it"},
            raw_category="it",
            filters_cfg=self.filters,
        )
        self.assertFalse(d4.included)


if __name__ == "__main__":
    unittest.main()
