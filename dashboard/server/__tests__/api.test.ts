import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { DASHBOARD_DIR, ZONES_PATH, parseTrustProxy } from '../config.js';
import { buildSignals, matchesGapFilter } from '../signals.js';
import { DbManager } from '../dbManager.js';
import { StateDb } from '../stateDb.js';
import { createApp } from '../routes.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'busyscrape-dash-test-'));
}

function seedMinimalDb(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE places (
      place_id TEXT PRIMARY KEY, osm_id TEXT, overture_id TEXT, name TEXT NOT NULL,
      norm_name TEXT NOT NULL, name_en TEXT, neighborhood TEXT NOT NULL, address TEXT,
      street_norm TEXT, phone_norm TEXT, lat REAL NOT NULL, lon REAL NOT NULL,
      raw_category TEXT, bucket_category TEXT NOT NULL, brand_name TEXT, brand_wikidata TEXT,
      raw_website TEXT, website_source TEXT, match_confidence TEXT, overture_confidence REAL,
      is_excluded INTEGER NOT NULL DEFAULT 0, exclude_reason TEXT, status TEXT NOT NULL DEFAULT 'active',
      first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, removed_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE domains (
      domain_key TEXT PRIMARY KEY, registrable_domain TEXT NOT NULL, canonical_url TEXT NOT NULL,
      seed_url TEXT NOT NULL, is_custom_domain INTEGER NOT NULL DEFAULT 1, builder_platform TEXT,
      website_source TEXT NOT NULL, match_confidence TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      status_reason TEXT, http_status INTEGER, uses_https INTEGER NOT NULL DEFAULT 0,
      load_time_ms INTEGER, html_bytes INTEGER, cms_platform TEXT, has_viewport_meta INTEGER,
      has_favicon INTEGER, has_meta_description INTEGER, has_og_tags INTEGER, has_structured_data INTEGER,
      h1_count INTEGER, img_count INTEGER, img_missing_alt_count INTEGER,
      detected_languages_json TEXT NOT NULL DEFAULT '[]', has_lang_switcher INTEGER,
      copyright_year INTEGER, has_contact_form INTEGER, booking_or_shop_widget TEXT,
      page_title TEXT, meta_description TEXT, pages_crawled_count INTEGER NOT NULL DEFAULT 0,
      crawled_urls_json TEXT NOT NULL DEFAULT '[]', text_char_count INTEGER NOT NULL DEFAULT 0,
      site_text_clean TEXT, primary_name TEXT, business_names_json TEXT NOT NULL DEFAULT '[]',
      primary_category TEXT, categories_json TEXT NOT NULL DEFAULT '[]', primary_neighborhood TEXT,
      neighborhoods_json TEXT NOT NULL DEFAULT '[]', location_count INTEGER NOT NULL DEFAULT 0,
      payload_hash TEXT, probed_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      last_verified_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE domain_places (
      domain_key TEXT NOT NULL, place_id TEXT NOT NULL, PRIMARY KEY (domain_key, place_id)
    );
    CREATE TABLE ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, domain_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
      prompt_hash TEXT NOT NULL, model TEXT NOT NULL, overall_score INTEGER NOT NULL,
      lead_tier TEXT NOT NULL, site_quality_score INTEGER NOT NULL, design_modernity_score INTEGER NOT NULL,
      ux_mobile_score INTEGER NOT NULL, technical_seo_score INTEGER NOT NULL,
      conversion_readiness_score INTEGER NOT NULL, business_type TEXT NOT NULL,
      niche_tags_json TEXT NOT NULL, issues_json TEXT NOT NULL, opportunities_json TEXT NOT NULL,
      summary TEXT NOT NULL, raw_response_json TEXT NOT NULL, rated_at TEXT NOT NULL
    );
    CREATE TABLE crawl_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
      scope_json TEXT NOT NULL, status TEXT NOT NULL, places_osm INTEGER NOT NULL DEFAULT 0,
      places_overture INTEGER NOT NULL DEFAULT 0, places_merged INTEGER NOT NULL DEFAULT 0,
      places_excluded INTEGER NOT NULL DEFAULT 0, domains_linked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE rate_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
      model TEXT NOT NULL, prompt_hash TEXT NOT NULL, scope_json TEXT NOT NULL, status TEXT NOT NULL,
      total_candidates INTEGER NOT NULL DEFAULT 0, cache_hits INTEGER NOT NULL DEFAULT 0,
      rated_api INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
      batches_sent INTEGER NOT NULL DEFAULT 0, api_requests INTEGER NOT NULL DEFAULT 0,
      fallback_requests INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL
    );
    CREATE TABLE rating_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER, domain_key TEXT NOT NULL,
      model TEXT NOT NULL, prompt_hash TEXT NOT NULL, error_message TEXT NOT NULL,
      raw_response TEXT, occurred_at TEXT NOT NULL
    );
  `);

  const ts = '2026-12-25T12:00:00+00:00';
  db.prepare(`
    INSERT INTO domains (
      domain_key, registrable_domain, canonical_url, seed_url, is_custom_domain, builder_platform,
      website_source, match_confidence, status, http_status, uses_https, load_time_ms, cms_platform,
      has_viewport_meta, has_meta_description, has_og_tags, has_structured_data, h1_count,
      img_count, img_missing_alt_count, detected_languages_json, has_lang_switcher, copyright_year,
      has_contact_form, booking_or_shop_widget, page_title, site_text_clean,
      primary_name, business_names_json, primary_category, categories_json,
      primary_neighborhood, neighborhoods_json, location_count, first_seen_at, last_seen_at, updated_at
    ) VALUES (
      'wixsite.com/user/salon', 'wixsite.com', 'https://user.wixsite.com/salon', 'https://user.wixsite.com/salon',
      0, 'Wix', 'osm', 'verified_tag', 'active', 200, 1, 3100, 'Wix',
      1, 0, 0, 0, 1, 6, 4, '["lv"]', 0, 2020, 0, 'none', 'Salon Home', 'Haircut in Centrs',
      'Salon Centrs', '["Salon Centrs"]', 'personal_care_body_art', '["personal_care_body_art"]',
      'Centrs', '["Centrs"]', 1, ?, ?, ?
    )
  `).run(ts, ts, ts);

  db.prepare(`
    INSERT INTO places (
      place_id, osm_id, name, norm_name, neighborhood, address, lat, lon,
      raw_category, bucket_category, raw_website, is_excluded, status,
      first_seen_at, last_seen_at, updated_at
    ) VALUES (
      'osm:node/1', 'node/1', 'Salon Centrs', 'salon centrs', 'Centrs', 'Barona 10', 56.958, 24.12,
      'beauty', 'personal_care_body_art', 'https://user.wixsite.com/salon', 0, 'active', ?, ?, ?
    )
  `).run(ts, ts, ts);

  db.prepare(`INSERT INTO domain_places VALUES ('wixsite.com/user/salon', 'osm:node/1')`).run();

  db.prepare(`
    INSERT INTO ratings (
      domain_key, payload_hash, prompt_hash, model, overall_score, lead_tier, site_quality_score,
      design_modernity_score, ux_mobile_score, technical_seo_score, conversion_readiness_score,
      business_type, niche_tags_json, issues_json, opportunities_json, summary, raw_response_json, rated_at
    ) VALUES (
      'wixsite.com/user/salon', 'ph1', 'pr1', 'gpt-4o-mini', 89, 'hot_lead', 38,
      40, 42, 30, 38, 'Beauty Salon', '["beauty"]', '["No booking"]', '["Custom domain"]',
      'Wix salon lead', '{}', ?
    )
  `).run(ts);

  db.close();
}

test('buildSignals computes deterministic gap flags matching Python enricher', () => {
  const sig = buildSignals({
    status: 'active',
    uses_https: 0,
    has_viewport_meta: 0,
    is_custom_domain: 0,
    builder_platform: 'Mozello',
    has_meta_description: 0,
    has_og_tags: 0,
    has_structured_data: 0,
    h1_count: 0,
    img_count: 4,
    img_missing_alt_count: 3,
    copyright_year: 2019,
    detected_languages_json: '["lv"]',
    has_lang_switcher: 0,
    has_contact_form: 0,
    booking_or_shop_widget: 'none',
    load_time_ms: 2800,
    location_count: 1,
    neighborhoods_json: '["Centrs"]',
    categories_json: '["food_drink"]',
  });

  assert.ok(sig.detected_gap_flags.includes('no_https'));
  assert.ok(sig.detected_gap_flags.includes('missing_viewport_meta'));
  assert.ok(sig.detected_gap_flags.includes('builder_subdomain'));
  assert.ok(sig.detected_gap_flags.includes('poor_image_alt_coverage'));
  assert.ok(sig.detected_gap_flags.includes('outdated_copyright_2019'));
  assert.ok(sig.detected_gap_flags.includes('slow_initial_load'));
  assert.equal(matchesGapFilter(sig.detected_gap_flags, 'outdated_copyright'), true);
});

test('API handles missing DB gracefully, serves slash-containing domain keys, isolates state per DB, and exports CSV', async () => {
  const tmpDir = createTempDir();
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbA = path.join(dataDir, 'alpha.db');
  const dbB = path.join(dataDir, 'beta.db');
  seedMinimalDb(dbA);
  seedMinimalDb(dbB);

  const dbManager = new DbManager({
    dataDir,
    defaultDbPath: path.join(dataDir, 'missing_default.db'),
  });
  const stateDb = new StateDb(path.join(dataDir, 'dashboard_state.db'));
  const app = createApp({ dbManager, stateDb, zonesPath: ZONES_PATH, distDir: path.join(tmpDir, 'no-dist') });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Missing default DB returns graceful exists: false
    const missingOv = await fetch(`${base}/api/overview?db=missing_default.db`).then((r) => r.json());
    assert.equal(missingOv.exists, false);
    assert.equal(missingOv.domains.total, 0);

    // 2. Populated DB overview & facets
    const ov = await fetch(`${base}/api/overview?db=alpha.db`).then((r) => r.json());
    assert.equal(ov.exists, true);
    assert.equal(ov.hot_leads, 1);

    // 3. Domain detail with slash in domain_key
    const detail = await fetch(
      `${base}/api/domain?db=alpha.db&key=${encodeURIComponent('wixsite.com/user/salon')}`
    ).then((r) => r.json());
    assert.equal(detail.domain.domain_key, 'wixsite.com/user/salon');
    assert.equal(detail.ratings.length, 1);

    // 4. Triage on alpha.db does NOT leak to beta.db
    await fetch(`${base}/api/triage?db=alpha.db&key=${encodeURIComponent('wixsite.com/user/salon')}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ triage_status: 'shortlisted', starred: true, notes: 'Call owner', tags: ['VIP'] }),
    }).then((r) => {
      assert.equal(r.status, 200);
    });

    const listA = await fetch(`${base}/api/domains?db=alpha.db`).then((r) => r.json());
    assert.equal(listA.items[0].triage_status, 'shortlisted');
    assert.equal(listA.items[0].starred, true);
    assert.deepEqual(listA.items[0].tags, ['vip']);

    const listB = await fetch(`${base}/api/domains?db=beta.db`).then((r) => r.json());
    assert.equal(listB.items[0].triage_status, 'new');
    assert.equal(listB.items[0].starred, false);

    // 5. CSV export & presets
    const csvText = await fetch(`${base}/api/domains/export?db=alpha.db&format=csv`).then((r) => r.text());
    assert.ok(csvText.includes('wixsite.com/user/salon'));
    assert.ok(csvText.includes('shortlisted'));

    const presetRes = await fetch(`${base}/api/presets?db=alpha.db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hot Centrs', filters: { neighborhood: 'Centrs', tier: 'hot_lead' } }),
    }).then((r) => r.json());
    assert.equal(presetRes.preset.name, 'Hot Centrs');

    // 6. Map points, places, runs, geo zones
    const mapRes = await fetch(`${base}/api/map/points?db=alpha.db`).then((r) => r.json());
    assert.equal(mapRes.points.length, 1);

    const placesRes = await fetch(`${base}/api/places?db=alpha.db`).then((r) => r.json());
    assert.equal(placesRes.total, 1);

    const zonesRes = await fetch(`${base}/api/geo/zones?db=alpha.db`).then((r) => r.json());
    assert.equal(zonesRes.counts.domainCounts.Centrs, 1);

    // 7. Health endpoint and missing-dist 503 fallback
    const healthRes = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(healthRes.status, 'ok');
    assert.equal(healthRes.state_db_ok, true);
    assert.equal(healthRes.ui_built, false);
    assert.ok(healthRes.databases_count >= 2);

    const uiMissingRes = await fetch(`${base}/`);
    assert.equal(uiMissingRes.status, 503);
    const uiMissingText = await uiMissingRes.text();
    assert.ok(uiMissingText.includes('npm --prefix dashboard run build'));
  } finally {
    server.closeAllConnections?.();
    server.close();
    stateDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseTrustProxy parses boolean, numeric, and string values', () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy('0'), false);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy('1'), 1);
  assert.equal(parseTrustProxy('loopback'), 'loopback');
});

test('server signals PM2 ready over IPC, serves /api/health, and exits cleanly on SIGTERM', async () => {
  const tmpDir = createTempDir();
  const stateDbPath = path.join(tmpDir, 'state.db');
  const tsxBin = path.join(DASHBOARD_DIR, 'node_modules', '.bin', 'tsx');

  const child = spawn(tsxBin, ['server/index.ts'], {
    cwd: DASHBOARD_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      BUSYSCRAPE_STATE_DB: stateDbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Timed out waiting for IPC ready. stdout=${stdout} stderr=${stderr}`));
      }, 10000);
      child.once('message', (msg) => {
        if (msg === 'ready') {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited early with code ${code}. stdout=${stdout} stderr=${stderr}`));
      });
    });

    const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    assert.ok(match, `Expected bound port in stdout, got: ${stdout}`);
    const port = Number(match[1]);

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.state_db_ok, true);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for SIGTERM exit')), 5000);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
