import os
import unittest

from bs4 import BeautifulSoup

from busyscrape.filters import load_filters_config
from busyscrape.prober import analyze_site_html, discover_key_internal_links

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILTERS_PATH = os.path.join(ROOT, "config", "filters.json")


class TestProber(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.filters = load_filters_config(FILTERS_PATH)

    def test_wordpress_signals_internal_links_and_no_pii(self) -> None:
        html = """
        <!doctype html>
        <html lang="lv">
        <head>
          <title>Skaistuma Studija Rīgā</title>
          <meta name="description" content="Matu griezumi un krāsošana Centrā.">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta property="og:title" content="Skaistuma Studija">
          <link rel="icon" href="/favicon.ico">
          <link rel="stylesheet" href="/wp-content/themes/salon/style.css">
          <script type="application/ld+json">{"@type": "HairSalon"}</script>
        </head>
        <body>
          <nav>
            <a href="/par-mums">Par mums</a>
            <a href="/pakalpojumi">Pakalpojumi</a>
            <a href="/kontakti">Kontakti</a>
            <a href="/en">EN</a>
            <a href="/lv">LV</a>
          </nav>
          <h1>Laipni lūdzam mūsu studijā</h1>
          <img src="/a.jpg" alt="Frizētava">
          <img src="/b.jpg">
          <p>Mēs atrodamies Rīgā, un piedāvājam pakalpojumus.</p>
          <form action="/send"><input type="email" name="email"><textarea name="msg"></textarea></form>
          <footer>© 2022 Skaistuma Studija | info@studija.lv | +371 29999999</footer>
        </body>
        </html>
        """
        soup = BeautifulSoup(html, "lxml")
        links = discover_key_internal_links("https://studija.lv/", soup, max_pages=3)
        self.assertEqual(
            links,
            [
                "https://studija.lv/par-mums",
                "https://studija.lv/pakalpojumi",
                "https://studija.lv/kontakti",
            ],
        )

        snap = analyze_site_html(
            final_url="https://studija.lv/",
            homepage_html=html,
            internal_pages=[("https://studija.lv/pakalpojumi", "<html><body><h1>Cenas</h1><p>Matu griezums 30 EUR</p></body></html>")],
            filters_cfg=self.filters,
            load_time_ms=420,
            http_status=200,
        )
        self.assertEqual(snap["status"], "active")
        self.assertEqual(snap["cms_platform"], "WordPress")
        self.assertTrue(snap["uses_https"])
        self.assertEqual(snap["has_viewport_meta"], 1)
        self.assertEqual(snap["has_meta_description"], 1)
        self.assertEqual(snap["has_og_tags"], 1)
        self.assertEqual(snap["has_structured_data"], 1)
        self.assertEqual(snap["img_count"], 2)
        self.assertEqual(snap["img_missing_alt_count"], 1)
        self.assertIn("lv", snap["detected_languages"])
        self.assertEqual(snap["has_lang_switcher"], 1)
        self.assertEqual(snap["copyright_year"], 2022)
        self.assertEqual(snap["has_contact_form"], 1)
        self.assertEqual(snap["pages_crawled_count"], 2)
        # Ensure no scraped contact fields exist in snapshot dict
        self.assertNotIn("emails", snap)
        self.assertNotIn("phones", snap)
        self.assertNotIn("socials", snap)

    def test_parked_and_social_redirect_detection(self) -> None:
        parked = analyze_site_html(
            final_url="http://oldcafe.lv/",
            homepage_html="<html><title>nano.lv</title><body><h1>Domēns ir reģistrēts</h1><p>nano.lv hosting</p></body></html>",
            internal_pages=[],
            filters_cfg=self.filters,
            load_time_ms=100,
            http_status=200,
        )
        self.assertEqual(parked["status"], "parked")

        redir = analyze_site_html(
            final_url="https://www.instagram.com/some_cafe_riga/",
            homepage_html="<html></html>",
            internal_pages=[],
            filters_cfg=self.filters,
            load_time_ms=120,
            http_status=200,
        )
        self.assertEqual(redir["status"], "redirected_social")


if __name__ == "__main__":
    unittest.main()
