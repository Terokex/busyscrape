export type TabId = 'leads' | 'overview' | 'map' | 'places' | 'runs';

export type ThemePref = 'system' | 'light' | 'dark';

export interface DbEntry {
  id: string;
  label: string;
  path: string;
  exists: boolean;
  isDefault: boolean;
  sizeBytes: number;
  updatedAt: string | null;
}

export interface FreshnessInfo {
  db_id: string;
  exists: boolean;
  signature: string;
  updated_at: string | null;
}

export interface FacetsResponse {
  db_id: string;
  exists: boolean;
  neighborhoods: string[];
  categories: string[];
  cms_platforms: string[];
  statuses: string[];
  lead_tiers: string[];
  triage_statuses: string[];
  models: string[];
  gap_flags: string[];
  tags: string[];
}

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

export interface DomainsResponse {
  db_id: string;
  exists: boolean;
  total: number;
  page: number;
  page_size: number;
  items: DomainListItem[];
}

export interface DomainFilterState {
  q: string;
  neighborhood: string;
  category: string;
  cms: string;
  hosting: string;
  status: string;
  tier: string;
  rated: string;
  triage: string;
  starred: string;
  tag: string;
  gap: string;
  model: string;
  min_score: string;
  max_score: string;
  sort: string;
  dir: 'asc' | 'desc';
}

export const DEFAULT_DOMAIN_FILTERS: DomainFilterState = {
  q: '',
  neighborhood: '',
  category: '',
  cms: '',
  hosting: 'all',
  status: 'active',
  tier: '',
  rated: 'all',
  triage: '',
  starred: '',
  tag: '',
  gap: '',
  model: '',
  min_score: '',
  max_score: '',
  sort: 'overall_score',
  dir: 'desc',
};

export interface SavedPreset {
  id: number;
  name: string;
  filters: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export interface DomainDetailResponse {
  domain: {
    domain_key: string;
    canonical_url: string;
    seed_url: string;
    registrable_domain: string;
    is_custom_domain: boolean;
    builder_platform: string | null;
    website_source: string;
    match_confidence: string;
    status: string;
    status_reason: string | null;
    primary_name: string | null;
    business_names: string[];
    primary_category: string | null;
    categories: string[];
    primary_neighborhood: string | null;
    neighborhoods: string[];
    location_count: number;
    page_title: string | null;
    meta_description: string | null;
    html_bytes: number | null;
    text_char_count: number;
    site_text_clean: string | null;
    crawled_urls: string[];
    probed_at: string | null;
    first_seen_at: string;
    last_verified_at: string | null;
  };
  signals: {
    technical_health: {
      uses_https: boolean;
      http_status: number | null;
      load_time_ms: number | null;
      cms_platform: string;
      is_custom_domain: boolean;
      builder_platform: string | null;
    };
    ux_mobile: {
      has_viewport_meta: boolean;
      has_favicon: boolean;
      h1_count: number | null;
      img_count: number;
      img_missing_alt_pct: number;
      copyright_year: number | null;
    };
    seo_metadata: {
      has_meta_description: boolean;
      has_og_tags: boolean;
      has_structured_data: boolean;
      detected_languages: string[];
      has_lang_switcher: boolean;
    };
    conversion: {
      has_contact_form: boolean;
      booking_or_shop_widget: string;
      pages_crawled_count: number;
    };
    local_footprint: {
      location_count: number;
      neighborhoods: string[];
      categories: string[];
    };
    detected_gap_flags: string[];
  };
  locations: Array<{
    place_id: string;
    osm_id: string | null;
    overture_id: string | null;
    name: string;
    neighborhood: string;
    address: string | null;
    raw_category: string | null;
    bucket_category: string;
    lat: number;
    lon: number;
  }>;
  ratings: Array<{
    id: number;
    model: string;
    overall_score: number;
    lead_tier: string;
    site_quality_score: number;
    sub_scores: {
      design_modernity: number;
      ux_mobile: number;
      technical_seo: number;
      conversion_readiness: number;
    };
    business_type: string;
    niche_tags: string[];
    issues: string[];
    opportunities: string[];
    summary: string;
    rated_at: string;
  }>;
  rating_errors: Array<{
    id: number;
    model: string;
    error_message: string;
    raw_response: string | null;
    occurred_at: string;
  }>;
  triage: {
    domain_key: string;
    triage_status: string;
    starred: boolean;
    notes: string;
    tags: string[];
    updated_at: string | null;
  };
}

export interface OverviewResponse {
  db_id: string;
  exists: boolean;
  empty: boolean;
  places: {
    total: number;
    active_included: number;
    excluded: number;
    with_website: number;
    missing_website: number;
  };
  domains: {
    total: number;
    active: number;
    pending: number;
    dead: number;
    parked: number;
    redirected_social: number;
    excluded_chain: number;
    custom_domains: number;
    builder_domains: number;
  };
  rated_domains: number;
  hot_leads: number;
  good_leads: number;
  triage_funnel: Array<{ status: string; count: number }>;
  by_neighborhood: Array<{ neighborhood: string; count: number }>;
  by_category: Array<{ category: string; count: number }>;
  by_cms: Array<{ cms: string; count: number }>;
  by_lead_tier: Array<{ tier: string; count: number }>;
  score_histogram: Array<{ label: string; min: number; max: number; count: number }>;
  top_gap_flags: Array<{ flag: string; count: number }>;
}

export interface MapPoint {
  place_id: string;
  name: string;
  neighborhood: string;
  address: string | null;
  lat: number;
  lon: number;
  raw_category: string | null;
  bucket_category: string;
  domain_key: string | null;
  canonical_url: string | null;
  domain_status: string | null;
  cms_platform: string | null;
  is_custom_domain: boolean | null;
  website_state: string;
  overall_score: number | null;
  lead_tier: string | null;
  triage_status: string | null;
  starred: boolean;
}

export interface PlaceRow {
  place_id: string;
  osm_id: string | null;
  overture_id: string | null;
  name: string;
  neighborhood: string;
  address: string | null;
  phone_norm: string | null;
  lat: number;
  lon: number;
  raw_category: string | null;
  bucket_category: string;
  brand_name: string | null;
  raw_website: string | null;
  website_source: string | null;
  match_confidence: string | null;
  is_excluded: boolean;
  exclude_reason: string | null;
  status: string;
  domain_key: string | null;
  domain_status: string | null;
}

export interface PlacesResponse {
  db_id: string;
  exists: boolean;
  total: number;
  page: number;
  page_size: number;
  summary: {
    total: number;
    active_included: number;
    missing_website: number;
    with_website: number;
    excluded: number;
  };
  items: PlaceRow[];
}

export interface RunsResponse {
  db_id: string;
  exists: boolean;
  summary: {
    crawl_runs_count: number;
    rate_runs_count: number;
    rating_errors_count: number;
    prompt_tokens: number;
    cached_tokens: number;
    completion_tokens: number;
    total_cost_usd: number;
    total_cache_hits: number;
    total_rated_api: number;
  };
  crawl_runs: Array<{
    id: number;
    started_at: string;
    finished_at: string | null;
    status: string;
    places_osm: number;
    places_overture: number;
    places_merged: number;
    places_excluded: number;
    domains_linked: number;
    scope: Record<string, unknown>;
  }>;
  rate_runs: Array<{
    id: number;
    started_at: string;
    finished_at: string | null;
    model: string;
    status: string;
    total_candidates: number;
    cache_hits: number;
    rated_api: number;
    errors: number;
    batches_sent: number;
    api_requests: number;
    fallback_requests: number;
    prompt_tokens: number;
    cached_tokens: number;
    completion_tokens: number;
    estimated_cost_usd: number | null;
  }>;
  rating_errors: Array<{
    id: number;
    run_id: number | null;
    domain_key: string;
    model: string;
    error_message: string;
    raw_response: string | null;
    occurred_at: string;
  }>;
}
