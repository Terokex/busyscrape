import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(REPO_ROOT, 'data');
const DEMO_DB_PATH = path.join(DATA_DIR, 'demo.db');
const ZONES_PATH = path.join(REPO_ROOT, 'config', 'riga_zones.geojson');

const SCHEMA_SQL = `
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
`;

function pointInPolygon(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

const zones = JSON.parse(fs.readFileSync(ZONES_PATH, 'utf8'));
const zonePolygons = {};
for (const feat of zones.features) {
  zonePolygons[feat.properties.name] = feat.geometry.coordinates[0];
}

// Deterministic coordinates strictly inside each Riga polygon
const HOOD_COORDS = {
  'Vecpilsēta': [
    [56.9488, 24.1065], [56.9502, 24.1095], [56.9472, 24.1112], [56.9515, 24.1048], [56.9481, 24.1032], [56.9522, 24.1078]
  ],
  'Centrs': [
    [56.9585, 24.1180], [56.9602, 24.1225], [56.9565, 24.1255], [56.9625, 24.1120], [56.9550, 24.1195], [56.9640, 24.1280], [56.9592, 24.1095]
  ],
  'Avoti': [
    [56.9520, 24.1390], [56.9545, 24.1460], [56.9505, 24.1495], [56.9560, 24.1425], [56.9490, 24.1365], [56.9532, 24.1510]
  ],
  'Brasa': [
    [56.9705, 24.1310], [56.9735, 24.1375], [56.9690, 24.1415], [56.9755, 24.1450], [56.9718, 24.1265], [56.9772, 24.1340]
  ],
  'Āgenskalns': [
    [56.9375, 24.0720], [56.9410, 24.0785], [56.9350, 24.0815], [56.9435, 24.0695], [56.9330, 24.0670], [56.9390, 24.0845]
  ],
};

for (const [hood, pts] of Object.entries(HOOD_COORDS)) {
  const poly = zonePolygons[hood];
  if (!poly) throw new Error(`Missing polygon for ${hood}`);
  for (const [lat, lon] of pts) {
    if (!pointInPolygon(lon, lat, poly)) {
      throw new Error(`Coordinate [${lat}, ${lon}] is not inside ${hood}`);
    }
  }
}

const hoodCursor = { 'Vecpilsēta': 0, 'Centrs': 0, 'Avoti': 0, 'Brasa': 0, 'Āgenskalns': 0 };
function nextCoord(hood) {
  const list = HOOD_COORDS[hood];
  const idx = hoodCursor[hood] % list.length;
  hoodCursor[hood]++;
  // slight deterministic jitter (~15m)
  const jLat = ((idx % 3) - 1) * 0.00018;
  const jLon = (((idx + 1) % 3) - 1) * 0.00025;
  return [Number((list[idx][0] + jLat).toFixed(6)), Number((list[idx][1] + jLon).toFixed(6))];
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

const PROMPT_HASH = sha256('demo-rate-prompt-v1');
const NOW = '2026-12-25T20:15:00+00:00';
const EARLIER = '2026-12-20T14:00:00+00:00';

// 22 active domains + 2 pending + 2 dead + 2 parked + 2 social_redir + 1 excluded_chain = 31 domains
const DEMO_DOMAINS = [
  // --- HOT LEADS (active, rated) ---
  {
    domain_key: 'vecsauleskafe.lv',
    canonical_url: 'http://vecsauleskafe.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 0,
    load_time_ms: 3420,
    html_bytes: 148200,
    cms_platform: 'WordPress',
    has_viewport_meta: 0,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 0,
    img_count: 14,
    img_missing_alt_count: 12,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2019,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Vecsaules Kafejnīca — Rīga',
    meta_description: null,
    pages_crawled_count: 3,
    crawled_urls: ['http://vecsauleskafe.lv/', 'http://vecsauleskafe.lv/edienkarte', 'http://vecsauleskafe.lv/kontakti'],
    site_text_clean: 'Laipni lūdzam Vecsaules kafejnīcā Vecrīgā! Piedāvājam brokastis, pusdienas un svaigi ceptas smalkmaizītes katru dienu no 8:00 līdz 20:00. Adrese: Audēju iela 12. Tālrunis galdiņu rezervācijai.',
    places: [{ name: 'Vecsaules Kafejnīca', hood: 'Vecpilsēta', cat: 'food_drink', raw_cat: 'cafe', addr: 'Audēju iela 12', osm: 'node/1001', overture: 'ov-1001' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 94, lead_tier: 'hot_lead', site_quality_score: 26,
        sub: { design_modernity: 22, ux_mobile: 18, technical_seo: 30, conversion_readiness: 34 },
        business_type: 'Old Town Bakery & Cafe',
        niche_tags: ['cafe', 'bakery', 'breakfast'],
        issues: ['No HTTPS encryption', 'Missing mobile viewport meta tag', 'Outdated 2019 copyright', 'No English menu or language switcher in tourist-heavy Old Town'],
        opportunities: ['Mobile-first bilingual LV/EN redesign', 'Add online table reservation & breakfast menu showcase', 'Enable SSL and local Restaurant schema'],
        summary: 'Active Vecpilsēta cafe running an outdated non-HTTPS, non-mobile WordPress site with strong tourist foot traffic potential.'
      },
      {
        model: 'google/gemini-2.5-flash',
        overall_score: 91, lead_tier: 'hot_lead', site_quality_score: 29,
        sub: { design_modernity: 25, ux_mobile: 22, technical_seo: 32, conversion_readiness: 36 },
        business_type: 'Bakery & Cafe',
        niche_tags: ['cafe', 'pastry', 'vecpilseta'],
        issues: ['HTTP-only site triggers browser warnings', 'Unresponsive layout on mobile screens', '12 of 14 images missing alt attributes'],
        opportunities: ['Modern responsive cafe template with SSL', 'Add English/Latvian menu and Google Maps embed'],
        summary: 'High-potential Old Town bakery with severe mobile and HTTPS gaps.'
      }
    ]
  },
  {
    domain_key: 'salonriga.wixsite.com/beauty',
    canonical_url: 'https://salonriga.wixsite.com/beauty',
    is_custom_domain: 0,
    builder_platform: 'Wix',
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 4150,
    html_bytes: 312000,
    cms_platform: 'Wix',
    has_viewport_meta: 1,
    has_favicon: 0,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 9,
    img_missing_alt_count: 7,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2021,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Home | salonriga',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['https://salonriga.wixsite.com/beauty', 'https://salonriga.wixsite.com/beauty/pakalpojumi'],
    site_text_clean: 'Skaistumkopšanas salons Centrā. Manikīrs, pedikīrs, matu griezumi un krāsošana. Pieraksts pa tālruni darba dienās 9:00-19:00.',
    places: [{ name: 'Salons Rīga Beauty', hood: 'Centrs', cat: 'personal_care_body_art', raw_cat: 'beauty', addr: 'Barona iela 44', osm: 'node/1002' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 91, lead_tier: 'hot_lead', site_quality_score: 34,
        sub: { design_modernity: 35, ux_mobile: 42, technical_seo: 28, conversion_readiness: 30 },
        business_type: 'Hair & Nail Beauty Salon',
        niche_tags: ['beauty', 'manicure', 'hairdresser'],
        issues: ['Hosted on free wixsite.com subdomain', 'Slow 4.1s load time', 'No online booking widget or contact form', 'Default "Home | salonriga" page title'],
        opportunities: ['Migrate to custom .lv domain with fast booking flow', 'Add service price list and LV/EN/RU switcher'],
        summary: 'Centrs beauty salon stuck on a slow free Wix subdomain without online booking or SEO metadata.'
      }
    ]
  },
  {
    domain_key: 'ziedudarzs.mozello.lv',
    canonical_url: 'https://ziedudarzs.mozello.lv/',
    is_custom_domain: 0,
    builder_platform: 'Mozello',
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1120,
    html_bytes: 58400,
    cms_platform: 'Mozello',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 6,
    img_missing_alt_count: 5,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2020,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Ziedu Dārzs - Puķes Āgenskalnā',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['https://ziedudarzs.mozello.lv/', 'https://ziedudarzs.mozello.lv/kontakti/'],
    site_text_clean: 'Svaigi grieztie ziedi, kāzu pušķi un telpaugi Āgenskalnā pie tirgus. Piegāde Rīgā pēc vienošanās.',
    places: [{ name: 'Ziedu Dārzs', hood: 'Āgenskalns', cat: 'indie_craft_culture', raw_cat: 'florist', addr: 'Nometņu iela 58', osm: 'node/1003', overture: 'ov-1003' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 88, lead_tier: 'hot_lead', site_quality_score: 41,
        sub: { design_modernity: 40, ux_mobile: 52, technical_seo: 35, conversion_readiness: 36 },
        business_type: 'Local Florist & Plant Shop',
        niche_tags: ['florist', 'delivery', 'agenskalns'],
        issues: ['Using free mozello.lv subdomain', 'No online bouquet ordering or inquiry form', 'Missing meta description and OpenGraph tags'],
        opportunities: ['Custom .lv domain with quick-order bouquet catalog', 'Add same-day Riga delivery inquiry form'],
        summary: 'Popular Āgenskalns florist on a basic Mozello subdomain missing e-commerce or order form.'
      }
    ]
  },
  {
    domain_key: 'kurpnieks-avoti.lv',
    canonical_url: 'http://kurpnieks-avoti.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 0,
    load_time_ms: 890,
    html_bytes: 22100,
    cms_platform: 'Custom/Static',
    has_viewport_meta: 0,
    has_favicon: 0,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 0,
    img_count: 4,
    img_missing_alt_count: 4,
    detected_languages: ['lv', 'ru'],
    has_lang_switcher: 1,
    copyright_year: 2017,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Apavu remonts Avotu ielā',
    meta_description: null,
    pages_crawled_count: 1,
    crawled_urls: ['http://kurpnieks-avoti.lv/'],
    site_text_clean: 'Kvalitatīvs apavu remonts, atslēgu izgatavošana un somu labošana Avotu ielā 28. Strādājam kopš 2008. gada.',
    places: [{ name: 'Avotu Kurpnieks', hood: 'Avoti', cat: 'local_craft_services', raw_cat: 'shoemaker', addr: 'Avotu iela 28', osm: 'node/1004' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 86, lead_tier: 'hot_lead', site_quality_score: 24,
        sub: { design_modernity: 18, ux_mobile: 20, technical_seo: 25, conversion_readiness: 32 },
        business_type: 'Shoe Repair & Locksmith',
        niche_tags: ['cobbler', 'locksmith', 'repair'],
        issues: ['No HTTPS', 'No mobile viewport', '2017 copyright and static HTML table layout'],
        opportunities: ['Clean one-page mobile-friendly site with price list & map pin'],
        summary: 'Established Avoti craft shop with a 2017-era non-HTTPS static site.'
      }
    ]
  },
  // --- GOOD LEADS ---
  {
    domain_key: 'miera-dent.lv',
    canonical_url: 'https://miera-dent.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 2850,
    html_bytes: 195000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 2,
    img_count: 12,
    img_missing_alt_count: 6,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2022,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Miera Dent — Zobārstniecība Brasā',
    meta_description: 'Zobārstniecības klīnika Miera ielā.',
    pages_crawled_count: 3,
    crawled_urls: ['https://miera-dent.lv/', 'https://miera-dent.lv/pakalpojumi', 'https://miera-dent.lv/kontakti'],
    site_text_clean: 'Miera Dent zobārstniecība piedāvā zobu higiēnu, ārstēšanu un protezēšanu Miera ielā 36. Pieraksties vizītei tiešsaistē vai zvanot.',
    places: [{ name: 'Miera Dent Klīnika', hood: 'Brasa', cat: 'local_health_clinics', raw_cat: 'dentist', addr: 'Miera iela 36', osm: 'node/1005', overture: 'ov-1005' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 79, lead_tier: 'good_lead', site_quality_score: 54,
        sub: { design_modernity: 52, ux_mobile: 58, technical_seo: 50, conversion_readiness: 56 },
        business_type: 'Dental Clinic',
        niche_tags: ['dentist', 'clinic', 'brasa'],
        issues: ['Slow 2.85s initial load', 'No online appointment booking widget', 'Single language (LV only)', 'No LocalBusiness/Dentist structured data'],
        opportunities: ['Add online appointment scheduler and EN/RU translations', 'Optimize WordPress assets for faster mobile load'],
        summary: 'Active Brasa dental clinic with a functional WordPress site that lacks booking integration and speed.'
      }
    ]
  },
  {
    domain_key: 'grauzdetajs.lv',
    canonical_url: 'https://grauzdetajs.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1450,
    html_bytes: 118000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 18,
    img_missing_alt_count: 10,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2023,
    has_contact_form: 1,
    booking_or_shop_widget: 'woocommerce',
    page_title: 'Grauzdētājs — Specialty Coffee Riga',
    meta_description: null,
    pages_crawled_count: 3,
    crawled_urls: ['https://grauzdetajs.lv/', 'https://grauzdetajs.lv/par-mums', 'https://grauzdetajs.lv/kontakti'],
    site_text_clean: 'Neatkarīgā kafijas grauzdētava un kafejnīca Rīgā. Trīs vietas: Centrs, Brasa un Āgenskalns. Svaigi grauzdēta kafija katru nedēļu.',
    places: [
      { name: 'Grauzdētājs Centrs', hood: 'Centrs', cat: 'food_drink', raw_cat: 'coffee_shop', addr: 'Dzirnavu iela 62', osm: 'node/1006' },
      { name: 'Grauzdētājs Brasa', hood: 'Brasa', cat: 'food_drink', raw_cat: 'cafe', addr: 'Miera iela 19', osm: 'node/1007', overture: 'ov-1007' },
      { name: 'Grauzdētājs Āgenskalns', hood: 'Āgenskalns', cat: 'food_drink', raw_cat: 'cafe', addr: 'Kalnciema iela 27', overture: 'ov-1008' },
    ],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 74, lead_tier: 'good_lead', site_quality_score: 64,
        sub: { design_modernity: 66, ux_mobile: 68, technical_seo: 54, conversion_readiness: 68 },
        business_type: 'Multi-Location Specialty Coffee Roaster',
        niche_tags: ['coffee', 'roaster', 'mini-chain'],
        issues: ['Missing meta description', 'Over 55% of product images missing alt text', 'No structured data for 3 Riga locations'],
        opportunities: ['Add multi-location LocalBusiness schema and subscription UX polish'],
        summary: 'Growing 3-location Riga coffee roaster with solid WooCommerce base but weak SEO hygiene.'
      }
    ]
  },
  {
    domain_key: 'keramika-studija.tilda.ws',
    canonical_url: 'https://keramika-studija.tilda.ws/',
    is_custom_domain: 0,
    builder_platform: 'Tilda',
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1780,
    html_bytes: 210000,
    cms_platform: 'Tilda',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 15,
    img_missing_alt_count: 4,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Māla Studija — Keramikas darbnīcas',
    meta_description: 'Radošās keramikas nodarbības pieaugušajiem un bērniem.',
    pages_crawled_count: 2,
    crawled_urls: ['https://keramika-studija.tilda.ws/', 'https://keramika-studija.tilda.ws/classes'],
    site_text_clean: 'Māla Studija Avotos aicina uz podniecības un keramikas meistarklasēm. Privāti pasākumi, komandu saliedēšana un regulārās grupas.',
    places: [{ name: 'Māla Studija', hood: 'Avoti', cat: 'studios_classes', raw_cat: 'studio', addr: 'Čaka iela 72', osm: 'node/1009' }],
    ratings: [
      {
        model: 'google/gemini-2.5-flash',
        overall_score: 76, lead_tier: 'good_lead', site_quality_score: 61,
        sub: { design_modernity: 70, ux_mobile: 68, technical_seo: 55, conversion_readiness: 50 },
        business_type: 'Pottery & Ceramics Workshop Studio',
        niche_tags: ['pottery', 'workshops', 'classes'],
        issues: ['Running on tilda.ws subdomain instead of custom .lv domain', 'No calendar/slot booking widget for classes', 'Latvian only'],
        opportunities: ['Custom domain + interactive workshop calendar booking', 'English landing page for expat group events'],
        summary: 'Visually appealing Tilda workshop site held back by builder subdomain and manual form-only booking.'
      }
    ]
  },
  {
    domain_key: 'baltic-barber.lv',
    canonical_url: 'https://baltic-barber.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 2620,
    html_bytes: 164000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 8,
    img_missing_alt_count: 5,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2021,
    has_contact_form: 0,
    booking_or_shop_widget: 'fresha',
    page_title: 'Baltic Barber Shop Riga',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['https://baltic-barber.lv/', 'https://baltic-barber.lv/services'],
    site_text_clean: 'Classic haircuts, beard trims and hot towel shaves in Centrs & Vecpilsēta. Walk-ins welcome or book online via Fresha.',
    places: [
      { name: 'Baltic Barber Centrs', hood: 'Centrs', cat: 'personal_care_body_art', raw_cat: 'barber', addr: 'Blaumaņa iela 15', osm: 'node/1010' },
      { name: 'Baltic Barber Old Town', hood: 'Vecpilsēta', cat: 'personal_care_body_art', raw_cat: 'barber', addr: 'Vaļņu iela 20', osm: 'node/1011' },
    ],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 71, lead_tier: 'good_lead', site_quality_score: 58,
        sub: { design_modernity: 56, ux_mobile: 62, technical_seo: 46, conversion_readiness: 68 },
        business_type: 'Two-Location Barbershop',
        niche_tags: ['barber', 'grooming'],
        issues: ['Slow load time (2.6s)', 'Missing meta description & OG tags', 'Outdated 2021 copyright'],
        opportunities: ['SEO metadata cleanup and modernized brand refresh'],
        summary: '2-location barbershop with Fresha booking already wired, but dated 2021 WordPress theme and weak SEO.'
      }
    ]
  },
  {
    domain_key: 'vilna-atelier.lv',
    canonical_url: 'https://vilna-atelier.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 980,
    html_bytes: 84000,
    cms_platform: 'Squarespace',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 20,
    img_missing_alt_count: 14,
    detected_languages: ['en'],
    has_lang_switcher: 0,
    copyright_year: 2023,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Vilna Knitwear Atelier',
    meta_description: 'Handmade Baltic wool knitwear and custom tailoring.',
    pages_crawled_count: 3,
    crawled_urls: ['https://vilna-atelier.lv/', 'https://vilna-atelier.lv/about', 'https://vilna-atelier.lv/contact'],
    site_text_clean: 'Slow fashion knitwear studio in Brasa. Custom measurements, natural merino and Latvian wool sweaters.',
    places: [{ name: 'Vilna Atelier', hood: 'Brasa', cat: 'specialty_retail', raw_cat: 'boutique', addr: 'Miera iela 52', osm: 'node/1012' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 72, lead_tier: 'good_lead', site_quality_score: 63,
        sub: { design_modernity: 72, ux_mobile: 66, technical_seo: 52, conversion_readiness: 60 },
        business_type: 'Independent Knitwear Boutique',
        niche_tags: ['fashion', 'knitwear', 'atelier'],
        issues: ['English-only site without Latvian translation', '14 of 20 product photos lack alt text', 'No direct e-commerce checkout'],
        opportunities: ['Add Latvian storefront & Shopify/Stripe checkout'],
        summary: 'Aesthetic Squarespace knitwear studio missing Latvian localization and direct online checkout.'
      }
    ]
  },
  // --- MODERATE ---
  {
    domain_key: 'kalnciema-maiznica.lv',
    canonical_url: 'https://kalnciema-maiznica.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1320,
    html_bytes: 92000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 1,
    h1_count: 1,
    img_count: 10,
    img_missing_alt_count: 2,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2025,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Kalnciema Maiznīca — Sourdough Bakery',
    meta_description: 'Artisan sourdough bread and pastries in Āgenskalns.',
    pages_crawled_count: 3,
    crawled_urls: ['https://kalnciema-maiznica.lv/', 'https://kalnciema-maiznica.lv/menu', 'https://kalnciema-maiznica.lv/kontakti'],
    site_text_clean: 'Katru rītu svaiga ierauga maize, kruasāni un sezonas kūkas Āgenskalnā. Pasūtījumi svētkiem.',
    places: [{ name: 'Kalnciema Maiznīca', hood: 'Āgenskalns', cat: 'food_drink', raw_cat: 'bakery', addr: 'Kalnciema iela 35', osm: 'node/1013', overture: 'ov-1013' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 58, lead_tier: 'moderate', site_quality_score: 74,
        sub: { design_modernity: 75, ux_mobile: 78, technical_seo: 76, conversion_readiness: 66 },
        business_type: 'Artisan Sourdough Bakery',
        niche_tags: ['bakery', 'sourdough'],
        issues: ['No pre-order / cake ordering widget'],
        opportunities: ['Add custom cake & catering pre-order form'],
        summary: 'Clean modern bakery website; only minor conversion improvement opportunity around pre-orders.'
      }
    ]
  },
  {
    domain_key: 'veloripa.lv',
    canonical_url: 'https://veloripa.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1640,
    html_bytes: 112000,
    cms_platform: 'Webflow',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 11,
    img_missing_alt_count: 3,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'VeloRipa — Velosipēdu darbnīca',
    meta_description: 'Ātrs velosipēdu remonts un apkope Centrā.',
    pages_crawled_count: 2,
    crawled_urls: ['https://veloripa.lv/', 'https://veloripa.lv/pakalpojumi'],
    site_text_clean: 'Pilna velosipēdu apkope, riepu maiņa un ziemas uzglabāšana Centrā. Cenas sākot no 15 EUR.',
    places: [{ name: 'VeloRipa Darbnīca', hood: 'Centrs', cat: 'local_craft_services', raw_cat: 'bicycle_repair', addr: 'Stabu iela 49', osm: 'node/1014' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 54, lead_tier: 'moderate', site_quality_score: 72,
        sub: { design_modernity: 78, ux_mobile: 76, technical_seo: 64, conversion_readiness: 70 },
        business_type: 'Bicycle Repair Workshop',
        niche_tags: ['bicycle_repair', 'workshop'],
        issues: ['Single language only (LV)', 'No JSON-LD structured data'],
        opportunities: ['Add English version and service-slot booking'],
        summary: 'Well-designed Webflow site that would benefit from English localization and local schema.'
      }
    ]
  },
  {
    domain_key: 'avotu-optika.lv',
    canonical_url: 'https://avotu-optika.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1950,
    html_bytes: 134000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 9,
    img_missing_alt_count: 2,
    detected_languages: ['lv', 'ru'],
    has_lang_switcher: 1,
    copyright_year: 2023,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Avotu Optika — Redzes pārbaude un brilles',
    meta_description: 'Briļļu ietvari un redzes pārbaude Avotu ielā.',
    pages_crawled_count: 3,
    crawled_urls: ['https://avotu-optika.lv/', 'https://avotu-optika.lv/par-mums', 'https://avotu-optika.lv/kontakti'],
    site_text_clean: 'Optometrista konsultācijas, briļļu izgatavošana 1 stundas laikā un kontaktlēcas.',
    places: [{ name: 'Avotu Optika', hood: 'Avoti', cat: 'local_health_clinics', raw_cat: 'optician', addr: 'Avotu iela 41', osm: 'node/1015' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 62, lead_tier: 'moderate', site_quality_score: 67,
        sub: { design_modernity: 64, ux_mobile: 70, technical_seo: 62, conversion_readiness: 72 },
        business_type: 'Independent Optician',
        niche_tags: ['optician', 'eyewear'],
        issues: ['Missing OpenGraph tags and LocalBusiness schema', 'No online eye-exam booking'],
        opportunities: ['Add optometrist booking calendar and frame catalog'],
        summary: 'Solid neighborhood optician with bilingual LV/RU site and moderate modernization upside.'
      }
    ]
  },
  {
    domain_key: 'stikla-galerija.wordpress.com',
    canonical_url: 'https://stikla-galerija.wordpress.com/',
    is_custom_domain: 0,
    builder_platform: 'WordPress.com',
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1520,
    html_bytes: 98000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 16,
    img_missing_alt_count: 8,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Stikla Galerija Vecrīgā',
    meta_description: 'Latvian contemporary glass art gallery.',
    pages_crawled_count: 2,
    crawled_urls: ['https://stikla-galerija.wordpress.com/', 'https://stikla-galerija.wordpress.com/about'],
    site_text_clean: 'Contemporary Latvian glass sculptures, exhibitions and private commissions in Old Town Riga.',
    places: [{ name: 'Stikla Galerija', hood: 'Vecpilsēta', cat: 'indie_craft_culture', raw_cat: 'art_gallery', addr: 'Skārņu iela 9', osm: 'node/1016' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 65, lead_tier: 'moderate', site_quality_score: 66,
        sub: { design_modernity: 65, ux_mobile: 70, technical_seo: 64, conversion_readiness: 65 },
        business_type: 'Contemporary Glass Art Gallery',
        niche_tags: ['art_gallery', 'glass'],
        issues: ['Hosted on wordpress.com subdomain', 'Half of gallery images missing alt text'],
        opportunities: ['Move to custom domain with exhibition archive & inquiry flow'],
        summary: 'Active Old Town gallery on a WordPress.com subdomain; clean upgrade to custom domain.'
      }
    ]
  },
  // --- LOW PRIORITY & SKIP ---
  {
    domain_key: 'nordic-bistro.lv',
    canonical_url: 'https://nordic-bistro.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 680,
    html_bytes: 76000,
    cms_platform: 'Next.js',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 1,
    h1_count: 1,
    img_count: 12,
    img_missing_alt_count: 0,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2026,
    has_contact_form: 1,
    booking_or_shop_widget: 'tablein',
    page_title: 'Nordic Bistro Riga — Fine Casual Dining',
    meta_description: 'Seasonal Baltic cuisine in Klusais Centrs.',
    pages_crawled_count: 4,
    crawled_urls: ['https://nordic-bistro.lv/', 'https://nordic-bistro.lv/menu', 'https://nordic-bistro.lv/about', 'https://nordic-bistro.lv/contact'],
    site_text_clean: 'Seasonal Baltic tasting menu and natural wines in Klusais Centrs. Book your table online.',
    places: [{ name: 'Nordic Bistro', hood: 'Centrs', cat: 'food_drink', raw_cat: 'restaurant', addr: 'Antonijas iela 14', osm: 'node/1017', overture: 'ov-1017' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 22, lead_tier: 'skip', site_quality_score: 94,
        sub: { design_modernity: 95, ux_mobile: 96, technical_seo: 92, conversion_readiness: 93 },
        business_type: 'Fine Casual Restaurant',
        niche_tags: ['restaurant', 'wine', 'klusais_centrs'],
        issues: [],
        opportunities: ['Already best-in-class; not a redesign prospect'],
        summary: 'Fast Next.js restaurant site with full SEO, bilingual support, and Tablein booking.'
      }
    ]
  },
  {
    domain_key: 'miera-ink.lv',
    canonical_url: 'https://miera-ink.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 820,
    html_bytes: 94000,
    cms_platform: 'Webflow',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 1,
    h1_count: 1,
    img_count: 24,
    img_missing_alt_count: 2,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2025,
    has_contact_form: 1,
    booking_or_shop_widget: 'calendly',
    page_title: 'Miera Ink — Custom Tattoo Studio',
    meta_description: 'Boutique tattoo artists in Brasa, Riga.',
    pages_crawled_count: 3,
    crawled_urls: ['https://miera-ink.lv/', 'https://miera-ink.lv/artists', 'https://miera-ink.lv/contact'],
    site_text_clean: 'Independent tattoo artists in Brasa. Fineline, blackwork and botanical tattoos. Book consultation online.',
    places: [{ name: 'Miera Ink Studio', hood: 'Brasa', cat: 'personal_care_body_art', raw_cat: 'tattoo', addr: 'Miera iela 41', osm: 'node/1018' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 36, lead_tier: 'low_priority', site_quality_score: 86,
        sub: { design_modernity: 88, ux_mobile: 86, technical_seo: 84, conversion_readiness: 86 },
        business_type: 'Boutique Tattoo Studio',
        niche_tags: ['tattoo', 'studio'],
        issues: ['Minor image alt gaps'],
        opportunities: ['Already modern Webflow site with Calendly booking'],
        summary: 'Polished tattoo studio website; low priority for web redesign.'
      }
    ]
  },
  {
    domain_key: 'doma-hostel.lv',
    canonical_url: 'https://doma-hostel.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1180,
    html_bytes: 105000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 14,
    img_missing_alt_count: 3,
    detected_languages: ['en', 'lv'],
    has_lang_switcher: 1,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'cloudbeds',
    page_title: 'Doma Boutique Hostel — Old Riga',
    meta_description: 'Cozy boutique hostel steps from Dome Square.',
    pages_crawled_count: 3,
    crawled_urls: ['https://doma-hostel.lv/', 'https://doma-hostel.lv/rooms', 'https://doma-hostel.lv/contact'],
    site_text_clean: 'Boutique hostel in the heart of Vecpilsēta. Private rooms and dorms with direct Cloudbeds booking.',
    places: [{ name: 'Doma Boutique Hostel', hood: 'Vecpilsēta', cat: 'boutique_lodging', raw_cat: 'hostel', addr: 'Jauniela 18', osm: 'node/1019' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 41, lead_tier: 'low_priority', site_quality_score: 80,
        sub: { design_modernity: 78, ux_mobile: 82, technical_seo: 75, conversion_readiness: 85 },
        business_type: 'Boutique Hostel',
        niche_tags: ['hostel', 'lodging'],
        issues: ['No LodgingBusiness structured data'],
        opportunities: ['Add schema.org LodgingBusiness markup'],
        summary: 'Functional boutique hostel site with direct Cloudbeds booking.'
      }
    ]
  },
  {
    domain_key: 'agenskalna-joga.lv',
    canonical_url: 'https://agenskalna-joga.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1410,
    html_bytes: 89000,
    cms_platform: 'Squarespace',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 7,
    img_missing_alt_count: 1,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'bookla',
    page_title: 'Āgenskalna Jogas Studija',
    meta_description: 'Hatha, Vinyasa un elpošanas prakses Āgenskalnā.',
    pages_crawled_count: 2,
    crawled_urls: ['https://agenskalna-joga.lv/', 'https://agenskalna-joga.lv/nodarbibas'],
    site_text_clean: 'Mierpilna jogas studija Āgenskalnā. Rīta un vakara nodarbības, pieraksts caur Bookla.',
    places: [{ name: 'Āgenskalna Jogas Studija', hood: 'Āgenskalns', cat: 'personal_care_body_art', raw_cat: 'yoga', addr: 'Bāriņu iela 12', osm: 'node/1020' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 46, lead_tier: 'low_priority', site_quality_score: 77,
        sub: { design_modernity: 78, ux_mobile: 80, technical_seo: 68, conversion_readiness: 82 },
        business_type: 'Yoga Studio',
        niche_tags: ['yoga', 'wellness'],
        issues: ['Missing OG tags and English schedule'],
        opportunities: ['Add EN schedule for expat residents'],
        summary: 'Clean Squarespace yoga studio using Bookla for class scheduling.'
      }
    ]
  },
  {
    domain_key: 'lapas-gramatas.lv',
    canonical_url: 'https://lapas-gramatas.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1090,
    html_bytes: 128000,
    cms_platform: 'Shopify',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 1,
    h1_count: 1,
    img_count: 22,
    img_missing_alt_count: 3,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 1,
    copyright_year: 2025,
    has_contact_form: 1,
    booking_or_shop_widget: 'shopify',
    page_title: 'Lapas — Neatkarīgā grāmatnīca',
    meta_description: 'Curated art, design & literature bookstore in Centrs.',
    pages_crawled_count: 3,
    crawled_urls: ['https://lapas-gramatas.lv/', 'https://lapas-gramatas.lv/about', 'https://lapas-gramatas.lv/contact'],
    site_text_clean: 'Independent art & design bookstore and reading room in Centrs. Worldwide shipping and local pickup.',
    places: [{ name: 'Lapas Grāmatnīca', hood: 'Centrs', cat: 'indie_craft_culture', raw_cat: 'bookstore', addr: 'Lāčplēša iela 21', osm: 'node/1021' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 28, lead_tier: 'skip', site_quality_score: 91,
        sub: { design_modernity: 92, ux_mobile: 90, technical_seo: 89, conversion_readiness: 93 },
        business_type: 'Independent Bookstore',
        niche_tags: ['bookstore', 'art_books'],
        issues: [],
        opportunities: ['Already a polished Shopify storefront'],
        summary: 'Modern bilingual Shopify bookstore with full checkout and SEO.'
      }
    ]
  },
  {
    domain_key: 'avoti-alembic.lv',
    canonical_url: 'http://avoti-alembic.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 0,
    load_time_ms: 2100,
    html_bytes: 67000,
    cms_platform: 'Custom/Static',
    has_viewport_meta: 1,
    has_favicon: 0,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 5,
    img_missing_alt_count: 4,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2020,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Avoti Craft Bar',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['http://avoti-alembic.lv/', 'http://avoti-alembic.lv/menu'],
    site_text_clean: 'Craft beer and cocktails on Avotu iela. Open Thu-Sun 17:00-02:00.',
    places: [{ name: 'Avoti Alembic Bar', hood: 'Avoti', cat: 'food_drink', raw_cat: 'bar', addr: 'Avotu iela 17', osm: 'node/1022' }],
    ratings: [
      {
        model: 'google/gemini-2.5-flash',
        overall_score: 83, lead_tier: 'good_lead', site_quality_score: 43,
        sub: { design_modernity: 45, ux_mobile: 55, technical_seo: 32, conversion_readiness: 40 },
        business_type: 'Craft Beer & Cocktail Bar',
        niche_tags: ['bar', 'craft_beer'],
        issues: ['No HTTPS', 'Missing meta description and OG tags', '2020 copyright'],
        opportunities: ['Enable SSL and add live taplist + event booking'],
        summary: 'Neighborhood craft bar with an outdated HTTP-only brochure site.'
      }
    ]
  },
  {
    domain_key: 'vet-centrs.lv',
    canonical_url: 'https://vet-centrs.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 2980,
    html_bytes: 175000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 11,
    img_missing_alt_count: 7,
    detected_languages: ['lv', 'ru'],
    has_lang_switcher: 1,
    copyright_year: 2021,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'VetCentrs — Veterinārā klīnika',
    meta_description: 'Dzīvnieku klīnika Rīgas centrā.',
    pages_crawled_count: 3,
    crawled_urls: ['https://vet-centrs.lv/', 'https://vet-centrs.lv/pakalpojumi', 'https://vet-centrs.lv/kontakti'],
    site_text_clean: 'Pilna servisa veterinārā klīnika suņiem un kaķiem. Ārkārtas palīdzība, vakcinācija un ķirurģija.',
    places: [{ name: 'VetCentrs Klīnika', hood: 'Centrs', cat: 'local_health_clinics', raw_cat: 'veterinary', addr: 'Ģertrūdes iela 33', osm: 'node/1023' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 77, lead_tier: 'good_lead', site_quality_score: 51,
        sub: { design_modernity: 48, ux_mobile: 55, technical_seo: 49, conversion_readiness: 52 },
        business_type: 'Veterinary Clinic',
        niche_tags: ['veterinary', 'pet_care'],
        issues: ['Slow 3s load time', '2021 copyright', 'No online visit booking'],
        opportunities: ['Speed optimization + online vet appointment booking'],
        summary: 'Busy Centrs vet clinic with aging WordPress theme and slow page speed.'
      }
    ]
  },
  {
    domain_key: 'skats-foto.lv',
    canonical_url: 'https://skats-foto.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1750,
    html_bytes: 142000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 30,
    img_missing_alt_count: 25,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2022,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Skats Foto Studija',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['https://skats-foto.lv/', 'https://skats-foto.lv/kontakti'],
    site_text_clean: 'Portretu un produktu fotografēšana, studijas noma Rīgā, Brasas apkaimē.',
    places: [{ name: 'Skats Foto Studija', hood: 'Brasa', cat: 'local_craft_services', raw_cat: 'photo_studio', addr: 'Klijānu iela 8', osm: 'node/1024' }],
    ratings: [
      {
        model: 'gpt-4o-mini',
        overall_score: 68, lead_tier: 'moderate', site_quality_score: 59,
        sub: { design_modernity: 64, ux_mobile: 62, technical_seo: 46, conversion_readiness: 64 },
        business_type: 'Photography & Rental Studio',
        niche_tags: ['photography', 'studio_rental'],
        issues: ['83% of images missing alt attributes', 'No meta description', 'No studio calendar booking'],
        opportunities: ['Add hourly studio calendar booking and image SEO'],
        summary: 'Active photo studio missing studio booking automation and image SEO.'
      }
    ]
  },
  // --- 4 ACTIVE UNRATED DOMAINS ---
  {
    domain_key: 'siera-veikals.lv',
    canonical_url: 'https://siera-veikals.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1210,
    html_bytes: 73000,
    cms_platform: 'Mozello',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 8,
    img_missing_alt_count: 6,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2022,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Siera Nams Āgenskalnā',
    meta_description: null,
    pages_crawled_count: 2,
    crawled_urls: ['https://siera-veikals.lv/', 'https://siera-veikals.lv/kontakti'],
    site_text_clean: 'Latvijas zemnieku sieri, delikateses un dāvanu grozi Āgenskalnā.',
    places: [{ name: 'Siera Nams', hood: 'Āgenskalns', cat: 'specialty_retail', raw_cat: 'cheese', addr: 'Nometņu iela 64', osm: 'node/1025' }],
    ratings: []
  },
  {
    domain_key: 'deju-studija.tilda.ws',
    canonical_url: 'https://deju-studija.tilda.ws/',
    is_custom_domain: 0,
    builder_platform: 'Tilda',
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1650,
    html_bytes: 155000,
    cms_platform: 'Tilda',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 10,
    img_missing_alt_count: 2,
    detected_languages: ['lv', 'ru'],
    has_lang_switcher: 1,
    copyright_year: 2024,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Ritms Deju Studija',
    meta_description: 'Contemporary and latin dance classes in Avoti.',
    pages_crawled_count: 2,
    crawled_urls: ['https://deju-studija.tilda.ws/', 'https://deju-studija.tilda.ws/schedule'],
    site_text_clean: 'Deju nodarbības pieaugušajiem un bērniem Avotu ielā. Pirmā nodarbība bez maksas.',
    places: [{ name: 'Ritms Deju Studija', hood: 'Avoti', cat: 'studios_classes', raw_cat: 'dance', addr: 'Lāčplēša iela 87', osm: 'node/1026' }],
    ratings: []
  },
  {
    domain_key: 'vecriga-suveniri.lv',
    canonical_url: 'http://vecriga-suveniri.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 0,
    load_time_ms: 3100,
    html_bytes: 49000,
    cms_platform: 'Custom/Static',
    has_viewport_meta: 0,
    has_favicon: 0,
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 0,
    img_count: 10,
    img_missing_alt_count: 10,
    detected_languages: ['lv', 'en'],
    has_lang_switcher: 0,
    copyright_year: 2018,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    page_title: 'Baltic Amber & Linen',
    meta_description: null,
    pages_crawled_count: 1,
    crawled_urls: ['http://vecriga-suveniri.lv/'],
    site_text_clean: 'Baltic amber jewelry, linen scarves and handcrafted wooden gifts in Old Town Riga.',
    places: [{ name: 'Baltic Amber & Linen', hood: 'Vecpilsēta', cat: 'indie_craft_culture', raw_cat: 'gift', addr: 'Kaļķu iela 11', osm: 'node/1027' }],
    ratings: []
  },
  {
    domain_key: 'kafe-mezs.lv',
    canonical_url: 'https://kafe-mezs.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'active',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 1420,
    html_bytes: 88000,
    cms_platform: 'WordPress',
    has_viewport_meta: 1,
    has_favicon: 1,
    has_meta_description: 1,
    has_og_tags: 1,
    has_structured_data: 0,
    h1_count: 1,
    img_count: 9,
    img_missing_alt_count: 1,
    detected_languages: ['lv'],
    has_lang_switcher: 0,
    copyright_year: 2025,
    has_contact_form: 1,
    booking_or_shop_widget: 'none',
    page_title: 'Kafe Mežs — Brasa',
    meta_description: 'Mājīga kafejnīca un brokastis Brasā.',
    pages_crawled_count: 2,
    crawled_urls: ['https://kafe-mezs.lv/', 'https://kafe-mezs.lv/menu'],
    site_text_clean: 'Brokastis, zupas un kafija mierīgā atmosfērā Brasā.',
    places: [{ name: 'Kafe Mežs', hood: 'Brasa', cat: 'food_drink', raw_cat: 'cafe', addr: 'Hospitalu iela 5', osm: 'node/1028' }],
    ratings: []
  },
  // --- NON-ACTIVE DOMAINS ---
  {
    domain_key: 'jauna-kafe.lv',
    canonical_url: 'https://jauna-kafe.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'pending',
    status_reason: null,
    http_status: null,
    uses_https: 1,
    load_time_ms: null,
    html_bytes: null,
    cms_platform: null,
    places: [{ name: 'Jaunā Kafejnīca', hood: 'Centrs', cat: 'food_drink', raw_cat: 'cafe', addr: 'Elizabetes iela 19', osm: 'node/1029' }],
    ratings: []
  },
  {
    domain_key: 'avoti-masaza.lv',
    canonical_url: 'https://avoti-masaza.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'pending',
    status_reason: null,
    http_status: null,
    uses_https: 1,
    load_time_ms: null,
    html_bytes: null,
    cms_platform: null,
    places: [{ name: 'Avoti Masāžas Kabinets', hood: 'Avoti', cat: 'personal_care_body_art', raw_cat: 'massage', addr: 'Matīsa iela 61', osm: 'node/1030' }],
    ratings: []
  },
  {
    domain_key: 'veca-darbnica.lv',
    canonical_url: 'http://veca-darbnica.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'dead',
    status_reason: 'ConnectionError: Name or service not known',
    http_status: null,
    uses_https: 0,
    load_time_ms: null,
    html_bytes: null,
    cms_platform: null,
    places: [{ name: 'Vecā Rāmju Darbnīca', hood: 'Āgenskalns', cat: 'local_craft_services', raw_cat: 'framing', addr: 'Mārupes iela 14', osm: 'node/1031' }],
    ratings: []
  },
  {
    domain_key: 'riga-tea-room.lv',
    canonical_url: 'https://riga-tea-room.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'dead',
    status_reason: 'HTTP 502 Bad Gateway',
    http_status: 502,
    uses_https: 1,
    load_time_ms: 420,
    html_bytes: 512,
    cms_platform: null,
    places: [{ name: 'Riga Tea Room', hood: 'Vecpilsēta', cat: 'food_drink', raw_cat: 'tea', addr: 'Torņa iela 4', osm: 'node/1032' }],
    ratings: []
  },
  {
    domain_key: 'parked-example.lv',
    canonical_url: 'https://parked-example.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'parked',
    status_reason: 'Registrar parking page (nano.lv)',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 210,
    html_bytes: 3400,
    cms_platform: null,
    places: [{ name: 'Linen & Craft', hood: 'Centrs', cat: 'specialty_retail', raw_cat: 'boutique', addr: 'Tērbatas iela 30', osm: 'node/1033' }],
    ratings: []
  },
  {
    domain_key: 'hostnet-parked.lv',
    canonical_url: 'http://hostnet-parked.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'parked',
    status_reason: 'Default server/hostnet placeholder',
    http_status: 200,
    uses_https: 0,
    load_time_ms: 190,
    html_bytes: 1800,
    cms_platform: null,
    places: [{ name: 'Brasa Vintage', hood: 'Brasa', cat: 'indie_craft_culture', raw_cat: 'vintage', addr: 'Miera iela 70', osm: 'node/1034' }],
    ratings: []
  },
  {
    domain_key: 'ig-bakery-riga.lv',
    canonical_url: 'https://ig-bakery-riga.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'redirected_social',
    status_reason: 'Redirected to instagram.com/igbakeryriga',
    http_status: 302,
    uses_https: 1,
    load_time_ms: 340,
    html_bytes: 0,
    cms_platform: null,
    places: [{ name: 'Kūkotava Rīga', hood: 'Centrs', cat: 'food_drink', raw_cat: 'pastry', addr: 'Baznīcas iela 24', osm: 'node/1035' }],
    ratings: []
  },
  {
    domain_key: 'fb-nails-avoti.lv',
    canonical_url: 'https://fb-nails-avoti.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'redirected_social',
    status_reason: 'Redirected to facebook.com/nailsavoti',
    http_status: 301,
    uses_https: 1,
    load_time_ms: 290,
    html_bytes: 0,
    cms_platform: null,
    places: [{ name: 'Nails Avoti', hood: 'Avoti', cat: 'personal_care_body_art', raw_cat: 'nail_salon', addr: 'Bruņinieku iela 78', osm: 'node/1036' }],
    ratings: []
  },
  {
    domain_key: 'riga-mini-chain-10.lv',
    canonical_url: 'https://riga-mini-chain-10.lv/',
    is_custom_domain: 1,
    builder_platform: null,
    status: 'excluded_chain',
    status_reason: 'location_count=10 > 8',
    http_status: 200,
    uses_https: 1,
    load_time_ms: 540,
    html_bytes: 82000,
    cms_platform: 'Custom/Static',
    places: [{ name: 'Big Chain Cafe', hood: 'Centrs', cat: 'food_drink', raw_cat: 'cafe', addr: 'Brīvības iela 50', osm: 'node/1037' }],
    ratings: []
  }
];

// 10 active places without websites
const NO_WEBSITE_PLACES = [
  { name: 'Tirgus Pīrādziņi', hood: 'Āgenskalns', cat: 'food_drink', raw_cat: 'bakery', addr: 'Nometņu iela 64', osm: 'node/2001', overture: 'ov-2001' },
  { name: 'Koka Rotaļlietas', hood: 'Vecpilsēta', cat: 'specialty_retail', raw_cat: 'toys', addr: 'Rīdzenes iela 5', osm: 'node/2002' },
  { name: 'Avotu Frizētava', hood: 'Avoti', cat: 'personal_care_body_art', raw_cat: 'hairdresser', addr: 'Avotu iela 55', osm: 'node/2003', phone: '+37126112233' },
  { name: 'Brasas Šūšanas Darbnīca', hood: 'Brasa', cat: 'local_craft_services', raw_cat: 'tailor', addr: 'Krišjāņa Valdemāra iela 112', osm: 'node/2004' },
  { name: 'Centra Pulksteņmeistars', hood: 'Centrs', cat: 'local_craft_services', raw_cat: 'watchmaker', addr: 'Matīsa iela 14', osm: 'node/2005', phone: '+37129334455' },
  { name: 'Āgenskalna Medus', hood: 'Āgenskalns', cat: 'specialty_retail', raw_cat: 'deli', addr: 'Nometņu iela 64', overture: 'ov-2006' },
  { name: 'Pagrabiņa Bārs', hood: 'Vecpilsēta', cat: 'food_drink', raw_cat: 'pub', addr: 'Miesnieku iela 8', osm: 'node/2007' },
  { name: 'Miera Galerija', hood: 'Brasa', cat: 'indie_craft_culture', raw_cat: 'gallery', addr: 'Miera iela 25', osm: 'node/2008' },
  { name: 'Avotu Fizioterapija', hood: 'Avoti', cat: 'local_health_clinics', raw_cat: 'physiotherapist', addr: 'Ernesta Birznieka-Upīša iela 18', overture: 'ov-2009' },
  { name: 'Vecrīgas Apartamenti', hood: 'Vecpilsēta', cat: 'boutique_lodging', raw_cat: 'guest_house', addr: 'Kungu iela 7', osm: 'node/2010' },
];

// 6 excluded places
const EXCLUDED_PLACES = [
  { name: 'Rimi Mini Centrs', hood: 'Centrs', cat: 'other_local_b2c', raw_cat: 'supermarket', addr: 'Barona iela 22', reason: 'excluded_category:supermarket', brand: 'Rimi' },
  { name: 'Narvesen Vecrīga', hood: 'Vecpilsēta', cat: 'other_local_b2c', raw_cat: 'kiosk', addr: 'Kaļķu iela 2', reason: 'chain_blocklist:narvesen', brand: 'Narvesen' },
  { name: 'Swedbank Filāle', hood: 'Centrs', cat: 'other_local_b2c', raw_cat: 'bank', addr: 'Elizabetes iela 45', reason: 'excluded_category:bank', brand: 'Swedbank' },
  { name: 'Ķīmiskā Tīrītava Avoti', hood: 'Avoti', cat: 'other_local_b2c', raw_cat: 'dry_cleaning', addr: 'Avotu iela 10', reason: 'excluded_category:dry_cleaning', brand: null },
  { name: 'Drogas Āgenskalns', hood: 'Āgenskalns', cat: 'other_local_b2c', raw_cat: 'chemist', addr: 'Nometņu iela 59', reason: 'chain_blocklist:drogas', brand: 'Drogas' },
  { name: 'Circle K Brasa', hood: 'Brasa', cat: 'other_local_b2c', raw_cat: 'fuel', addr: 'Brīvības iela 176', reason: 'excluded_category:fuel', brand: 'Circle K' },
];

fs.mkdirSync(DATA_DIR, { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
  const f = DEMO_DB_PATH + suffix;
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

const db = new DatabaseSync(DEMO_DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
db.exec(SCHEMA_SQL);

const insertPlace = db.prepare(`
  INSERT INTO places (
    place_id, osm_id, overture_id, name, norm_name, neighborhood, address,
    phone_norm, lat, lon, raw_category, bucket_category, brand_name,
    raw_website, website_source, match_confidence, overture_confidence,
    is_excluded, exclude_reason, status, first_seen_at, last_seen_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
`);

const insertDomain = db.prepare(`
  INSERT INTO domains (
    domain_key, registrable_domain, canonical_url, seed_url, is_custom_domain,
    builder_platform, website_source, match_confidence, status, status_reason,
    http_status, uses_https, load_time_ms, html_bytes, cms_platform,
    has_viewport_meta, has_favicon, has_meta_description, has_og_tags,
    has_structured_data, h1_count, img_count, img_missing_alt_count,
    detected_languages_json, has_lang_switcher, copyright_year,
    has_contact_form, booking_or_shop_widget, page_title, meta_description,
    pages_crawled_count, crawled_urls_json, text_char_count, site_text_clean,
    primary_name, business_names_json, primary_category, categories_json,
    primary_neighborhood, neighborhoods_json, location_count, payload_hash,
    probed_at, first_seen_at, last_seen_at, last_verified_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const linkDomainPlace = db.prepare(`INSERT INTO domain_places (domain_key, place_id) VALUES (?, ?)`);

const insertRating = db.prepare(`
  INSERT INTO ratings (
    domain_key, payload_hash, prompt_hash, model, overall_score, lead_tier,
    site_quality_score, design_modernity_score, ux_mobile_score,
    technical_seo_score, conversion_readiness_score, business_type,
    niche_tags_json, issues_json, opportunities_json, summary,
    raw_response_json, rated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

db.exec('BEGIN');
try {
  let placeSeq = 1;
  for (const d of DEMO_DOMAINS) {
    const names = [...new Set(d.places.map((p) => p.name))];
    const cats = [...new Set(d.places.map((p) => p.cat))];
    const hoods = [...new Set(d.places.map((p) => p.hood))];
    const payloadHash = sha256(d.domain_key + ':' + (d.site_text_clean || ''));
    const regDomain = d.is_custom_domain
      ? d.domain_key
      : d.domain_key.split('/')[0].split('.').slice(-2).join('.');

    insertDomain.run(
      d.domain_key,
      regDomain,
      d.canonical_url,
      d.canonical_url,
      d.is_custom_domain,
      d.builder_platform ?? null,
      'osm',
      'verified_tag',
      d.status,
      d.status_reason ?? null,
      d.http_status ?? null,
      d.uses_https ?? 0,
      d.load_time_ms ?? null,
      d.html_bytes ?? null,
      d.cms_platform ?? null,
      d.has_viewport_meta ?? null,
      d.has_favicon ?? null,
      d.has_meta_description ?? null,
      d.has_og_tags ?? null,
      d.has_structured_data ?? null,
      d.h1_count ?? null,
      d.img_count ?? null,
      d.img_missing_alt_count ?? null,
      JSON.stringify(d.detected_languages || []),
      d.has_lang_switcher ?? null,
      d.copyright_year ?? null,
      d.has_contact_form ?? null,
      d.booking_or_shop_widget ?? null,
      d.page_title ?? null,
      d.meta_description ?? null,
      d.pages_crawled_count ?? 0,
      JSON.stringify(d.crawled_urls || []),
      (d.site_text_clean || '').length,
      d.site_text_clean ?? null,
      names[0] || null,
      JSON.stringify(names),
      cats[0] || null,
      JSON.stringify(cats),
      hoods[0] || null,
      JSON.stringify(hoods),
      d.status === 'excluded_chain' ? 10 : d.places.length,
      payloadHash,
      d.status === 'pending' ? null : NOW,
      EARLIER,
      NOW,
      d.status === 'active' ? NOW : null,
      NOW
    );

    for (const p of d.places) {
      const pid = p.osm ? `osm:${p.osm}` : `overture:${p.overture}`;
      const [lat, lon] = nextCoord(p.hood);
      insertPlace.run(
        pid,
        p.osm ?? null,
        p.overture ?? null,
        p.name,
        p.name.toLowerCase(),
        p.hood,
        p.addr,
        null,
        lat,
        lon,
        p.raw_cat,
        p.cat,
        null,
        d.canonical_url,
        'osm',
        'verified_tag',
        p.overture ? 0.92 : null,
        0,
        null,
        EARLIER,
        NOW,
        NOW
      );
      linkDomainPlace.run(d.domain_key, pid);
      placeSeq++;
    }

    for (let rIdx = 0; rIdx < (d.ratings || []).length; rIdx++) {
      const r = d.ratings[rIdx];
      const ratedAt = rIdx === 0 ? NOW : EARLIER;
      const raw = JSON.stringify({
        overall_score: r.overall_score,
        lead_tier: r.lead_tier,
        site_quality_score: r.site_quality_score,
        sub_scores: r.sub,
        business_type: r.business_type,
        niche_tags: r.niche_tags,
        issues: r.issues,
        opportunities: r.opportunities,
        summary: r.summary,
      });
      insertRating.run(
        d.domain_key,
        payloadHash,
        PROMPT_HASH,
        r.model,
        r.overall_score,
        r.lead_tier,
        r.site_quality_score,
        r.sub.design_modernity,
        r.sub.ux_mobile,
        r.sub.technical_seo,
        r.sub.conversion_readiness,
        r.business_type,
        JSON.stringify(r.niche_tags),
        JSON.stringify(r.issues),
        JSON.stringify(r.opportunities),
        r.summary,
        raw,
        ratedAt
      );
    }
  }

  for (const p of NO_WEBSITE_PLACES) {
    const pid = p.osm ? `osm:${p.osm}` : `overture:${p.overture}`;
    const [lat, lon] = nextCoord(p.hood);
    insertPlace.run(
      pid,
      p.osm ?? null,
      p.overture ?? null,
      p.name,
      p.name.toLowerCase(),
      p.hood,
      p.addr,
      p.phone ?? null,
      lat,
      lon,
      p.raw_cat,
      p.cat,
      null,
      null,
      null,
      null,
      p.overture ? 0.85 : null,
      0,
      null,
      EARLIER,
      NOW,
      NOW
    );
    placeSeq++;
  }

  for (let i = 0; i < EXCLUDED_PLACES.length; i++) {
    const p = EXCLUDED_PLACES[i];
    const pid = `osm:node/300${i + 1}`;
    const [lat, lon] = nextCoord(p.hood);
    insertPlace.run(
      pid,
      `node/300${i + 1}`,
      null,
      p.name,
      p.name.toLowerCase(),
      p.hood,
      p.addr,
      null,
      lat,
      lon,
      p.raw_cat,
      p.cat,
      p.brand,
      null,
      null,
      null,
      null,
      1,
      p.reason,
      EARLIER,
      NOW,
      NOW
    );
    placeSeq++;
  }

  // Crawl runs
  const insertCrawl = db.prepare(`
    INSERT INTO crawl_runs (started_at, finished_at, scope_json, status, places_osm, places_overture, places_merged, places_excluded, domains_linked)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertCrawl.run('2026-12-20T13:55:00+00:00', '2026-12-20T14:00:00+00:00', JSON.stringify({ neighborhoods: ['Vecpilsēta', 'Centrs', 'Avoti', 'Brasa', 'Āgenskalns'], skip_overture: false }), 'completed', 38, 18, 6, 6, 28);
  insertCrawl.run('2026-12-25T20:05:00+00:00', '2026-12-25T20:10:00+00:00', JSON.stringify({ neighborhoods: ['Vecpilsēta', 'Centrs', 'Avoti', 'Brasa', 'Āgenskalns'], skip_overture: false }), 'completed', 41, 21, 8, 6, 31);

  // Rate runs
  const insertRateRun = db.prepare(`
    INSERT INTO rate_runs (started_at, finished_at, model, prompt_hash, scope_json, status, total_candidates, cache_hits, rated_api, errors, batches_sent, api_requests, fallback_requests, prompt_tokens, cached_tokens, completion_tokens, estimated_cost_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertRateRun.run('2026-12-20T14:05:00+00:00', '2026-12-20T14:06:12+00:00', 'google/gemini-2.5-flash', PROMPT_HASH, JSON.stringify({ limit: 10 }), 'completed', 10, 0, 3, 1, 2, 3, 1, 14200, 3800, 2100, 0.0048);
  insertRateRun.run('2026-12-25T20:12:00+00:00', '2026-12-25T20:14:30+00:00', 'gpt-4o-mini', PROMPT_HASH, JSON.stringify({ neighborhood: null, category: null }), 'completed', 22, 2, 16, 1, 4, 5, 1, 28400, 9600, 5400, 0.0089);

  // Rating errors
  const insertErr = db.prepare(`
    INSERT INTO rating_errors (run_id, domain_key, model, prompt_hash, error_message, raw_response, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertErr.run(1, 'siera-veikals.lv', 'google/gemini-2.5-flash', PROMPT_HASH, 'JSONDecodeError: Unterminated string starting at line 12', '{"overall_score": 78, "lead_tier": "good_lead", "summary": "Cheese shop...', '2026-12-20T14:05:44+00:00');
  insertErr.run(2, 'kafe-mezs.lv', 'gpt-4o-mini', PROMPT_HASH, 'ValidationError: sub_scores.ux_mobile must be integer 1-100 (got null)', '{"overall_score": 55, "lead_tier": "moderate", "sub_scores": {"ux_mobile": null}}', '2026-12-25T20:13:52+00:00');

  db.exec('COMMIT');
  console.log(`Seeded demo database at ${DEMO_DB_PATH} (${placeSeq - 1} places, ${DEMO_DOMAINS.length} domains)`);
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
} finally {
  db.close();
}
