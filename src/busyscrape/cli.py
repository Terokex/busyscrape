"""Command-line interface for ``busyscrape``."""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import subprocess
import threading
import time
import webbrowser
from pathlib import Path
from typing import Sequence

from busyscrape import __version__
from busyscrape.config import (
    DEFAULT_DB_PATH,
    DEFAULT_EXPORT_PATH,
    DEFAULT_FILTERS_PATH,
    DEFAULT_LOCAL_CONFIG_PATH,
    DEFAULT_PROMPT_PATH,
    DEFAULT_USER_CONFIG_PATH,
    DEFAULT_ZONES_PATH,
    ExportConfig,
    IngestConfig,
    ProbeConfig,
    RateConfig,
    SearchConfig,
    load_config_file,
    resolve_ai_endpoint,
    resolve_search_endpoint,
    save_config_file,
)
from busyscrape.db import Database
from busyscrape.dedup import run_ingest
from busyscrape.enrich_search import run_search_enrichment
from busyscrape.exporter import run_export
from busyscrape.logging_utils import configure_logging
from busyscrape.prober import run_probe
from busyscrape.progress import format_duration
from busyscrape.providers import list_provider_names, list_search_provider_names
from busyscrape.rater import run_rate
from busyscrape.setup_wizard import (
    build_noninteractive_config,
    format_effective_config,
    format_providers_table,
    run_interactive_setup,
    test_configured_endpoints,
)

logger = logging.getLogger(__name__)


def _add_ingest_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--zones-file", default=DEFAULT_ZONES_PATH, help=f"GeoJSON Riga zones file (default: {DEFAULT_ZONES_PATH})")
    p.add_argument("--filters-file", default=DEFAULT_FILTERS_PATH, help=f"Filters JSON file (default: {DEFAULT_FILTERS_PATH})")
    p.add_argument("--skip-osm", action="store_true", help="Skip OpenStreetMap Overpass ingestion")
    p.add_argument("--skip-overture", action="store_true", help="Skip Overture Maps DuckDB ingestion")
    p.add_argument("--overture-release", default=None, help="Explicit Overture Maps release string (default: latest STAC)")
    p.add_argument("--overture-min-confidence", type=float, default=0.4, help="Minimum Overture confidence threshold (default: 0.4)")
    p.add_argument("--dedup-radius-m", type=float, default=75.0, help="OSM<->Overture matching radius in meters (default: 75.0)")
    p.add_argument("--max-chain-locations", type=int, default=None, help="Exclude domains exceeding N Riga locations (default: from filters.json)")
    p.add_argument("--timeout", type=float, default=45.0, help="HTTP timeout in seconds (default: 45.0)")
    p.add_argument("--proxy", default=None, help="HTTP/HTTPS proxy URL")


def _add_probe_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("-c", "--concurrency", type=int, default=None, help="Parallel probe workers (default: 8)")
    p.add_argument("--delay", type=float, default=None, help="Base delay in seconds per worker (default: 0.1)")
    p.add_argument("--jitter", type=float, default=None, help="Random jitter in seconds (default: 0.1)")
    p.add_argument("--probe-timeout", type=float, default=12.0, help="HTTP probe timeout in seconds (default: 12.0)")
    p.add_argument("--max-retries", type=int, default=2, help="Max HTTP retries per page (default: 2)")
    p.add_argument("--max-internal-pages", type=int, default=None, help="Max internal pages per domain (default: 3)")
    p.add_argument("--max-text-chars", type=int, default=6000, help="Max cleaned site text chars stored (default: 6000)")
    p.add_argument("--force-probe", action="store_true", help="Re-probe already-probed domains")
    p.add_argument("--retry-dead", action="store_true", help="Retry previously dead domains")


def _add_export_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("-o", "--output", default=DEFAULT_EXPORT_PATH, help=f"Output file path (default: {DEFAULT_EXPORT_PATH})")
    p.add_argument(
        "--format",
        choices=["canonical", "openai-batch", "gemini-batch", "ollama-jsonl", "csv"],
        default="canonical",
        help="Output format (default: canonical)",
    )
    p.add_argument("--prompt", dest="prompt_path", default=None, help=f"System prompt template path (default: {DEFAULT_PROMPT_PATH})")
    p.add_argument("--batch-model", default="gpt-4o-mini", help="Model name embedded in batch export payloads")
    p.add_argument("--include-inactive", action="store_true", help="Include dead/parked/pending domains")
    p.add_argument("--with-ratings", action="store_true", help="Attach latest stored LLM rating to export")


def build_parser() -> argparse.ArgumentParser:
    """Build and return the top-level ``busyscrape`` argument parser."""
    parser = argparse.ArgumentParser(
        prog="busyscrape",
        description="Discover local Riga service-business websites, audit technical/UX signals, and prepare/rate leads for LLMs & dashboards.",
    )
    parser.add_argument("--version", action="version", version=f"busyscrape {__version__}")
    parser.add_argument("--config", default=None, help="Path to busyscrape.toml config file")
    parser.add_argument("--db", default=None, help=f"SQLite database path (default: {DEFAULT_DB_PATH})")
    parser.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"], help="Logging level (default: INFO)")
    parser.add_argument("-v", "--verbose", action="store_true", help="Shortcut for --log-level DEBUG")
    parser.add_argument("-q", "--quiet", action="store_true", help="Shortcut for --log-level WARNING")
    parser.add_argument("--log-file", default=None, help="Write full plain-text DEBUG logs to file")
    parser.add_argument("--no-color", action="store_true", help="Disable ANSI colors in terminal logs")

    sub = parser.add_subparsers(dest="command", required=True)

    # setup
    p_setup = sub.add_parser("setup", help="Interactive or flag-based setup for AI, search, and probe defaults")
    p_setup.add_argument("--global", dest="global_config", action="store_true", help=f"Save to {DEFAULT_USER_CONFIG_PATH} instead of ./{DEFAULT_LOCAL_CONFIG_PATH}")
    p_setup.add_argument("--show", action="store_true", help="Show effective resolved configuration and exit")
    p_setup.add_argument("--test", action="store_true", help="Test connectivity to the configured AI rating endpoint")
    p_setup.add_argument("--list-providers", action="store_true", help="List built-in AI and search provider presets")
    p_setup.add_argument("--provider", choices=list_provider_names(), default=None, help="AI provider preset for rate")
    p_setup.add_argument("--api-base", default=None, help="OpenAI-compatible AI API base URL")
    p_setup.add_argument("--api-key", default=None, help="AI API key stored in config (chmod 600)")
    p_setup.add_argument("--api-key-env", default=None, help="Env var name for AI API key")
    p_setup.add_argument("--rate-model", default=None, help="Model name for `rate`")
    p_setup.add_argument("--rate-batch-size", type=int, default=None, help="Batch size for `rate`")
    p_setup.add_argument("--rate-concurrency", type=int, default=None, help="Worker concurrency for `rate`")
    p_setup.add_argument("--search-provider", choices=list_search_provider_names(), default=None, help="Search enrichment provider preset")
    p_setup.add_argument("--search-base-url", default=None, help="Search provider base URL")
    p_setup.add_argument("--search-api-key", default=None, help="Search API key stored in config (chmod 600)")
    p_setup.add_argument("--search-api-key-env", default=None, help="Env var name for search API key")
    p_setup.add_argument("--probe-concurrency", type=int, default=None, help="Default probe concurrency")
    p_setup.add_argument("--probe-delay", type=float, default=None, help="Default probe delay (seconds)")
    p_setup.add_argument("--prompt", dest="setup_prompt", default=None, help="Default rating prompt path")

    # ingest
    p_ing = sub.add_parser("ingest", help="Ingest Riga POIs from OSM + Overture Maps, filter B2C, and deduplicate")
    _add_ingest_args(p_ing)

    # search
    p_sr = sub.add_parser("search", help="Enrich POIs missing websites via web search + homepage verification")
    p_sr.add_argument("--provider", dest="search_provider", choices=list_search_provider_names(), default=None, help="Search provider preset")
    p_sr.add_argument("--base-url", dest="search_base_url", default=None, help="Search provider base URL")
    p_sr.add_argument("--api-key", dest="search_api_key", default=None, help="Search provider API key")
    p_sr.add_argument("--max-queries", type=int, default=100, help="Max live search API queries per run (default: 100)")
    p_sr.add_argument("--cache-ttl-days", type=int, default=90, help="Search cache TTL in days (default: 90)")
    p_sr.add_argument("--neighborhood", default=None, help="Filter places by Riga neighborhood")
    p_sr.add_argument("--category", default=None, help="Filter places by bucket category")
    p_sr.add_argument("-c", "--concurrency", dest="search_concurrency", type=int, default=None, help="Parallel search API workers (default: 32)")
    p_sr.add_argument("--verify-concurrency", dest="search_verify_concurrency", type=int, default=None, help="Parallel homepage verification workers (default: 32)")
    p_sr.add_argument("--rate-limit", dest="search_rate_limit", type=float, default=None, help="Max live search requests/sec (default: 50 for Brave, 0=unlimited)")
    p_sr.add_argument("--delay", type=float, default=None, help="Optional minimum delay in seconds between search API requests (default: 0.0)")
    p_sr.add_argument("--max-retries", dest="search_max_retries", type=int, default=None, help="Max retries on 429/5xx/network errors (default: 3)")
    p_sr.add_argument("--timeout", type=float, default=15.0, help="Search/verification HTTP timeout (default: 15.0s)")
    p_sr.add_argument("--filters-file", default=DEFAULT_FILTERS_PATH, help="Filters JSON file")
    p_sr.add_argument("--dry-run", action="store_true", help="Show candidate counts without calling search API")

    # probe
    p_prb = sub.add_parser("probe", help="Probe candidate websites for liveness, technical/UX signals, and clean text")
    _add_probe_args(p_prb)
    p_prb.add_argument("--neighborhood", default=None, help="Filter domains by neighborhood")
    p_prb.add_argument("--category", default=None, help="Filter domains by bucket category")
    p_prb.add_argument("--limit", type=int, default=None, help="Max domains to probe")
    p_prb.add_argument("--proxy", default=None, help="HTTP/HTTPS proxy URL")
    p_prb.add_argument("--filters-file", default=DEFAULT_FILTERS_PATH, help="Filters JSON file")

    # export
    p_exp = sub.add_parser("export", help="Enrich domains with deterministic signals and export JSONL or CSV")
    _add_export_args(p_exp)
    p_exp.add_argument("--neighborhood", default=None, help="Filter by neighborhood")
    p_exp.add_argument("--category", default=None, help="Filter by bucket category")
    p_exp.add_argument("--cms", default=None, help="Filter by CMS platform (e.g. WordPress, Mozello)")
    p_exp.add_argument("--custom-only", action="store_true", help="Only export custom domains")
    p_exp.add_argument("--builder-only", action="store_true", help="Only export website-builder subdomains")
    p_exp.add_argument("--limit", type=int, default=None, help="Max records to export")

    # rate
    p_rate = sub.add_parser("rate", help="Evaluate active websites with an OpenAI-compatible LLM and cache ratings")
    p_rate.add_argument("--provider", dest="rate_provider", choices=list_provider_names(), default=None, help="AI provider preset")
    p_rate.add_argument("--api-base", dest="rate_api_base", default=None, help="OpenAI-compatible API base URL")
    p_rate.add_argument("--api-key", dest="rate_api_key", default=None, help="API key for rating endpoint")
    p_rate.add_argument("--model", dest="rate_model", default=None, help="Model name for rating")
    p_rate.add_argument("--prompt", dest="prompt_path", default=None, help=f"Prompt template path (default: {DEFAULT_PROMPT_PATH})")
    p_rate.add_argument("--concurrency", type=int, default=None, help="Parallel rating requests (default: 8)")
    p_rate.add_argument("--batch-size", type=int, default=None, help="Max sites packed per request (default: 6)")
    p_rate.add_argument("--batch-max-chars", type=int, default=None, help="Max combined prompt chars per batch (default: 18000)")
    p_rate.add_argument("--neighborhood", default=None, help="Filter by neighborhood")
    p_rate.add_argument("--category", default=None, help="Filter by bucket category")
    p_rate.add_argument("--cms", default=None, help="Filter by CMS platform")
    p_rate.add_argument("--limit", type=int, default=None, help="Max domains to rate")
    p_rate.add_argument("--force", action="store_true", help="Re-rate even if cached")
    p_rate.add_argument("--dry-run", action="store_true", help="Show candidate/cache counts without calling LLM API")

    # stats
    p_st = sub.add_parser("stats", help="Print database coverage statistics and top leads")
    p_st.add_argument("--top", type=int, default=10, help="Number of top domains to show (default: 10)")
    p_st.add_argument("--sort", choices=["lead_score", "quality_asc", "quality_desc"], default="lead_score", help="Sort order for top domains")
    p_st.add_argument("--json", action="store_true", help="Output stats as JSON")

    # dashboard
    p_dash = sub.add_parser("dashboard", help="Launch the local web UI dashboard for viewing & triaging leads")
    p_dash.add_argument("--host", default=None, help="Bind address (default: 127.0.0.1, or 0.0.0.0 with --pm2)")
    p_dash.add_argument("--port", type=int, default=3001, help="Server port (default: 3001)")
    p_dash.add_argument("--state-db", default=None, help="Override sidecar dashboard_state.db path")
    p_dash.add_argument("--dev", action="store_true", help="Run Vite dev server + tsx watch API")
    p_dash.add_argument("--open", action="store_true", help="Open the dashboard URL in your default browser")
    p_dash.add_argument("--rebuild", action="store_true", help="Rebuild the dashboard frontend & server bundle before starting")
    p_dash.add_argument(
        "--pm2",
        nargs="?",
        const="start",
        default=None,
        choices=["start", "restart", "stop", "delete", "status", "logs"],
        help="Manage the always-on dashboard via PM2 (default action: start)",
    )
    p_dash.add_argument("--pm2-name", default="busyscrape-dashboard", help="PM2 process name (default: busyscrape-dashboard)")

    # run (full chain)
    p_run = sub.add_parser("run", help="Chain ingest -> [search] -> probe -> export -> [rate]")
    _add_ingest_args(p_run)
    _add_probe_args(p_run)
    _add_export_args(p_run)
    p_run.add_argument("--with-search", action="store_true", help="Run missing-website search enrichment after ingest")
    p_run.add_argument("--search-provider", choices=list_search_provider_names(), default=None, help="Search provider preset")
    p_run.add_argument("--search-base-url", default=None, help="Search provider base URL")
    p_run.add_argument("--search-api-key", default=None, help="Search provider API key")
    p_run.add_argument("--max-queries", type=int, default=100, help="Max search queries if --with-search is set")
    p_run.add_argument("--search-concurrency", type=int, default=None, help="Parallel search API workers if --with-search is set")
    p_run.add_argument("--search-rate-limit", type=float, default=None, help="Max search requests/sec if --with-search is set")
    p_run.add_argument("--with-rate", action="store_true", help="Run LLM rating stage after export")
    p_run.add_argument("--rate-provider", choices=list_provider_names(), default=None, help="AI provider preset for rate")
    p_run.add_argument("--rate-api-base", default=None, help="AI API base URL for rate")
    p_run.add_argument("--rate-api-key", default=None, help="AI API key for rate")
    p_run.add_argument("--rate-model", default=None, help="AI model for rate")
    p_run.add_argument("--rate-concurrency", type=int, default=None, help="Rating worker concurrency")
    p_run.add_argument("--rate-batch-size", type=int, default=None, help="Rating batch size")
    p_run.add_argument("--rate-batch-max-chars", type=int, default=None, help="Rating batch max chars")
    p_run.add_argument("--neighborhood", default=None, help="Filter probe/export/rate by neighborhood")
    p_run.add_argument("--category", default=None, help="Filter probe/export/rate by bucket category")
    p_run.add_argument("--cms", default=None, help="Filter export/rate by CMS platform")
    p_run.add_argument("--custom-only", action="store_true", help="Export custom domains only")
    p_run.add_argument("--builder-only", action="store_true", help="Export builder subdomains only")
    p_run.add_argument("--limit", type=int, default=None, help="Max domains to probe/export/rate")

    return parser


def _print_stats(stats: dict, *, as_json: bool) -> None:
    if as_json:
        print(json.dumps(stats, ensure_ascii=False, indent=2))
        return
    pl = stats["places"]
    dm = stats["domains"]
    print("=== busyscrape database stats ===")
    print(
        f"Places: {pl['total']} total | {pl['active_included']} active B2C | "
        f"{pl['excluded']} excluded | {pl['with_website']} with standalone URL"
    )
    print(
        f"Domains: {dm['total']} total | {dm['active']} active ({dm['custom_domains']} custom, "
        f"{dm['builder_domains']} builder) | {dm['pending']} pending | "
        f"{dm['dead']} dead | {dm['parked']} parked | {dm['redirected_social']} social_redir | "
        f"{dm['excluded_chain']} chain_excl"
    )
    print(f"Rated domains: {stats['rated_domains']}")
    if stats["by_neighborhood"]:
        hood_str = ", ".join(f"{r['neighborhood']}: {r['count']}" for r in stats["by_neighborhood"])
        print(f"Active by neighborhood: {hood_str}")
    if stats["by_category"]:
        cat_str = ", ".join(f"{r['category']}: {r['count']}" for r in stats["by_category"])
        print(f"Active by category: {cat_str}")
    if stats["by_cms"]:
        cms_str = ", ".join(f"{r['cms']}: {r['count']}" for r in stats["by_cms"][:8])
        print(f"Top CMS/builders: {cms_str}")
    if stats["top_leads"]:
        print("\nTop evaluated websites:")
        for i, row in enumerate(stats["top_leads"], start=1):
            print(
                f"  {i:2d}. [{row['overall_score']:3d} | {row['lead_tier']:12s} | q={row['site_quality_score']:3d}] "
                f"{row['domain_key']} ({row['primary_neighborhood']}, {row['cms_platform']}) — {row['business_type']}"
            )


def _run_dashboard_command(args: argparse.Namespace, db_path: str) -> int:
    """Launch the local Node.js + Vite/React dashboard or manage it via PM2."""
    repo_root = Path(__file__).resolve().parents[2]
    dash_dir = repo_root / "dashboard"
    if not dash_dir.is_dir():
        logger.error("Dashboard directory not found at %s", dash_dir)
        return 1

    host = args.host or ("0.0.0.0" if getattr(args, "pm2", None) else "127.0.0.1")

    env = os.environ.copy()
    env["HOST"] = host
    env["PORT"] = str(args.port)
    env["API_PORT"] = str(args.port)
    env["BUSYSCRAPE_DB"] = db_path
    if args.state_db:
        env["BUSYSCRAPE_STATE_DB"] = args.state_db

    pm2_action = getattr(args, "pm2", None)
    if pm2_action:
        if args.dev:
            logger.error("--dev cannot be combined with --pm2.")
            return 1

        pm2_bin = shutil.which("pm2")
        if not pm2_bin:
            logger.error("PM2 is not installed or not in PATH. Install it globally with: npm install -g pm2")
            return 1

        pm2_name = getattr(args, "pm2_name", "busyscrape-dashboard")
        env["PM2_APP_NAME"] = pm2_name

        if pm2_action in ("start", "restart"):
            node_bin = shutil.which("node")
            npm_bin = shutil.which("npm")
            if not node_bin or not npm_bin:
                logger.error("Node.js and npm are required to run the dashboard.")
                return 1
            if not (dash_dir / "node_modules").exists():
                logger.error(
                    "Dashboard dependencies are not installed. Run: npm --prefix %s install",
                    dash_dir,
                )
                return 1
            ecosystem_file = repo_root / "ecosystem.config.cjs"
            if not ecosystem_file.is_file():
                logger.error("PM2 ecosystem file not found at %s", ecosystem_file)
                return 1

            dist_index = dash_dir / "dist" / "index.html"
            dist_server = dash_dir / "dist-server" / "index.js"
            if getattr(args, "rebuild", False) or pm2_action == "restart" or not dist_index.exists() or not dist_server.exists():
                logger.info("Building dashboard bundle...")
                build_res = subprocess.run([npm_bin, "run", "build"], cwd=str(dash_dir), env=env)
                if build_res.returncode != 0:
                    return build_res.returncode

            res = subprocess.run(
                [pm2_bin, "startOrRestart", str(ecosystem_file), "--update-env"],
                cwd=str(repo_root),
                env=env,
            )
            if res.returncode == 0:
                logger.info("Dashboard running under PM2 (%s) at http://%s:%s", pm2_name, host, args.port)
                logger.info("To persist across server reboots, run: pm2 save && pm2 startup")
            return res.returncode

        res = subprocess.run([pm2_bin, pm2_action, pm2_name], cwd=str(repo_root), env=env)
        return res.returncode

    node_bin = shutil.which("node")
    npm_bin = shutil.which("npm")
    if not node_bin or not npm_bin:
        logger.error("Node.js and npm are required to run the dashboard.")
        return 1

    if not (dash_dir / "node_modules").exists():
        logger.error(
            "Dashboard dependencies are not installed. Run: npm --prefix %s install",
            dash_dir,
        )
        return 1

    if not args.dev:
        dist_index = dash_dir / "dist" / "index.html"
        dist_server = dash_dir / "dist-server" / "index.js"
        if getattr(args, "rebuild", False) or not dist_index.exists() or not dist_server.exists():
            logger.info("Building dashboard...")
            build_res = subprocess.run([npm_bin, "run", "build"], cwd=str(dash_dir), env=env)
            if build_res.returncode != 0:
                return build_res.returncode
        cmd = [node_bin, "dist-server/index.js"]
        url = f"http://{host}:{args.port}"
    else:
        cmd = [npm_bin, "run", "dev"]
        url = "http://127.0.0.1:5173"

    if args.open:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()

    try:
        proc = subprocess.run(cmd, cwd=str(dash_dir), env=env)
        return proc.returncode
    except KeyboardInterrupt:
        return 0


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint for ``busyscrape``."""
    parser = build_parser()
    args = parser.parse_args(argv)

    level = logging.DEBUG if args.verbose else (logging.WARNING if args.quiet else getattr(logging, args.log_level))
    configure_logging(console_level=level, log_file=args.log_file, no_color=args.no_color)

    config_data, config_path = load_config_file(args.config)
    gen_cfg = config_data.get("general") or {}
    db_path = args.db or gen_cfg.get("db") or DEFAULT_DB_PATH

    if args.command == "setup":
        if args.list_providers:
            print(format_providers_table())
            return 0
        if args.show:
            print(format_effective_config(config_data, config_path))
            return 0
        if args.test:
            ok, lines = test_configured_endpoints(config_data)
            for ln in lines:
                print(ln)
            return 0 if ok else 1

        target_path = (
            DEFAULT_USER_CONFIG_PATH
            if args.global_config
            else (config_path or DEFAULT_LOCAL_CONFIG_PATH)
        )
        has_flags = any(
            getattr(args, attr) is not None
            for attr in (
                "provider",
                "api_base",
                "api_key",
                "api_key_env",
                "rate_model",
                "rate_batch_size",
                "rate_concurrency",
                "search_provider",
                "search_base_url",
                "search_api_key",
                "search_api_key_env",
                "probe_concurrency",
                "probe_delay",
                "setup_prompt",
            )
        )
        if has_flags:
            new_cfg = build_noninteractive_config(
                config_data,
                provider=args.provider,
                api_base=args.api_base,
                api_key=args.api_key,
                api_key_env=args.api_key_env,
                rate_model=args.rate_model,
                rate_batch_size=args.rate_batch_size,
                rate_concurrency=args.rate_concurrency,
                search_provider=args.search_provider,
                search_base_url=args.search_base_url,
                search_api_key=args.search_api_key,
                search_api_key_env=args.search_api_key_env,
                probe_concurrency=args.probe_concurrency,
                probe_delay=args.probe_delay,
                prompt_path=args.setup_prompt,
            )
            written = save_config_file(target_path, new_cfg)
            print(f"Saved configuration to {written}")
            return 0

        run_interactive_setup(config_data, target_path=target_path)
        return 0

    if args.command == "dashboard":
        return _run_dashboard_command(args, db_path)

    t_start = time.monotonic()
    db = Database(db_path)
    try:
        prb_cfg = config_data.get("probe") or {}
        rt_cfg = config_data.get("rate") or {}
        sr_cfg = config_data.get("search") or {}

        if args.command == "ingest":
            run_ingest(
                db,
                IngestConfig(
                    zones_file=args.zones_file,
                    filters_file=args.filters_file,
                    skip_osm=args.skip_osm,
                    skip_overture=args.skip_overture,
                    overture_release=args.overture_release,
                    overture_min_confidence=args.overture_min_confidence,
                    dedup_radius_m=args.dedup_radius_m,
                    max_chain_locations=args.max_chain_locations,
                    timeout=args.timeout,
                    proxy=args.proxy,
                ),
            )
        elif args.command == "search":
            ep = resolve_search_endpoint(
                cli_provider=args.search_provider,
                cli_base_url=args.search_base_url,
                cli_api_key=args.search_api_key,
                config_data=config_data,
            )
            run_search_enrichment(
                db,
                SearchConfig(
                    provider=ep.provider or "brave",
                    base_url=ep.base_url,
                    api_key=ep.api_key,
                    max_queries=args.max_queries,
                    cache_ttl_days=args.cache_ttl_days,
                    neighborhood=args.neighborhood,
                    category=args.category,
                    dry_run=args.dry_run,
                    timeout=args.timeout,
                    delay=args.delay if args.delay is not None else float(sr_cfg.get("delay", 0.0)),
                    concurrency=(
                        args.search_concurrency
                        if args.search_concurrency is not None
                        else int(sr_cfg.get("concurrency", 32))
                    ),
                    verify_concurrency=(
                        args.search_verify_concurrency
                        if args.search_verify_concurrency is not None
                        else int(sr_cfg.get("verify_concurrency", 32))
                    ),
                    rate_limit=(
                        args.search_rate_limit
                        if args.search_rate_limit is not None
                        else (float(sr_cfg["rate_limit"]) if sr_cfg.get("rate_limit") is not None else None)
                    ),
                    max_retries=(
                        args.search_max_retries
                        if args.search_max_retries is not None
                        else int(sr_cfg.get("max_retries", 3))
                    ),
                    filters_file=args.filters_file,
                ),
            )
        elif args.command == "probe":
            run_probe(
                db,
                ProbeConfig(
                    concurrency=args.concurrency if args.concurrency is not None else int(prb_cfg.get("concurrency", 8)),
                    delay=args.delay if args.delay is not None else float(prb_cfg.get("delay", 0.1)),
                    jitter=args.jitter if args.jitter is not None else float(prb_cfg.get("jitter", 0.1)),
                    timeout=args.probe_timeout,
                    max_retries=args.max_retries,
                    max_internal_pages=(
                        args.max_internal_pages
                        if args.max_internal_pages is not None
                        else int(prb_cfg.get("max_internal_pages", 3))
                    ),
                    max_text_chars=args.max_text_chars,
                    neighborhood=args.neighborhood,
                    category=args.category,
                    limit=args.limit,
                    force=args.force_probe,
                    retry_dead=args.retry_dead,
                    proxy=args.proxy,
                    filters_file=args.filters_file,
                ),
            )
        elif args.command == "export":
            prompt_path = args.prompt_path or gen_cfg.get("prompt") or DEFAULT_PROMPT_PATH
            run_export(
                db,
                ExportConfig(
                    output=args.output,
                    format=args.format,
                    prompt_path=prompt_path,
                    model=args.batch_model,
                    include_inactive=args.include_inactive,
                    with_ratings=args.with_ratings,
                    neighborhood=args.neighborhood,
                    category=args.category,
                    cms=args.cms,
                    custom_only=args.custom_only,
                    builder_only=args.builder_only,
                    limit=args.limit,
                ),
            )
        elif args.command == "rate":
            ep = resolve_ai_endpoint(
                "rate",
                cli_provider=args.rate_provider,
                cli_api_base=args.rate_api_base,
                cli_api_key=args.rate_api_key,
                cli_model=args.rate_model,
                config_data=config_data,
            )
            prompt_path = args.prompt_path or gen_cfg.get("prompt") or DEFAULT_PROMPT_PATH
            run_rate(
                db,
                RateConfig(
                    api_base=ep.api_base,
                    api_key=ep.api_key,
                    model=ep.model,
                    extra_headers=ep.extra_headers,
                    prompt_path=prompt_path,
                    concurrency=args.concurrency if args.concurrency is not None else int(rt_cfg.get("concurrency", 8)),
                    batch_size=args.batch_size if args.batch_size is not None else int(rt_cfg.get("batch_size", 6)),
                    batch_max_chars=(
                        args.batch_max_chars
                        if args.batch_max_chars is not None
                        else int(rt_cfg.get("batch_max_chars", 18000))
                    ),
                    neighborhood=args.neighborhood,
                    category=args.category,
                    cms=args.cms,
                    limit=args.limit,
                    force=args.force,
                    dry_run=args.dry_run,
                ),
            )
        elif args.command == "stats":
            st = db.get_stats(top_n=args.top, sort_by=args.sort)
            _print_stats(st, as_json=args.json)
        elif args.command == "run":
            run_ingest(
                db,
                IngestConfig(
                    zones_file=args.zones_file,
                    filters_file=args.filters_file,
                    skip_osm=args.skip_osm,
                    skip_overture=args.skip_overture,
                    overture_release=args.overture_release,
                    overture_min_confidence=args.overture_min_confidence,
                    dedup_radius_m=args.dedup_radius_m,
                    max_chain_locations=args.max_chain_locations,
                    timeout=args.timeout,
                    proxy=args.proxy,
                ),
            )
            if args.with_search:
                sep = resolve_search_endpoint(
                    cli_provider=args.search_provider,
                    cli_base_url=args.search_base_url,
                    cli_api_key=args.search_api_key,
                    config_data=config_data,
                )
                run_search_enrichment(
                    db,
                    SearchConfig(
                        provider=sep.provider or "brave",
                        base_url=sep.base_url,
                        api_key=sep.api_key,
                        max_queries=args.max_queries,
                        neighborhood=args.neighborhood,
                        category=args.category,
                        delay=float(sr_cfg.get("delay", 0.0)),
                        concurrency=(
                            args.search_concurrency
                            if args.search_concurrency is not None
                            else int(sr_cfg.get("concurrency", 32))
                        ),
                        verify_concurrency=int(sr_cfg.get("verify_concurrency", 32)),
                        rate_limit=(
                            args.search_rate_limit
                            if args.search_rate_limit is not None
                            else (float(sr_cfg["rate_limit"]) if sr_cfg.get("rate_limit") is not None else None)
                        ),
                        max_retries=int(sr_cfg.get("max_retries", 3)),
                        filters_file=args.filters_file,
                    ),
                )
            run_probe(
                db,
                ProbeConfig(
                    concurrency=args.concurrency if args.concurrency is not None else int(prb_cfg.get("concurrency", 8)),
                    delay=args.delay if args.delay is not None else float(prb_cfg.get("delay", 0.1)),
                    jitter=args.jitter if args.jitter is not None else float(prb_cfg.get("jitter", 0.1)),
                    timeout=args.probe_timeout,
                    max_retries=args.max_retries,
                    max_internal_pages=(
                        args.max_internal_pages
                        if args.max_internal_pages is not None
                        else int(prb_cfg.get("max_internal_pages", 3))
                    ),
                    max_text_chars=args.max_text_chars,
                    neighborhood=args.neighborhood,
                    category=args.category,
                    limit=args.limit,
                    force=args.force_probe,
                    retry_dead=args.retry_dead,
                    proxy=args.proxy,
                    filters_file=args.filters_file,
                ),
            )
            prompt_path = args.prompt_path or gen_cfg.get("prompt") or DEFAULT_PROMPT_PATH
            run_export(
                db,
                ExportConfig(
                    output=args.output,
                    format=args.format,
                    prompt_path=prompt_path,
                    model=args.batch_model,
                    include_inactive=args.include_inactive,
                    with_ratings=args.with_ratings,
                    neighborhood=args.neighborhood,
                    category=args.category,
                    cms=args.cms,
                    custom_only=args.custom_only,
                    builder_only=args.builder_only,
                    limit=args.limit,
                ),
            )
            if args.with_rate:
                ep = resolve_ai_endpoint(
                    "rate",
                    cli_provider=args.rate_provider,
                    cli_api_base=args.rate_api_base,
                    cli_api_key=args.rate_api_key,
                    cli_model=args.rate_model,
                    config_data=config_data,
                )
                run_rate(
                    db,
                    RateConfig(
                        api_base=ep.api_base,
                        api_key=ep.api_key,
                        model=ep.model,
                        extra_headers=ep.extra_headers,
                        prompt_path=prompt_path,
                        concurrency=(
                            args.rate_concurrency
                            if args.rate_concurrency is not None
                            else int(rt_cfg.get("concurrency", 8))
                        ),
                        batch_size=(
                            args.rate_batch_size
                            if args.rate_batch_size is not None
                            else int(rt_cfg.get("batch_size", 6))
                        ),
                        batch_max_chars=(
                            args.rate_batch_max_chars
                            if args.rate_batch_max_chars is not None
                            else int(rt_cfg.get("batch_max_chars", 18000))
                        ),
                        neighborhood=args.neighborhood,
                        category=args.category,
                        cms=args.cms,
                        limit=args.limit,
                    ),
                )
    finally:
        db.close()

    logger.debug("Command '%s' finished in %s", args.command, format_duration(time.monotonic() - t_start))
    return 0
