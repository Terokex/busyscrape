# busyscrape

Incremental **Riga local service-business** discovery, standalone-website verification, technical/UX auditing, and LLM redesign-lead preparation & rating pipeline.

Modeled on the same resumable, SQLite WAL-backed architecture as `carscrape`, `busyscrape` discovers independent B2C storefronts across Riga's central neighborhoods (**Vecpilsēta**, **Centrs**, **Avoti**, **Brasa**, and **Āgenskalns**), resolves their standalone websites, probes technical and UX signals without scraping contact PII, and outputs dashboard-ready SQLite tables plus LLM-ready JSONL/CSV datasets.

---

## Architecture Overview

```text
[config/riga_zones.geojson + config/filters.json]
                        │
        ┌───────────────┴───────────────┐
        ▼                               ▼
  [1a. OSM Overpass]          [1b. Overture Maps S3]
  (nodes/ways/rels)           (DuckDB GeoParquet v2.0)
        └───────────────┬───────────────┘
                        ▼
        [2. Exclusion-First B2C & Light Chain Filter]
                        ▼
        [3. Latvian-Aware Entity Resolution (75m)]
                        ▼
        [4. Optional Search Enrichment (search_cache)]
                        ▼
        [5. Polite Site Probe (Homepage + 2-3 Internal)]
        (CMS, HTTPS, UX, SEO, clean text — NO HTML PII)
                        ▼
        data/busyscrape.db (SQLite WAL)
          ├──▶ [6a. Export: canonical JSONL / CSV / Batch]
          ├──▶ [6b. Batched LLM Rating (prompts/rate_site.md)]
          └──▶ [6c. Read-only attachment by future Node/Vite Dashboard]
```

---

## How It Works (Pipeline Stages)

1. **Geographic Scoping (`config/riga_zones.geojson`)**
   - Uses pure-Python ray-casting point-in-polygon checks over 5 central Riga neighborhoods (*apkaimes*): **Vecpilsēta**, **Centrs** (including Klusais centrs), **Avoti**, **Brasa** (Miera iela corridor), and **Āgenskalns**.
   - Computes the outer bounding box for fast remote queries, then tags every POI with its exact neighborhood and drops anything outside the polygons.

2. **Dual-Source POI Ingestion (`ingest`)**
   - **OpenStreetMap (Overpass API)**: Queries `node`, `way`, and `relation` objects (`out center tags;`) carrying `amenity`, `shop`, `craft`, `leisure`, `tourism`, or `healthcare` tags while excluding `office=*`, `disused:*`, and `abandoned:*`. Includes automatic retry/backoff and fallback mirror (`overpass.kumi.systems`).
   - **Overture Maps (`places` Schema v2.0 via DuckDB)**: Optional `[overture]` extra queries Overture's public AWS S3 GeoParquet directly via DuckDB (`httpfs` + `spatial`), dynamically resolving the latest release from `https://stac.overturemaps.org/catalog.json` and filtering out `permanently_closed` and low-confidence records. If `duckdb` is not installed, `busyscrape` logs a clear notice and continues cleanly with OSM.

3. **Exclusion-First B2C & Light Chain Filtering (`config/filters.json`)**
   - **Target scope**: Cafes, restaurants, bakeries, bars, tattoo/piercing studios, hairdressers, barbershops, beauty/massage/yoga salons, art shops, galleries, indie bookstores, florists, tailors/cobblers/repair studios, specialty retail, studios/classes, local health clinics, and boutique lodging.
   - **Excluded**: B2B offices, corporate HQs, wholesalers, clerical walk-in services (dry cleaners, travel/translation/notary offices), supermarkets, malls, fuel stations, banks, ATMs, gambling, and big-box retail.
   - **Light chain filter**: Blocks multinational & major national Latvian chains (`Rimi`, `Maxima`, `Lidl`, `Narvesen`, `Circle K`, `Drogas`, `Apotheka`, `LMT`, `Radisson`, etc.) by domain, brand name, and Wikidata QID, while **preserving local 2–5 location Riga mini-chains**. Domains exceeding `max_chain_locations` (default `8`) are flagged `excluded_chain`.

4. **Latvian-Aware Cross-Source Entity Resolution (`ingest`)**
   - Folds Latvian diacritics (`āčēģīķļņšūž` → ASCII) and strips legal/generic tokens (`SIA`, `IK`, `kafejnīca`, `salons`, etc.).
   - Merges Overture POIs into OSM POIs within `75m` when they share a standalone domain, phone + moderate name similarity, or high fuzzy name similarity (`>= 85`, or `>= 80` with matching house number).
   - **Never** merges solely by coordinates or street address, protecting independent tenants inside shared-address markets/arcades like *Āgenskalna tirgus*, *Berga Bazārs*, and *Galerija Centrs*.

5. **Optional Missing-Website Search Enrichment (`search`)**
   - Prioritizes active B2C places lacking a standalone website (OSM+Overture overlap > phone+address > Overture confidence).
   - Supports **Brave Search**, **Serper.dev**, **Tavily**, and self-hosted **SearXNG**, with a `--max-queries` cap and 90-day SQLite `search_cache`.
   - Strips social media (`facebook.com`, `instagram.com`, `tiktok.com`), delivery/booking platforms (`wolt.com`, `bolt.eu`, `booksy.com`, `treatwell.lv`, `booking.com`), link-in-bio pages (`linktr.ee`), and directories (`1188.lv`, `zl.lv`, `firmas.lv`).
   - Fetches top surviving candidate homepages and scores corroboration (`high` / `medium` / `low`) before accepting.

6. **Polite Website Probing & Technical/UX Extraction (`probe`)**
   - **Standalone + Builder Subdomains**: Keeps custom domains (`is_custom_domain = 1`) and per-tenant website-builder subdomains (`*.mozello.lv`, `*.tilda.ws`, `user.wixsite.com/site`, `*.wordpress.com`, etc. with `is_custom_domain = 0`).
   - Rejects dead sites, parked/registrar pages (`nano.lv`, `hostnet.lv`, `sedo`, default Nginx/Apache pages), and custom domains that redirect to Instagram/Facebook/Wolt.
   - Crawls **homepage + up to 3 key internal pages** (`/par-mums`, `/about`, `/pakalpojumi`, `/services`, `/edienkarte`, `/menu`, `/kontakti`, `/contact`).
   - Extracts **technical & UX signals + clean visible text ONLY** (no email addresses, phone numbers, or social media handles are scraped or stored from HTML):
     - `cms_platform` (WordPress, Mozello, Wix, Tilda, Squarespace, Webflow, Shopify, Next.js, Custom/Static, etc.)
     - `uses_https`, `http_status`, `load_time_ms`, `html_bytes`
     - `has_viewport_meta`, `has_favicon`, `has_meta_description`, `has_og_tags`, `has_structured_data` (`ld+json`), `h1_count`, `img_count`, `img_missing_alt_count`
     - `detected_languages` (`lv`, `en`, `ru`), `has_lang_switcher`, `copyright_year`, `has_contact_form`, `booking_or_shop_widget`
     - Deduplicated `site_text_clean` across crawled pages.

7. **Deterministic Enrichment, Export (`export`) & Batched LLM Rating (`rate`)**
   - Computes deterministic `detected_gap_flags` (`no_https`, `missing_viewport_meta`, `builder_subdomain`, `missing_meta_description`, `outdated_copyright_YYYY`, `no_form_or_booking_widget`, etc.), a clean `llm_input_text`, and a restart-stable SHA-256 `payload_hash`.
   - Feeds LV/EN/RU site excerpts directly to the rating LLM (no separate translation stage needed) using [`prompts/rate_site.md`](prompts/rate_site.md).
   - Evaluates both **Lead Opportunity Score** (`overall_score` 1–100 + `lead_tier`: `hot_lead` | `good_lead` | `moderate` | `low_priority` | `skip`) and **Site Quality Score** (`site_quality_score` 1–100 + 4 sub-scores) so dashboards can sort either way.

---

## Installation

### Zero-Install Execution (System Python 3.11–3.14)
If `requests`, `beautifulsoup4`, `lxml`, and `pydantic` are already installed in Python 3.11+:
```bash
./busyscrape --help
# or
PYTHONPATH=src python3 -m busyscrape --help
```

### Standard Virtual Environment Install
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e .

# Optional: enable Overture Maps S3 GeoParquet ingestion via DuckDB
pip install -e ".[overture]"

# Optional: dev/test tools
pip install -e ".[dev]"
```

---

## Quickstart

### 0. Configure AI & Search Providers (`setup`)
```bash
# Interactive setup wizard
./busyscrape setup

# Or non-interactive setup (e.g., OpenRouter + Brave Search):
./busyscrape setup --provider openrouter --api-key-env OPENROUTER_API_KEY \
  --search-provider brave --search-api-key-env BRAVE_API_KEY

# Or local Ollama (zero API cost):
./busyscrape setup --provider ollama --rate-model qwen2.5:14b

# Inspect effective config (secrets masked) or test AI endpoint:
./busyscrape setup --list-providers
./busyscrape setup --show
./busyscrape setup --test
```

### 1. Run Pipeline Stages
```bash
# 1. Ingest Riga center POIs (OSM + Overture if duckdb installed)
./busyscrape ingest

# Or OSM-only (zero extra dependencies):
./busyscrape ingest --skip-overture

# 2. Optional: dry-run or run search enrichment for POIs missing a website
./busyscrape search --dry-run
./busyscrape search --provider brave --max-queries 100

# 3. Probe candidate websites politely (homepage + up to 3 internal pages)
./busyscrape probe --limit 50 -c 8

# 4. Export enriched dataset for downstream LLM or spreadsheet analysis
./busyscrape export -o data/riga_sites.jsonl --format canonical
./busyscrape export -o data/riga_sites.csv --format csv

# 5. Optional: evaluate sites with an LLM and view top leads
./busyscrape rate --limit 25
./busyscrape stats --top 15

# Or chain everything in one command:
./busyscrape run --limit 50 --with-rate -o data/riga_sites.jsonl
```

---

## Environment Variables & `busyscrape.toml`

Config files are auto-discovered in order: `--config PATH` → `BUSYSCRAPE_CONFIG` → `./busyscrape.toml` → `~/.config/busyscrape/config.toml`.

| Variable | Fallback | Description |
|---|---|---|
| `BUSYSCRAPE_CONFIG` | `./busyscrape.toml` → `~/.config/busyscrape/config.toml` | Path to TOML config file |
| `BUSYSCRAPE_RATE_PROVIDER` | `[rate].provider` → `[ai].provider` | AI provider preset for `rate` |
| `BUSYSCRAPE_RATE_API_BASE` | `OPENAI_BASE_URL` → `https://api.openai.com/v1` | OpenAI-compatible base URL for `rate` |
| `BUSYSCRAPE_RATE_API_KEY` | `OPENAI_API_KEY` / provider env | API key for `rate` |
| `BUSYSCRAPE_RATE_MODEL` | `gpt-4o-mini` | Model name for `rate` |
| `BUSYSCRAPE_SEARCH_PROVIDER` | `[search].provider` | Search enrichment preset (`brave`, `serper`, `tavily`, `searxng`) |
| `BUSYSCRAPE_SEARCH_BASE_URL` | preset URL | Search endpoint base URL |
| `BUSYSCRAPE_SEARCH_API_KEY` | provider env (`BRAVE_API_KEY`, etc.) | Search API key |
| `OPENROUTER_API_KEY` / `GEMINI_API_KEY` / `GROQ_API_KEY` / `DEEPSEEK_API_KEY` | — | Auto-read when corresponding AI preset is active |
| `BRAVE_API_KEY` / `SERPER_API_KEY` / `TAVILY_API_KEY` | — | Auto-read when corresponding search preset is active |
| `NO_COLOR` | unset | Disable ANSI terminal colors |

---

## Complete CLI Reference

### Global Options (`busyscrape [GLOBAL] <command> ...`)

| Flag | Default | Description |
|---|---|---|
| `--config PATH` | auto-discovered | Path to `busyscrape.toml` |
| `--db PATH` | `data/busyscrape.db` | SQLite database path |
| `--log-level {DEBUG,INFO,WARNING,ERROR}` | `INFO` | Console logging verbosity |
| `-v`, `--verbose` | `false` | Shortcut for `--log-level DEBUG` |
| `-q`, `--quiet` | `false` | Shortcut for `--log-level WARNING` |
| `--log-file PATH` | `None` | Write full plain-text `DEBUG` logs to file |
| `--no-color` | `false` | Disable ANSI terminal colors |
| `--version` | — | Print version and exit |

### `busyscrape setup`
| Flag | Default | Description |
|---|---|---|
| `--global` | `false` | Save to `~/.config/busyscrape/config.toml` |
| `--show` | `false` | Print resolved config (secrets masked) and exit |
| `--test` | `false` | Ping configured `rate` AI endpoint and exit |
| `--list-providers` | `false` | List built-in AI & search presets and exit |
| `--provider NAME` | `None` | AI provider preset (`openrouter`, `openai`, `gemini`, `ollama`, `lmstudio`, `groq`, `deepseek`, `custom`) |
| `--api-base URL` / `--api-key KEY` / `--api-key-env VAR` | `None` | AI endpoint overrides |
| `--rate-model` / `--rate-batch-size` / `--rate-concurrency` | `None` | Rating defaults |
| `--search-provider` / `--search-base-url` / `--search-api-key` / `--search-api-key-env` | `None` | Search enrichment defaults |
| `--probe-concurrency` / `--probe-delay` / `--prompt` | `None` | Probe and prompt defaults |

### `busyscrape ingest`
| Flag | Default | Description |
|---|---|---|
| `--zones-file PATH` | `config/riga_zones.geojson` | Riga neighborhood polygons GeoJSON |
| `--filters-file PATH` | `config/filters.json` | B2C taxonomy, chain blocklist, and builder hosts |
| `--skip-osm` | `false` | Skip OpenStreetMap Overpass ingestion |
| `--skip-overture` | `false` | Skip Overture Maps DuckDB ingestion |
| `--overture-release STR` | latest STAC | Explicit Overture Maps release string |
| `--overture-min-confidence F` | `0.4` | Minimum Overture confidence score |
| `--dedup-radius-m F` | `75.0` | Max distance in meters for OSM↔Overture entity merge |
| `--max-chain-locations N` | `8` (from JSON) | Exclude domains appearing at more than N Riga locations |
| `--timeout SEC` | `45.0` | Overpass HTTP timeout |
| `--proxy URL` | `None` | HTTP/HTTPS proxy URL |

### `busyscrape search`
| Flag | Default | Description |
|---|---|---|
| `--provider NAME` | `brave` / config | Search adapter (`brave`, `serper`, `tavily`, `searxng`) |
| `--base-url URL` / `--api-key KEY` | config / env | Endpoint overrides |
| `--max-queries N` | `100` | Hard cap on live search API requests per run |
| `--cache-ttl-days N` | `90` | Reuse cached search results newer than N days |
| `--neighborhood NAME` / `--category BUCKET` | `None` | Scope enrichment to specific zone or category |
| `--delay SEC` / `--timeout SEC` | `0.25` / `15.0` | Politeness delay and HTTP timeout |
| `--dry-run` | `false` | Print candidate count without calling search API |

### `busyscrape probe`
| Flag | Default | Description |
|---|---|---|
| `-c`, `--concurrency N` | `8` | Parallel probe workers |
| `--delay SEC` / `--jitter SEC` | `0.1` / `0.1` | Per-worker delay and random jitter |
| `--probe-timeout SEC` / `--max-retries N` | `12.0` / `2` | HTTP timeout and retry count |
| `--max-internal-pages N` | `3` | Max key internal pages crawled per domain |
| `--max-text-chars N` | `6000` | Max cleaned visible text characters stored |
| `--neighborhood` / `--category` / `--limit N` | `None` | Scope and limit domains probed |
| `--force-probe` | `false` | Re-probe already-probed domains |
| `--retry-dead` | `false` | Retry previously `dead` domains |
| `--proxy URL` | `None` | HTTP/HTTPS proxy URL |

### `busyscrape export`
| Flag | Default | Description |
|---|---|---|
| `-o`, `--output PATH` | `data/export.jsonl` | Output file path |
| `--format FMT` | `canonical` | `canonical`, `openai-batch`, `gemini-batch`, `ollama-jsonl`, or `csv` |
| `--prompt PATH` | `prompts/rate_site.md` | System prompt template |
| `--batch-model NAME` | `gpt-4o-mini` | Model name embedded in batch files |
| `--include-inactive` | `false` | Include `dead`/`parked`/`pending` domains |
| `--with-ratings` | `false` | Attach `latest_rating` to `canonical` JSONL or `csv` |
| `--neighborhood` / `--category` / `--cms` | `None` | Filter exported domains |
| `--custom-only` / `--builder-only` | `false` | Filter by custom domain vs builder subdomain |
| `--limit N` | `None` | Max domains exported |

### `busyscrape rate`
| Flag | Default | Description |
|---|---|---|
| `--provider` / `--api-base` / `--api-key` / `--model` | config / env | OpenAI-compatible LLM endpoint |
| `--prompt PATH` | `prompts/rate_site.md` | Rating rubric prompt |
| `--concurrency N` / `--batch-size N` / `--batch-max-chars N` | `8` / `6` / `18000` | Parallelism & cohort batch packing |
| `--neighborhood` / `--category` / `--cms` / `--limit N` | `None` | Filter domains rated |
| `--force` | `false` | Re-rate even if cached for `(domain_key, payload_hash, prompt_hash, model)` |
| `--dry-run` | `false` | Show candidate & cache counts without calling API |

### `busyscrape stats`
| Flag | Default | Description |
|---|---|---|
| `--top N` | `10` | Number of top-rated domains to display |
| `--sort MODE` | `lead_score` | `lead_score` (highest opportunity), `quality_asc` (weakest sites), or `quality_desc` (best sites) |
| `--json` | `false` | Output machine-readable JSON |

---

## Exported Record Structure (`canonical` JSONL)

Each line in `canonical` JSONL contains:
- **Identity & Hosting**: `domain_key`, `canonical_url`, `registrable_domain`, `is_custom_domain`, `builder_platform`, `website_source`, `match_confidence`, `status`
- **Riga Footprint**: `primary_name`, `business_names`, `primary_category`, `categories`, `primary_neighborhood`, `neighborhoods`, `location_count`, `locations` (`[{place_id, name, neighborhood, address, raw_category, bucket_category, lat, lon}]`)
- **Probe Metadata**: `http_status`, `uses_https`, `load_time_ms`, `cms_platform`, `page_title`, `meta_description`, `site_text_clean`
- **Deterministic Signals**: `signals.technical_health`, `signals.ux_mobile`, `signals.seo_metadata`, `signals.conversion`, `signals.local_footprint`, `signals.detected_gap_flags`
- **LLM Payload**: `llm_input_text`, `payload_hash`
- **Optional Rating** (`--with-ratings`): `latest_rating` (`overall_score`, `lead_tier`, `site_quality_score`, `sub_scores`, `business_type`, `niche_tags`, `issues`, `opportunities`, `summary`, `model`, `rated_at`)

---

## Local Web UI Dashboard (`dashboard/`)

`busyscrape` includes a local Node.js + Express + React/Vite web workbench in [`dashboard/`](dashboard/) for browsing, filtering, mapping, and triaging scraped Riga leads.

- **Strictly Read-Only Scraper DB**: Opens `data/busyscrape.db` (or any `*.db` in `data/`) with `{ readOnly: true }`, paired with a per-DB scoped `data/dashboard_state.db` sidecar for outreach triage statuses (`new`, `shortlisted`, `contacted`, `replied`, `won`, `ignored`), stars, notes, custom tags, and saved filter presets.
- **5 Views**: **Leads** (filterable/sortable table, keyboard shortcuts `j`/`k`/`Enter`/`s`/`/`/`Esc`, bulk actions, CSV/JSON export, slide-over detail drawer), **Overview** (interactive KPIs & drill-down charts), **Riga Map** (Leaflet + `config/riga_zones.geojson` polygons + clustered pins), **Places** (audit exclusions & unmatched POIs), and **Runs & Costs** (`crawl_runs`, `rate_runs`, `rating_errors`).

### Running the Dashboard
```bash
# 1. Install Node dependencies (one-time)
npm --prefix dashboard install

# 2. Optional: seed a realistic Riga demo database (data/demo.db)
npm --prefix dashboard run seed-demo

# 3. Launch via CLI shortcut (builds automatically on first run)
./busyscrape dashboard --open
# Or dev mode with hot reload:
./busyscrape dashboard --dev
# Or directly with npm:
npm --prefix dashboard run dev
```

### Always-On Central Server Deployment (PM2)

To keep the dashboard continuously accessible from a central server (with automatic restarts, `ready` IPC signaling, and graceful `SIGTERM` shutdown), use the included [`ecosystem.config.cjs`](ecosystem.config.cjs):

```bash
# 1. One-time server setup
npm install -g pm2
npm --prefix dashboard install
npm --prefix dashboard run build

# 2. Start on 0.0.0.0:3001 via PM2 (or use npm / busyscrape CLI shortcuts)
pm2 start ecosystem.config.cjs
# Alternatives:
#   npm --prefix dashboard run pm2:start
#   ./busyscrape dashboard --pm2
#   ./busyscrape dashboard --pm2 restart --port 3001 --host 0.0.0.0

# 3. Persist across server reboots
pm2 save
pm2 startup
```

Common lifecycle commands:
```bash
./busyscrape dashboard --pm2 status   # or: npm --prefix dashboard run pm2:status
./busyscrape dashboard --pm2 logs     # or: npm --prefix dashboard run pm2:logs
./busyscrape dashboard --pm2 restart  # rebuilds bundle & reloads via startOrRestart
./busyscrape dashboard --pm2 stop     # or: npm --prefix dashboard run pm2:stop
./busyscrape dashboard --pm2 delete   # or: npm --prefix dashboard run pm2:delete
```

If you run the dashboard strictly behind a local reverse proxy (Nginx, Caddy, Traefik) on the same host, bind to `127.0.0.1` instead of `0.0.0.0` and enable Express `trust proxy`:
```bash
TRUST_PROXY=loopback pm2 start ecosystem.config.cjs --env local --update-env
```

| Variable | Default (`ecosystem.config.cjs`) | Description |
|---|---|---|
| `HOST` | `0.0.0.0` (`127.0.0.1` with `--env local`) | Bind address for the HTTP server |
| `PORT` | `3001` | Listening port |
| `BUSYSCRAPE_DB` | `data/busyscrape.db` | Default scraper SQLite database path |
| `BUSYSCRAPE_STATE_DB` | `data/dashboard_state.db` | Sidecar triage/presets SQLite database path |
| `BUSYSCRAPE_DATA_DIR` | `data` | Directory scanned for selectable `*.db` files |
| `TRUST_PROXY` | unset (`false`) | Express `trust proxy` setting (`true`, `loopback`, hop count, etc.) |
| `PM2_APP_NAME` | `busyscrape-dashboard` | PM2 process name |

- **Health Check**: `GET /api/health` returns HTTP `200` with `{ "status": "ok", "uptime_seconds": ..., "ui_built": true, "state_db_ok": true, ... }` (or `503` if the state DB is unavailable).
- **Concurrent Scraping Safety**: Because `busyscrape.db` uses SQLite WAL mode and the dashboard opens it strictly read-only (`{ readOnly: true }`), you can run `./busyscrape ingest|probe|rate` on the central server while the PM2 dashboard stays online. Keep PM2 `instances: 1` (`exec_mode: 'fork'`) so `dashboard_state.db` has a single writer.

### Core SQLite Tables

- `places`: Canonical Riga POIs (`place_id`, `osm_id`, `overture_id`, `name`, `neighborhood`, `address`, `bucket_category`, `raw_website`, `is_excluded`, `status`).
  - `domains`: One row per unique website (`domain_key`, `canonical_url`, `is_custom_domain`, `cms_platform`, `uses_https`, `has_viewport_meta`, `has_meta_description`, `has_og_tags`, `has_structured_data`, `detected_languages_json`, `booking_or_shop_widget`, `location_count`, `primary_neighborhood`, `primary_category`, `status`, `payload_hash`).
  - `domain_places`: Join table `(domain_key, place_id)` linking multi-location Riga mini-chains to all their storefronts.
  - `ratings`: Cached LLM evaluations keyed by `(domain_key, payload_hash, prompt_hash, model)` with both `overall_score` (lead opportunity) and `site_quality_score` indexed.
  - `search_cache`, `crawl_runs`, `rate_runs`, `rating_errors`.

Example dashboard query (top hot leads in Centrs/Vecpilsēta):
```sql
SELECT d.domain_key, d.canonical_url, d.primary_name, d.primary_category,
       d.primary_neighborhood, d.cms_platform, d.is_custom_domain,
       r.overall_score, r.lead_tier, r.site_quality_score, r.summary
FROM domains d
JOIN ratings r ON r.domain_key = d.domain_key
WHERE d.status = 'active'
  AND d.primary_neighborhood IN ('Vecpilsēta', 'Centrs')
ORDER BY r.overall_score DESC, r.site_quality_score ASC;
```

---

## Riga-Specific Edge Cases Handled

- **Latvian Diacritics**: `fold_latvian()` maps `āčēģīķļņšūž` to ASCII so OSM/Overture names (`Kafejnīca Mīkla` vs `Mikla`) and street names match reliably.
- **Builder Subdomains**: `*.mozello.lv`, `*.tilda.ws`, `*.wordpress.com`, `user.wixsite.com/site`, and `sites.google.com/view/site` are isolated per tenant instead of colliding on the platform root, while bare platform roots (`https://mozello.lv`) are rejected.
- **Shared-Address Markets & Arcades**: *Āgenskalna tirgus*, *Berga Bazārs*, and *Galerija Centrs* host dozens of independent businesses at the same street address/coordinates; entity resolution never merges purely by distance or address.
- **Instagram Redirects & Parked Domains**: Custom domains that 301/302 redirect to `instagram.com`/`facebook.com`/`wolt.com` are marked `redirected_social`, and registrar/default server pages (`nano.lv`, `hostnet.lv`, Nginx defaults) are marked `parked`.

---

## Testing & Development

Run the offline unit test suite (requires zero network access):
```bash
PYTHONPATH=src python3 -m unittest discover -s tests -v
# or with pytest:
pytest -v
```
