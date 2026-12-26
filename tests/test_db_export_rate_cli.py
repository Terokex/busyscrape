import csv
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from busyscrape.cli import main
from busyscrape.config import ExportConfig, RateConfig
from busyscrape.db import Database
from busyscrape.exporter import run_export
from busyscrape.rater import run_rate
from busyscrape.setup_wizard import build_noninteractive_config


class _FakeBatchFallbackLLM:
    def __init__(self) -> None:
        self.calls = 0

    def chat(self, *, system_prompt: str, user_prompt: str, temperature: float = 0.1, json_mode: bool = True) -> str:
        self.calls += 1
        # First call is a batch with keys "0" and "1": return valid for "0", omit "1" to test fallback
        if '["0"]' in user_prompt and '["1"]' in user_prompt:
            return json.dumps(
                {
                    "ratings": {
                        "0": {
                            "overall_score": 88,
                            "lead_tier": "hot_lead",
                            "site_quality_score": 42,
                            "sub_scores": {
                                "design_modernity": 40,
                                "ux_mobile": 35,
                                "technical_seo": 50,
                                "conversion_readiness": 45,
                            },
                            "business_type": "Specialty Coffee Cafe",
                            "niche_tags": ["coffee", "cafe"],
                            "issues": ["Missing viewport meta", "No HTTPS"],
                            "opportunities": ["Modern responsive redesign"],
                            "summary": "Active Riga cafe with outdated non-mobile website.",
                        }
                    }
                }
            )
        # Single-item fallback for "1"
        return json.dumps(
            {
                "overall_score": 32,
                "lead_tier": "low_priority",
                "site_quality_score": 85,
                "sub_scores": {
                    "design_modernity": 85,
                    "ux_mobile": 88,
                    "technical_seo": 82,
                    "conversion_readiness": 84,
                },
                "business_type": "Tattoo Studio",
                "niche_tags": ["tattoo"],
                "issues": ["Minor meta polish"],
                "opportunities": ["Add JSON-LD schema"],
                "summary": "Well-structured modern studio website.",
            }
        )


class TestDbExportRateCli(unittest.TestCase):
    def _seed_db(self, db: Database) -> None:
        # 2-location mini-chain sharing site-a.lv + 1 single-location site-b.lv
        for idx, hood in enumerate(("Centrs", "Vecpilsēta"), start=1):
            pid = f"osm:node/{idx}"
            db.upsert_place(
                {
                    "place_id": pid,
                    "osm_id": f"node/{idx}",
                    "name": "Cafe Alfa",
                    "norm_name": "alfa",
                    "neighborhood": hood,
                    "address": f"Iela {idx}",
                    "lat": 56.95,
                    "lon": 24.11,
                    "raw_category": "cafe",
                    "bucket_category": "food_drink",
                    "raw_website": "https://site-a.lv/",
                    "website_source": "osm",
                    "match_confidence": "verified_tag",
                }
            )
            db.link_domain_place(
                domain_key="site-a.lv",
                registrable_domain="site-a.lv",
                canonical_url="https://site-a.lv/",
                seed_url="https://site-a.lv/",
                is_custom_domain=True,
                builder_platform=None,
                website_source="osm",
                match_confidence="verified_tag",
                place_id=pid,
            )

        db.upsert_place(
            {
                "place_id": "osm:node/3",
                "osm_id": "node/3",
                "name": "Ink Beta",
                "norm_name": "ink beta",
                "neighborhood": "Brasa",
                "address": "Miera iela 10",
                "lat": 56.97,
                "lon": 24.13,
                "raw_category": "tattoo",
                "bucket_category": "personal_care_body_art",
                "raw_website": "https://inkbeta.mozello.lv/",
                "website_source": "osm",
                "match_confidence": "verified_tag",
            }
        )
        db.link_domain_place(
            domain_key="inkbeta.mozello.lv",
            registrable_domain="mozello.lv",
            canonical_url="https://inkbeta.mozello.lv/",
            seed_url="https://inkbeta.mozello.lv/",
            is_custom_domain=False,
            builder_platform="Mozello",
            website_source="osm",
            match_confidence="verified_tag",
            place_id="osm:node/3",
        )
        db.rebuild_domain_rollups(max_chain_locations=8)

        db.save_probe_result(
            "site-a.lv",
            {
                "status": "active",
                "http_status": 200,
                "uses_https": False,
                "load_time_ms": 500,
                "cms_platform": "Custom/Static",
                "has_viewport_meta": 0,
                "has_favicon": 1,
                "has_meta_description": 0,
                "has_og_tags": 0,
                "has_structured_data": 0,
                "h1_count": 1,
                "img_count": 2,
                "img_missing_alt_count": 1,
                "detected_languages": ["lv"],
                "has_lang_switcher": 0,
                "copyright_year": 2019,
                "has_contact_form": 0,
                "booking_or_shop_widget": "none",
                "page_title": "Cafe Alfa",
                "pages_crawled_count": 1,
                "crawled_urls": ["https://site-a.lv/"],
                "text_char_count": 40,
                "site_text_clean": "Kafija un kūkas Centrā un Vecrīgā.",
            },
        )
        db.save_probe_result(
            "inkbeta.mozello.lv",
            {
                "status": "active",
                "http_status": 200,
                "uses_https": True,
                "load_time_ms": 300,
                "cms_platform": "Mozello",
                "has_viewport_meta": 1,
                "has_favicon": 1,
                "has_meta_description": 1,
                "has_og_tags": 1,
                "has_structured_data": 0,
                "h1_count": 1,
                "img_count": 4,
                "img_missing_alt_count": 0,
                "detected_languages": ["lv", "en"],
                "has_lang_switcher": 1,
                "copyright_year": 2026,
                "has_contact_form": 1,
                "booking_or_shop_widget": "none",
                "page_title": "Ink Beta Tattoo",
                "pages_crawled_count": 2,
                "crawled_urls": ["https://inkbeta.mozello.lv/"],
                "text_char_count": 45,
                "site_text_clean": "Custom tattoos on Miera iela.",
            },
        )

    def test_rate_batch_fallback_cache_and_exports(self) -> None:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        prompt_path = os.path.join(root, "prompts", "rate_site.md")

        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "test.db")
            db = Database(db_path)
            self._seed_db(db)

            llm = _FakeBatchFallbackLLM()
            rcfg = RateConfig(model="test-model", prompt_path=prompt_path, batch_size=5, concurrency=1)
            r1 = run_rate(db, rcfg, llm_client=llm)
            self.assertEqual(r1.rated_api, 2)
            self.assertEqual(r1.fallback_requests, 1)
            self.assertEqual(r1.errors, 0)

            # Second run should hit cache completely (0 API calls)
            r2 = run_rate(db, rcfg, llm_client=llm)
            self.assertEqual(r2.cache_hits, 2)
            self.assertEqual(r2.rated_api, 0)

            # Canonical JSONL + CSV + batch exports
            jsonl_path = os.path.join(tmpdir, "out.jsonl")
            csv_path = os.path.join(tmpdir, "out.csv")
            oai_path = os.path.join(tmpdir, "oai.jsonl")
            run_export(db, ExportConfig(output=jsonl_path, format="canonical", prompt_path=prompt_path, with_ratings=True))
            run_export(db, ExportConfig(output=csv_path, format="csv", prompt_path=prompt_path, with_ratings=True))
            run_export(db, ExportConfig(output=oai_path, format="openai-batch", prompt_path=prompt_path))

            with open(jsonl_path, encoding="utf-8") as f:
                recs = [json.loads(line) for line in f]
            self.assertEqual(len(recs), 2)
            alfa = next(r for r in recs if r["domain_key"] == "site-a.lv")
            self.assertEqual(alfa["location_count"], 2)
            self.assertEqual(alfa["latest_rating"]["lead_tier"], "hot_lead")

            with open(csv_path, encoding="utf-8") as f:
                rows = list(csv.DictReader(f))
            self.assertEqual(len(rows), 2)

            with open(oai_path, encoding="utf-8") as f:
                oai_recs = [json.loads(line) for line in f]
            self.assertEqual(oai_recs[0]["url"], "/v1/chat/completions")

            db.close()

            # CLI stats smoke test
            exit_code = main(["--db", db_path, "-q", "stats", "--json"])
            self.assertEqual(exit_code, 0)

    def test_setup_noninteractive_config(self) -> None:
        cfg = build_noninteractive_config(
            {},
            provider="openrouter",
            api_key_env="OPENROUTER_API_KEY",
            rate_model="openai/gpt-4o-mini",
            search_provider="brave",
            search_api_key_env="BRAVE_API_KEY",
        )
        self.assertEqual(cfg["ai"]["provider"], "openrouter")
        self.assertEqual(cfg["rate"]["model"], "openai/gpt-4o-mini")
        self.assertEqual(cfg["search"]["provider"], "brave")

    def test_dashboard_cli_parser(self) -> None:
        from busyscrape.cli import build_parser

        args = build_parser().parse_args(["dashboard", "--port", "4000", "--dev"])
        self.assertEqual(args.command, "dashboard")
        self.assertEqual(args.port, 4000)
        self.assertTrue(args.dev)
        self.assertIsNone(args.pm2)

        pm2_default = build_parser().parse_args(["dashboard", "--pm2"])
        self.assertEqual(pm2_default.pm2, "start")
        self.assertEqual(pm2_default.pm2_name, "busyscrape-dashboard")

        pm2_restart = build_parser().parse_args(
            ["dashboard", "--pm2", "restart", "--port", "8080", "--host", "0.0.0.0", "--rebuild", "--pm2-name", "custom-dash"]
        )
        self.assertEqual(pm2_restart.pm2, "restart")
        self.assertEqual(pm2_restart.port, 8080)
        self.assertEqual(pm2_restart.host, "0.0.0.0")
        self.assertTrue(pm2_restart.rebuild)
        self.assertEqual(pm2_restart.pm2_name, "custom-dash")

    def test_dashboard_pm2_guards(self) -> None:
        from busyscrape.cli import _run_dashboard_command, build_parser

        args_conflict = build_parser().parse_args(["dashboard", "--dev", "--pm2"])
        self.assertEqual(_run_dashboard_command(args_conflict, "data/busyscrape.db"), 1)

        args_pm2 = build_parser().parse_args(["dashboard", "--pm2", "status"])
        with patch("busyscrape.cli.shutil.which", return_value=None):
            self.assertEqual(_run_dashboard_command(args_pm2, "data/busyscrape.db"), 1)


if __name__ == "__main__":
    unittest.main()
