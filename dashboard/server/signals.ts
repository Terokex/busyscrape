export const TRIAGE_STATUSES = [
  'new',
  'shortlisted',
  'contacted',
  'replied',
  'won',
  'ignored',
] as const;

export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

export const LEAD_TIERS = [
  'hot_lead',
  'good_lead',
  'moderate',
  'low_priority',
  'skip',
] as const;

export type LeadTier = (typeof LEAD_TIERS)[number];

export const CANONICAL_GAP_FLAGS = [
  'no_https',
  'missing_viewport_meta',
  'builder_subdomain',
  'missing_meta_description',
  'missing_og_tags',
  'no_structured_data',
  'missing_h1',
  'poor_image_alt_coverage',
  'outdated_copyright',
  'single_language_only',
  'no_form_or_booking_widget',
  'slow_initial_load',
] as const;

export interface DomainSignals {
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
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function buildSignals(domainRow: Record<string, unknown>): DomainSignals {
  const currentYear = new Date().getUTCFullYear();
  const langs = safeJsonParse<string[]>(domainRow.detected_languages_json, []);
  const neighborhoods = safeJsonParse<string[]>(domainRow.neighborhoods_json, []);
  const categories = safeJsonParse<string[]>(domainRow.categories_json, []);
  const imgCount = Number(domainRow.img_count || 0);
  const imgMissing = Number(domainRow.img_missing_alt_count || 0);
  const altMissingPct =
    imgCount > 0 ? Math.round((imgMissing / imgCount) * 1000) / 10 : 0;
  const copyrightYr =
    domainRow.copyright_year !== null && domainRow.copyright_year !== undefined
      ? Number(domainRow.copyright_year)
      : null;
  const loadMs =
    domainRow.load_time_ms !== null && domainRow.load_time_ms !== undefined
      ? Number(domainRow.load_time_ms)
      : null;

  const gapFlags: string[] = [];
  if (!domainRow.uses_https) {
    gapFlags.push('no_https');
  }
  if (domainRow.has_viewport_meta === 0) {
    gapFlags.push('missing_viewport_meta');
  }
  if (!domainRow.is_custom_domain) {
    gapFlags.push('builder_subdomain');
  }
  if (domainRow.has_meta_description === 0) {
    gapFlags.push('missing_meta_description');
  }
  if (domainRow.has_og_tags === 0) {
    gapFlags.push('missing_og_tags');
  }
  if (domainRow.has_structured_data === 0) {
    gapFlags.push('no_structured_data');
  }
  if (Number(domainRow.h1_count || 0) === 0 && domainRow.status === 'active') {
    gapFlags.push('missing_h1');
  }
  if (imgCount >= 3 && altMissingPct >= 50.0) {
    gapFlags.push('poor_image_alt_coverage');
  }
  if (copyrightYr !== null && copyrightYr <= currentYear - 3) {
    gapFlags.push(`outdated_copyright_${copyrightYr}`);
  }
  if (
    domainRow.status === 'active' &&
    langs.length <= 1 &&
    !domainRow.has_lang_switcher
  ) {
    gapFlags.push('single_language_only');
  }
  const widget =
    typeof domainRow.booking_or_shop_widget === 'string'
      ? domainRow.booking_or_shop_widget
      : null;
  if (
    domainRow.status === 'active' &&
    !domainRow.has_contact_form &&
    (widget === null || widget === 'none' || widget === '')
  ) {
    gapFlags.push('no_form_or_booking_widget');
  }
  if (loadMs !== null && loadMs >= 2500) {
    gapFlags.push('slow_initial_load');
  }

  return {
    technical_health: {
      uses_https: Boolean(domainRow.uses_https),
      http_status:
        domainRow.http_status !== null && domainRow.http_status !== undefined
          ? Number(domainRow.http_status)
          : null,
      load_time_ms: loadMs,
      cms_platform: (domainRow.cms_platform as string) || 'Unknown',
      is_custom_domain: Boolean(domainRow.is_custom_domain),
      builder_platform: (domainRow.builder_platform as string | null) ?? null,
    },
    ux_mobile: {
      has_viewport_meta: Boolean(domainRow.has_viewport_meta),
      has_favicon: Boolean(domainRow.has_favicon),
      h1_count:
        domainRow.h1_count !== null && domainRow.h1_count !== undefined
          ? Number(domainRow.h1_count)
          : null,
      img_count: imgCount,
      img_missing_alt_pct: altMissingPct,
      copyright_year: copyrightYr,
    },
    seo_metadata: {
      has_meta_description: Boolean(domainRow.has_meta_description),
      has_og_tags: Boolean(domainRow.has_og_tags),
      has_structured_data: Boolean(domainRow.has_structured_data),
      detected_languages: langs,
      has_lang_switcher: Boolean(domainRow.has_lang_switcher),
    },
    conversion: {
      has_contact_form: Boolean(domainRow.has_contact_form),
      booking_or_shop_widget: widget || 'none',
      pages_crawled_count: Number(domainRow.pages_crawled_count || 0),
    },
    local_footprint: {
      location_count: Number(domainRow.location_count || 0),
      neighborhoods,
      categories,
    },
    detected_gap_flags: gapFlags,
  };
}

export function normalizeGapKey(flag: string): string {
  return flag.startsWith('outdated_copyright_') ? 'outdated_copyright' : flag;
}

export function matchesGapFilter(flags: string[], gapFilter: string): boolean {
  if (!gapFilter) return true;
  if (gapFilter === 'outdated_copyright') {
    return flags.some((f) => f.startsWith('outdated_copyright_'));
  }
  return flags.includes(gapFilter);
}
