import { type DatabaseSync } from 'node:sqlite';
import {
  buildSignals,
  CANONICAL_GAP_FLAGS,
  LEAD_TIERS,
  matchesGapFilter,
  normalizeGapKey,
  safeJsonParse,
  TRIAGE_STATUSES,
  type DomainSignals,
} from './signals.js';
import { type StateDb, type TriageRecord } from './stateDb.js';

export interface DomainListItem {
  domain_key: string;
  canonical_url: string;
  registrable_domain: string;
  is_custom_domain: boolean;
  builder_platform: string | null;
  website_source: string;
  match_confidence: string;
  status: string;
  status_reason: string | null;
  http_status: number | null;
  uses_https: boolean;
  load_time_ms: number | null;
  cms_platform: string | null;
  has_viewport_meta: boolean | null;
  has_meta_description: boolean | null;
  has_og_tags: boolean | null;
  has_structured_data: boolean | null;
  detected_languages: string[];
  has_lang_switcher: boolean | null;
  copyright_year: number | null;
  has_contact_form: boolean | null;
  booking_or_shop_widget: string | null;
  page_title: string | null;
  primary_name: string | null;
  business_names: string[];
  primary_category: string | null;
  categories: string[];
  primary_neighborhood: string | null;
  neighborhoods: string[];
  location_count: number;
  probed_at: string | null;
  last_verified_at: string | null;
  gap_flags: string[];
  overall_score: number | null;
  lead_tier: string | null;
  site_quality_score: number | null;
  sub_scores: {
    design_modernity: number;
    ux_mobile: number;
    technical_seo: number;
    conversion_readiness: number;
  } | null;
  business_type: string | null;
  niche_tags: string[];
  summary: string | null;
  rating_model: string | null;
  rated_at: string | null;
  triage_status: string;
  starred: boolean;
  notes: string;
  tags: string[];
}

export interface DomainQueryParams {
  q?: string;
  neighborhood?: string;
  category?: string;
  cms?: string;
  hosting?: string;
  status?: string;
  tier?: string;
  rated?: string;
  triage?: string;
  starred?: string;
  tag?: string;
  gap?: string;
  model?: string;
  min_score?: string;
  max_score?: string;
  domain_keys?: string[];
  sort?: string;
  dir?: string;
  page?: string;
  page_size?: string;
}

export function hasTables(db: DatabaseSync, required: string[]): boolean {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  const names = new Set(rows.map((r) => String(r.name)));
  return required.every((t) => names.has(t));
}

function getLatestRatingsMap(
  db: DatabaseSync,
  modelFilter?: string
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!hasTables(db, ['ratings'])) return map;

  const rows = modelFilter
    ? db
        .prepare(
          `SELECT r.* FROM ratings r
           INNER JOIN (
             SELECT domain_key, MAX(id) AS max_id
             FROM ratings WHERE model = ?
             GROUP BY domain_key
           ) lr ON r.id = lr.max_id`
        )
        .all(modelFilter)
    : db
        .prepare(
          `SELECT r.* FROM ratings r
           INNER JOIN (
             SELECT domain_key, MAX(id) AS max_id
             FROM ratings
             GROUP BY domain_key
           ) lr ON r.id = lr.max_id`
        )
        .all();

  for (const r of rows) {
    map.set(String(r.domain_key), { ...r });
  }
  return map;
}

function defaultTriage(domainKey: string): TriageRecord {
  return {
    domain_key: domainKey,
    triage_status: 'new',
    starred: false,
    notes: '',
    tags: [],
    updated_at: null,
  };
}

export function getFacets(db: DatabaseSync, stateDb: StateDb, dbId: string) {
  if (!hasTables(db, ['domains', 'places', 'ratings'])) {
    return {
      neighborhoods: [],
      categories: [],
      cms_platforms: [],
      statuses: [],
      lead_tiers: [...LEAD_TIERS],
      triage_statuses: [...TRIAGE_STATUSES],
      models: [],
      gap_flags: [...CANONICAL_GAP_FLAGS],
      tags: stateDb.listAllTags(dbId),
    };
  }

  const neighborhoods = db
    .prepare(
      `SELECT DISTINCT primary_neighborhood AS v FROM domains
       WHERE primary_neighborhood IS NOT NULL AND primary_neighborhood != ''
       UNION
       SELECT DISTINCT neighborhood AS v FROM places
       WHERE neighborhood IS NOT NULL AND neighborhood != ''
       ORDER BY v ASC`
    )
    .all()
    .map((r) => String(r.v));

  const categories = db
    .prepare(
      `SELECT DISTINCT primary_category AS v FROM domains
       WHERE primary_category IS NOT NULL AND primary_category != ''
       UNION
       SELECT DISTINCT bucket_category AS v FROM places
       WHERE bucket_category IS NOT NULL AND bucket_category != ''
       ORDER BY v ASC`
    )
    .all()
    .map((r) => String(r.v));

  const cmsPlatforms = db
    .prepare(
      `SELECT DISTINCT cms_platform AS v FROM domains
       WHERE cms_platform IS NOT NULL AND cms_platform != ''
       ORDER BY v ASC`
    )
    .all()
    .map((r) => String(r.v));

  const statuses = db
    .prepare(`SELECT DISTINCT status AS v FROM domains ORDER BY v ASC`)
    .all()
    .map((r) => String(r.v));

  const models = db
    .prepare(`SELECT DISTINCT model AS v FROM ratings ORDER BY v ASC`)
    .all()
    .map((r) => String(r.v));

  return {
    neighborhoods,
    categories,
    cms_platforms: cmsPlatforms,
    statuses,
    lead_tiers: [...LEAD_TIERS],
    triage_statuses: [...TRIAGE_STATUSES],
    models,
    gap_flags: [...CANONICAL_GAP_FLAGS],
    tags: stateDb.listAllTags(dbId),
  };
}

export function getOverview(db: DatabaseSync, stateDb: StateDb, dbId: string) {
  if (!hasTables(db, ['places', 'domains', 'ratings'])) {
    return {
      empty: true,
      places: { total: 0, active_included: 0, excluded: 0, with_website: 0, missing_website: 0 },
      domains: {
        total: 0,
        active: 0,
        pending: 0,
        dead: 0,
        parked: 0,
        redirected_social: 0,
        excluded_chain: 0,
        custom_domains: 0,
        builder_domains: 0,
      },
      rated_domains: 0,
      hot_leads: 0,
      good_leads: 0,
      triage_funnel: TRIAGE_STATUSES.map((s) => ({ status: s, count: 0 })),
      by_neighborhood: [],
      by_category: [],
      by_cms: [],
      by_lead_tier: [],
      score_histogram: [],
      top_gap_flags: [],
    };
  }

  const placeCounts = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 THEN 1 ELSE 0 END) AS active_included,
        SUM(CASE WHEN status = 'active' AND is_excluded = 1 THEN 1 ELSE 0 END) AS excluded,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 AND raw_website IS NOT NULL AND raw_website != '' THEN 1 ELSE 0 END) AS with_website,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 AND (raw_website IS NULL OR raw_website = '') THEN 1 ELSE 0 END) AS missing_website
       FROM places`
    )
    .get()!;

  const domainCounts = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead,
        SUM(CASE WHEN status = 'parked' THEN 1 ELSE 0 END) AS parked,
        SUM(CASE WHEN status = 'redirected_social' THEN 1 ELSE 0 END) AS redirected_social,
        SUM(CASE WHEN status = 'excluded_chain' THEN 1 ELSE 0 END) AS excluded_chain,
        SUM(CASE WHEN status = 'active' AND is_custom_domain = 1 THEN 1 ELSE 0 END) AS custom_domains,
        SUM(CASE WHEN status = 'active' AND is_custom_domain = 0 THEN 1 ELSE 0 END) AS builder_domains
       FROM domains`
    )
    .get()!;

  const byNeighborhood = db
    .prepare(
      `SELECT COALESCE(primary_neighborhood, 'Unknown') AS neighborhood, COUNT(*) AS count
       FROM domains WHERE status = 'active'
       GROUP BY primary_neighborhood ORDER BY count DESC`
    )
    .all()
    .map((r) => ({ neighborhood: String(r.neighborhood), count: Number(r.count) }));

  const byCategory = db
    .prepare(
      `SELECT COALESCE(primary_category, 'Unknown') AS category, COUNT(*) AS count
       FROM domains WHERE status = 'active'
       GROUP BY primary_category ORDER BY count DESC`
    )
    .all()
    .map((r) => ({ category: String(r.category), count: Number(r.count) }));

  const byCms = db
    .prepare(
      `SELECT COALESCE(cms_platform, 'Unknown') AS cms, COUNT(*) AS count
       FROM domains WHERE status = 'active'
       GROUP BY cms ORDER BY count DESC`
    )
    .all()
    .map((r) => ({ cms: String(r.cms), count: Number(r.count) }));

  const ratingsMap = getLatestRatingsMap(db);
  const activeDomains = db
    .prepare("SELECT * FROM domains WHERE status = 'active' AND location_count > 0")
    .all();

  const tierCounts = new Map<string, number>();
  for (const t of LEAD_TIERS) tierCounts.set(t, 0);

  const histBuckets = Array.from({ length: 10 }, (_, idx) => ({
    label: `${idx * 10}–${idx === 9 ? 100 : idx * 10 + 9}`,
    min: idx * 10,
    max: idx === 9 ? 100 : idx * 10 + 9,
    count: 0,
  }));

  const gapCounts = new Map<string, number>();
  const triageCounts = new Map<string, number>();
  for (const s of TRIAGE_STATUSES) triageCounts.set(s, 0);
  const triageMap = stateDb.getTriageMap(dbId);

  let ratedDomains = 0;
  for (const raw of activeDomains) {
    const d = { ...raw };
    const key = String(d.domain_key);
    const sig = buildSignals(d);
    for (const flag of sig.detected_gap_flags) {
      const norm = normalizeGapKey(flag);
      gapCounts.set(norm, (gapCounts.get(norm) || 0) + 1);
    }

    const tr = triageMap.get(key)?.triage_status || 'new';
    triageCounts.set(tr, (triageCounts.get(tr) || 0) + 1);

    const rt = ratingsMap.get(key);
    if (rt) {
      ratedDomains++;
      const tier = String(rt.lead_tier || 'skip');
      tierCounts.set(tier, (tierCounts.get(tier) || 0) + 1);
      const score = Number(rt.overall_score || 0);
      const bIdx = Math.min(9, Math.max(0, Math.floor(score / 10)));
      histBuckets[bIdx].count++;
    }
  }

  const topGapFlags = Array.from(gapCounts.entries())
    .map(([flag, count]) => ({ flag, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  return {
    empty: Number(placeCounts.total || 0) === 0 && Number(domainCounts.total || 0) === 0,
    places: {
      total: Number(placeCounts.total || 0),
      active_included: Number(placeCounts.active_included || 0),
      excluded: Number(placeCounts.excluded || 0),
      with_website: Number(placeCounts.with_website || 0),
      missing_website: Number(placeCounts.missing_website || 0),
    },
    domains: {
      total: Number(domainCounts.total || 0),
      active: Number(domainCounts.active || 0),
      pending: Number(domainCounts.pending || 0),
      dead: Number(domainCounts.dead || 0),
      parked: Number(domainCounts.parked || 0),
      redirected_social: Number(domainCounts.redirected_social || 0),
      excluded_chain: Number(domainCounts.excluded_chain || 0),
      custom_domains: Number(domainCounts.custom_domains || 0),
      builder_domains: Number(domainCounts.builder_domains || 0),
    },
    rated_domains: ratedDomains,
    hot_leads: tierCounts.get('hot_lead') || 0,
    good_leads: tierCounts.get('good_lead') || 0,
    triage_funnel: TRIAGE_STATUSES.map((status) => ({
      status,
      count: triageCounts.get(status) || 0,
    })),
    by_neighborhood: byNeighborhood,
    by_category: byCategory,
    by_cms: byCms,
    by_lead_tier: LEAD_TIERS.map((tier) => ({
      tier,
      count: tierCounts.get(tier) || 0,
    })),
    score_histogram: histBuckets,
    top_gap_flags: topGapFlags,
  };
}

export function queryDomains(
  db: DatabaseSync,
  stateDb: StateDb,
  dbId: string,
  params: DomainQueryParams
): { total: number; page: number; page_size: number; items: DomainListItem[] } {
  const page = Math.max(1, Number(params.page || 1) || 1);
  const pageSize = Math.min(250, Math.max(1, Number(params.page_size || 50) || 50));

  if (!hasTables(db, ['domains'])) {
    return { total: 0, page, page_size: pageSize, items: [] };
  }

  const domainRows = db.prepare('SELECT * FROM domains').all();
  const ratingsMap = getLatestRatingsMap(db, params.model || undefined);
  const triageMap = stateDb.getTriageMap(dbId);

  const keySet =
    params.domain_keys && params.domain_keys.length > 0
      ? new Set(params.domain_keys)
      : null;

  const q = (params.q || '').trim().toLowerCase();
  const statusFilter = params.status ?? 'active';
  const minScore = params.min_score ? Number(params.min_score) : null;
  const maxScore = params.max_score ? Number(params.max_score) : null;

  const merged: DomainListItem[] = [];
  for (const raw of domainRows) {
    const d = { ...raw };
    const key = String(d.domain_key);
    if (keySet && !keySet.has(key)) continue;

    if (statusFilter && statusFilter !== 'all' && String(d.status) !== statusFilter) {
      continue;
    }

    const neighborhoods = safeJsonParse<string[]>(d.neighborhoods_json, []);
    const categories = safeJsonParse<string[]>(d.categories_json, []);
    const businessNames = safeJsonParse<string[]>(d.business_names_json, []);
    const languages = safeJsonParse<string[]>(d.detected_languages_json, []);

    if (
      params.neighborhood &&
      d.primary_neighborhood !== params.neighborhood &&
      !neighborhoods.includes(params.neighborhood)
    ) {
      continue;
    }
    if (
      params.category &&
      d.primary_category !== params.category &&
      !categories.includes(params.category)
    ) {
      continue;
    }
    if (
      params.cms &&
      String(d.cms_platform || '').toLowerCase() !== params.cms.toLowerCase()
    ) {
      continue;
    }
    if (params.hosting === 'custom' && !d.is_custom_domain) continue;
    if (params.hosting === 'builder' && Boolean(d.is_custom_domain)) continue;

    const sig = buildSignals(d);
    if (params.gap && !matchesGapFilter(sig.detected_gap_flags, params.gap)) {
      continue;
    }

    const rt = ratingsMap.get(key) || null;
    if (params.rated === 'rated' && !rt) continue;
    if (params.rated === 'unrated' && rt) continue;
    if (params.tier && (!rt || String(rt.lead_tier) !== params.tier)) continue;

    const overallScore = rt ? Number(rt.overall_score) : null;
    if (minScore !== null && !Number.isNaN(minScore)) {
      if (overallScore === null || overallScore < minScore) continue;
    }
    if (maxScore !== null && !Number.isNaN(maxScore)) {
      if (overallScore === null || overallScore > maxScore) continue;
    }

    const tr = triageMap.get(key) || defaultTriage(key);
    if (params.triage && tr.triage_status !== params.triage) continue;
    if (params.starred === 'true' && !tr.starred) continue;
    if (params.tag && !tr.tags.includes(params.tag.toLowerCase())) continue;

    const summary = rt ? String(rt.summary || '') : null;
    const businessType = rt ? String(rt.business_type || '') : null;

    if (q) {
      const haystack = [
        key,
        String(d.primary_name || ''),
        businessNames.join(' '),
        String(d.page_title || ''),
        summary || '',
        businessType || '',
        tr.notes,
        tr.tags.join(' '),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) continue;
    }

    merged.push({
      domain_key: key,
      canonical_url: String(d.canonical_url),
      registrable_domain: String(d.registrable_domain),
      is_custom_domain: Boolean(d.is_custom_domain),
      builder_platform: (d.builder_platform as string | null) ?? null,
      website_source: String(d.website_source),
      match_confidence: String(d.match_confidence),
      status: String(d.status),
      status_reason: (d.status_reason as string | null) ?? null,
      http_status: d.http_status !== null && d.http_status !== undefined ? Number(d.http_status) : null,
      uses_https: Boolean(d.uses_https),
      load_time_ms: d.load_time_ms !== null && d.load_time_ms !== undefined ? Number(d.load_time_ms) : null,
      cms_platform: (d.cms_platform as string | null) ?? null,
      has_viewport_meta: d.has_viewport_meta !== null && d.has_viewport_meta !== undefined ? Boolean(d.has_viewport_meta) : null,
      has_meta_description: d.has_meta_description !== null && d.has_meta_description !== undefined ? Boolean(d.has_meta_description) : null,
      has_og_tags: d.has_og_tags !== null && d.has_og_tags !== undefined ? Boolean(d.has_og_tags) : null,
      has_structured_data: d.has_structured_data !== null && d.has_structured_data !== undefined ? Boolean(d.has_structured_data) : null,
      detected_languages: languages,
      has_lang_switcher: d.has_lang_switcher !== null && d.has_lang_switcher !== undefined ? Boolean(d.has_lang_switcher) : null,
      copyright_year: d.copyright_year !== null && d.copyright_year !== undefined ? Number(d.copyright_year) : null,
      has_contact_form: d.has_contact_form !== null && d.has_contact_form !== undefined ? Boolean(d.has_contact_form) : null,
      booking_or_shop_widget: (d.booking_or_shop_widget as string | null) ?? null,
      page_title: (d.page_title as string | null) ?? null,
      primary_name: (d.primary_name as string | null) ?? null,
      business_names: businessNames,
      primary_category: (d.primary_category as string | null) ?? null,
      categories,
      primary_neighborhood: (d.primary_neighborhood as string | null) ?? null,
      neighborhoods,
      location_count: Number(d.location_count || 0),
      probed_at: (d.probed_at as string | null) ?? null,
      last_verified_at: (d.last_verified_at as string | null) ?? null,
      gap_flags: sig.detected_gap_flags,
      overall_score: overallScore,
      lead_tier: rt ? String(rt.lead_tier) : null,
      site_quality_score: rt ? Number(rt.site_quality_score) : null,
      sub_scores: rt
        ? {
            design_modernity: Number(rt.design_modernity_score),
            ux_mobile: Number(rt.ux_mobile_score),
            technical_seo: Number(rt.technical_seo_score),
            conversion_readiness: Number(rt.conversion_readiness_score),
          }
        : null,
      business_type: businessType,
      niche_tags: rt ? safeJsonParse<string[]>(rt.niche_tags_json, []) : [],
      summary,
      rating_model: rt ? String(rt.model) : null,
      rated_at: rt ? String(rt.rated_at) : null,
      triage_status: tr.triage_status,
      starred: tr.starred,
      notes: tr.notes,
      tags: tr.tags,
    });
  }

  const sortField = params.sort || 'overall_score';
  const dir = params.dir === 'asc' ? 1 : -1;

  merged.sort((a, b) => {
    const cmpNullableNum = (va: number | null, vb: number | null) => {
      if (va === null && vb === null) return 0;
      if (va === null) return 1; // NULLs always last
      if (vb === null) return -1;
      return (va - vb) * dir;
    };

    let c = 0;
    switch (sortField) {
      case 'overall_score':
        c = cmpNullableNum(a.overall_score, b.overall_score);
        if (c === 0) c = (a.site_quality_score ?? 999) - (b.site_quality_score ?? 999);
        break;
      case 'site_quality_score':
        c = cmpNullableNum(a.site_quality_score, b.site_quality_score);
        break;
      case 'load_time_ms':
        c = cmpNullableNum(a.load_time_ms, b.load_time_ms);
        break;
      case 'location_count':
        c = (a.location_count - b.location_count) * dir;
        break;
      case 'gap_count':
        c = (a.gap_flags.length - b.gap_flags.length) * dir;
        break;
      case 'primary_name':
        c = (a.primary_name || a.domain_key).localeCompare(b.primary_name || b.domain_key) * dir;
        break;
      case 'triage_status':
        c = a.triage_status.localeCompare(b.triage_status) * dir;
        break;
      case 'probed_at':
        c = (a.probed_at || '').localeCompare(b.probed_at || '') * dir;
        break;
      case 'domain_key':
      default:
        c = a.domain_key.localeCompare(b.domain_key) * dir;
        break;
    }

    if (c !== 0) return c;
    if (a.location_count !== b.location_count) return b.location_count - a.location_count;
    return a.domain_key.localeCompare(b.domain_key);
  });

  const total = merged.length;
  const start = (page - 1) * pageSize;
  const items = merged.slice(start, start + pageSize);

  return { total, page, page_size: pageSize, items };
}

export function getDomainDetail(
  db: DatabaseSync,
  stateDb: StateDb,
  dbId: string,
  domainKey: string
) {
  if (!hasTables(db, ['domains'])) return null;
  const row = db.prepare('SELECT * FROM domains WHERE domain_key = ?').get(domainKey);
  if (!row) return null;

  const d = { ...row };
  const signals: DomainSignals = buildSignals(d);

  const locations = hasTables(db, ['domain_places', 'places'])
    ? db
        .prepare(
          `SELECT p.place_id, p.osm_id, p.overture_id, p.name, p.neighborhood,
                  p.address, p.phone_norm, p.raw_category, p.bucket_category,
                  p.lat, p.lon, p.website_source, p.match_confidence
           FROM domain_places dp
           JOIN places p ON p.place_id = dp.place_id
           WHERE dp.domain_key = ?
           ORDER BY p.name ASC`
        )
        .all(domainKey)
        .map((r) => ({ ...r }))
    : [];

  const ratings = hasTables(db, ['ratings'])
    ? db
        .prepare('SELECT * FROM ratings WHERE domain_key = ? ORDER BY id DESC')
        .all(domainKey)
        .map((r) => ({
          id: Number(r.id),
          model: String(r.model),
          overall_score: Number(r.overall_score),
          lead_tier: String(r.lead_tier),
          site_quality_score: Number(r.site_quality_score),
          sub_scores: {
            design_modernity: Number(r.design_modernity_score),
            ux_mobile: Number(r.ux_mobile_score),
            technical_seo: Number(r.technical_seo_score),
            conversion_readiness: Number(r.conversion_readiness_score),
          },
          business_type: String(r.business_type),
          niche_tags: safeJsonParse<string[]>(r.niche_tags_json, []),
          issues: safeJsonParse<string[]>(r.issues_json, []),
          opportunities: safeJsonParse<string[]>(r.opportunities_json, []),
          summary: String(r.summary),
          rated_at: String(r.rated_at),
        }))
    : [];

  const ratingErrors = hasTables(db, ['rating_errors'])
    ? db
        .prepare('SELECT * FROM rating_errors WHERE domain_key = ? ORDER BY id DESC LIMIT 20')
        .all(domainKey)
        .map((r) => ({ ...r }))
    : [];

  const triage = stateDb.getDomainTriage(dbId, domainKey);

  return {
    domain: {
      domain_key: String(d.domain_key),
      canonical_url: String(d.canonical_url),
      seed_url: String(d.seed_url),
      registrable_domain: String(d.registrable_domain),
      is_custom_domain: Boolean(d.is_custom_domain),
      builder_platform: (d.builder_platform as string | null) ?? null,
      website_source: String(d.website_source),
      match_confidence: String(d.match_confidence),
      status: String(d.status),
      status_reason: (d.status_reason as string | null) ?? null,
      primary_name: (d.primary_name as string | null) ?? null,
      business_names: safeJsonParse<string[]>(d.business_names_json, []),
      primary_category: (d.primary_category as string | null) ?? null,
      categories: safeJsonParse<string[]>(d.categories_json, []),
      primary_neighborhood: (d.primary_neighborhood as string | null) ?? null,
      neighborhoods: safeJsonParse<string[]>(d.neighborhoods_json, []),
      location_count: Number(d.location_count || 0),
      page_title: (d.page_title as string | null) ?? null,
      meta_description: (d.meta_description as string | null) ?? null,
      html_bytes: d.html_bytes !== null && d.html_bytes !== undefined ? Number(d.html_bytes) : null,
      text_char_count: Number(d.text_char_count || 0),
      site_text_clean: (d.site_text_clean as string | null) ?? null,
      crawled_urls: safeJsonParse<string[]>(d.crawled_urls_json, []),
      probed_at: (d.probed_at as string | null) ?? null,
      first_seen_at: String(d.first_seen_at),
      last_verified_at: (d.last_verified_at as string | null) ?? null,
    },
    signals,
    locations,
    ratings,
    rating_errors: ratingErrors,
    triage,
  };
}

export function queryMapPoints(
  db: DatabaseSync,
  stateDb: StateDb,
  dbId: string,
  params: {
    neighborhood?: string;
    category?: string;
    tier?: string;
    website_state?: string;
    triage?: string;
    q?: string;
  }
) {
  if (!hasTables(db, ['places'])) return [];

  const rows = db
    .prepare(
      `SELECT p.place_id, p.name, p.neighborhood, p.address, p.lat, p.lon,
              p.raw_category, p.bucket_category, p.raw_website,
              dp.domain_key, d.canonical_url, d.status AS domain_status,
              d.cms_platform, d.is_custom_domain
       FROM places p
       LEFT JOIN domain_places dp ON dp.place_id = p.place_id
       LEFT JOIN domains d ON d.domain_key = dp.domain_key
       WHERE p.status = 'active' AND p.is_excluded = 0`
    )
    .all();

  const ratingsMap = getLatestRatingsMap(db);
  const triageMap = stateDb.getTriageMap(dbId);
  const q = (params.q || '').trim().toLowerCase();

  const points: Record<string, unknown>[] = [];
  for (const raw of rows) {
    const r = { ...raw };
    const domainKey = r.domain_key ? String(r.domain_key) : null;
    const rt = domainKey ? ratingsMap.get(domainKey) : null;
    const tr = domainKey ? triageMap.get(domainKey) : null;

    let websiteState = 'no_website';
    if (domainKey) {
      const ds = String(r.domain_status || 'pending');
      if (ds === 'active') {
        websiteState = rt ? 'active_rated' : 'active_unrated';
      } else if (ds === 'dead' || ds === 'parked') {
        websiteState = 'dead_or_parked';
      } else if (ds === 'redirected_social') {
        websiteState = 'social_redirect';
      } else if (ds === 'excluded_chain') {
        websiteState = 'excluded_chain';
      } else {
        websiteState = 'pending';
      }
    }

    if (params.neighborhood && String(r.neighborhood) !== params.neighborhood) continue;
    if (params.category && String(r.bucket_category) !== params.category) continue;
    if (params.website_state && websiteState !== params.website_state) continue;
    if (params.tier && (!rt || String(rt.lead_tier) !== params.tier)) continue;
    if (params.triage) {
      const st = tr?.triage_status || 'new';
      if (!domainKey || st !== params.triage) continue;
    }
    if (q) {
      const hay = `${r.name} ${r.address || ''} ${domainKey || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    points.push({
      place_id: String(r.place_id),
      name: String(r.name),
      neighborhood: String(r.neighborhood),
      address: (r.address as string | null) ?? null,
      lat: Number(r.lat),
      lon: Number(r.lon),
      raw_category: (r.raw_category as string | null) ?? null,
      bucket_category: String(r.bucket_category),
      domain_key: domainKey,
      canonical_url: (r.canonical_url as string | null) ?? null,
      domain_status: (r.domain_status as string | null) ?? null,
      cms_platform: (r.cms_platform as string | null) ?? null,
      is_custom_domain: r.is_custom_domain !== null && r.is_custom_domain !== undefined ? Boolean(r.is_custom_domain) : null,
      website_state: websiteState,
      overall_score: rt ? Number(rt.overall_score) : null,
      lead_tier: rt ? String(rt.lead_tier) : null,
      triage_status: tr?.triage_status || null,
      starred: tr?.starred || false,
    });
  }

  return points;
}

export function queryPlaces(
  db: DatabaseSync,
  params: {
    q?: string;
    neighborhood?: string;
    category?: string;
    website?: string;
    excluded?: string;
    source?: string;
    status?: string;
    page?: string;
    page_size?: string;
  }
) {
  const page = Math.max(1, Number(params.page || 1) || 1);
  const pageSize = Math.min(250, Math.max(1, Number(params.page_size || 50) || 50));

  if (!hasTables(db, ['places'])) {
    return {
      total: 0,
      page,
      page_size: pageSize,
      summary: { total: 0, active_included: 0, missing_website: 0, with_website: 0, excluded: 0 },
      items: [],
    };
  }

  const summaryRow = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 THEN 1 ELSE 0 END) AS active_included,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 AND (raw_website IS NULL OR raw_website = '') THEN 1 ELSE 0 END) AS missing_website,
        SUM(CASE WHEN status = 'active' AND is_excluded = 0 AND raw_website IS NOT NULL AND raw_website != '' THEN 1 ELSE 0 END) AS with_website,
        SUM(CASE WHEN is_excluded = 1 THEN 1 ELSE 0 END) AS excluded
       FROM places`
    )
    .get()!;

  const clauses: string[] = [];
  const sqlParams: (string | number)[] = [];

  if (params.neighborhood) {
    clauses.push('p.neighborhood = ?');
    sqlParams.push(params.neighborhood);
  }
  if (params.category) {
    clauses.push('p.bucket_category = ?');
    sqlParams.push(params.category);
  }
  if (params.excluded === 'included') {
    clauses.push('p.is_excluded = 0');
  } else if (params.excluded === 'excluded') {
    clauses.push('p.is_excluded = 1');
  }
  if (params.status && params.status !== 'all') {
    clauses.push('p.status = ?');
    sqlParams.push(params.status);
  }
  if (params.website === 'has') {
    clauses.push("p.raw_website IS NOT NULL AND p.raw_website != ''");
  } else if (params.website === 'missing') {
    clauses.push("(p.raw_website IS NULL OR p.raw_website = '')");
  }
  if (params.source === 'both') {
    clauses.push('p.osm_id IS NOT NULL AND p.overture_id IS NOT NULL');
  } else if (params.source === 'osm') {
    clauses.push('p.osm_id IS NOT NULL AND p.overture_id IS NULL');
  } else if (params.source === 'overture') {
    clauses.push('p.osm_id IS NULL AND p.overture_id IS NOT NULL');
  }
  if (params.q && params.q.trim()) {
    const like = `%${params.q.trim().toLowerCase()}%`;
    clauses.push(
      '(LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.address, \'\')) LIKE ? OR LOWER(COALESCE(p.raw_website, \'\')) LIKE ? OR LOWER(COALESCE(p.exclude_reason, \'\')) LIKE ?)'
    );
    sqlParams.push(like, like, like, like);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM places p ${whereSql}`)
    .get(...sqlParams)!;
  const total = Number(countRow.cnt || 0);

  const offset = (page - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT p.*, dp.domain_key, d.status AS domain_status
       FROM places p
       LEFT JOIN domain_places dp ON dp.place_id = p.place_id
       LEFT JOIN domains d ON d.domain_key = dp.domain_key
       ${whereSql}
       ORDER BY p.is_excluded ASC, p.name ASC
       LIMIT ? OFFSET ?`
    )
    .all(...sqlParams, pageSize, offset);

  return {
    total,
    page,
    page_size: pageSize,
    summary: {
      total: Number(summaryRow.total || 0),
      active_included: Number(summaryRow.active_included || 0),
      missing_website: Number(summaryRow.missing_website || 0),
      with_website: Number(summaryRow.with_website || 0),
      excluded: Number(summaryRow.excluded || 0),
    },
    items: rows.map((r) => ({
      ...r,
      is_excluded: Boolean(r.is_excluded),
    })),
  };
}

export function getRunsAndErrors(db: DatabaseSync) {
  const crawlRuns = hasTables(db, ['crawl_runs'])
    ? db
        .prepare('SELECT * FROM crawl_runs ORDER BY id DESC LIMIT 100')
        .all()
        .map((r) => ({ ...r, scope: safeJsonParse(r.scope_json, {}) }))
    : [];

  const rateRuns = hasTables(db, ['rate_runs'])
    ? db
        .prepare('SELECT * FROM rate_runs ORDER BY id DESC LIMIT 100')
        .all()
        .map((r) => ({ ...r, scope: safeJsonParse(r.scope_json, {}) }))
    : [];

  const ratingErrors = hasTables(db, ['rating_errors'])
    ? db
        .prepare('SELECT * FROM rating_errors ORDER BY id DESC LIMIT 200')
        .all()
        .map((r) => ({ ...r }))
    : [];

  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let totalCostUsd = 0;
  let totalCacheHits = 0;
  let totalRatedApi = 0;

  for (const rr of rateRuns) {
    promptTokens += Number((rr as Record<string, unknown>).prompt_tokens || 0);
    cachedTokens += Number((rr as Record<string, unknown>).cached_tokens || 0);
    completionTokens += Number((rr as Record<string, unknown>).completion_tokens || 0);
    totalCostUsd += Number((rr as Record<string, unknown>).estimated_cost_usd || 0);
    totalCacheHits += Number((rr as Record<string, unknown>).cache_hits || 0);
    totalRatedApi += Number((rr as Record<string, unknown>).rated_api || 0);
  }

  return {
    summary: {
      crawl_runs_count: crawlRuns.length,
      rate_runs_count: rateRuns.length,
      rating_errors_count: ratingErrors.length,
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      completion_tokens: completionTokens,
      total_cost_usd: Math.round(totalCostUsd * 10000) / 10000,
      total_cache_hits: totalCacheHits,
      total_rated_api: totalRatedApi,
    },
    crawl_runs: crawlRuns,
    rate_runs: rateRuns,
    rating_errors: ratingErrors,
  };
}
