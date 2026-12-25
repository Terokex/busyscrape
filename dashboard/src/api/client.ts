import type {
  DbEntry,
  DomainDetailResponse,
  DomainFilterState,
  DomainsResponse,
  FacetsResponse,
  FreshnessInfo,
  MapPoint,
  OverviewResponse,
  PlacesResponse,
  RunsResponse,
  SavedPreset,
} from '../types';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}

export const api = {
  listDatabases: () => fetchJson<{ databases: DbEntry[] }>('/api/databases'),

  getFreshness: (dbId: string) =>
    fetchJson<FreshnessInfo>(`/api/meta/freshness${buildQuery({ db: dbId })}`),

  getFacets: (dbId: string) =>
    fetchJson<FacetsResponse>(`/api/meta/facets${buildQuery({ db: dbId })}`),

  getGeoZones: (dbId: string) =>
    fetchJson<{
      geojson: GeoJSON.FeatureCollection;
      counts: { domainCounts: Record<string, number>; placeCounts: Record<string, number> };
    }>(`/api/geo/zones${buildQuery({ db: dbId })}`),

  getOverview: (dbId: string) =>
    fetchJson<OverviewResponse>(`/api/overview${buildQuery({ db: dbId })}`),

  getDomains: (
    dbId: string,
    filters: DomainFilterState,
    page: number,
    pageSize: number
  ) =>
    fetchJson<DomainsResponse>(
      `/api/domains${buildQuery({
        db: dbId,
        ...filters,
        page,
        page_size: pageSize,
      })}`
    ),

  buildExportUrl: (
    dbId: string,
    filters: DomainFilterState,
    format: 'csv' | 'json',
    domainKeys?: string[]
  ) =>
    `/api/domains/export${buildQuery({
      db: dbId,
      ...filters,
      format,
      domain_keys: domainKeys && domainKeys.length > 0 ? domainKeys.join(',') : undefined,
    })}`,

  getDomainDetail: (dbId: string, domainKey: string) =>
    fetchJson<DomainDetailResponse>(
      `/api/domain${buildQuery({ db: dbId, key: domainKey })}`
    ),

  patchTriage: (
    dbId: string,
    domainKey: string,
    patch: {
      triage_status?: string;
      starred?: boolean;
      notes?: string;
      tags?: string[];
    }
  ) =>
    fetchJson<{ triage: DomainDetailResponse['triage'] }>(
      `/api/triage${buildQuery({ db: dbId, key: domainKey })}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }
    ),

  bulkTriage: (
    dbId: string,
    body: {
      domain_keys: string[];
      triage_status?: string;
      starred?: boolean;
      add_tag?: string;
      remove_tag?: string;
    }
  ) =>
    fetchJson<{ updated: number }>(
      `/api/triage/bulk${buildQuery({ db: dbId })}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    ),

  listPresets: (dbId: string) =>
    fetchJson<{ presets: SavedPreset[] }>(`/api/presets${buildQuery({ db: dbId })}`),

  savePreset: (dbId: string, name: string, filters: DomainFilterState) =>
    fetchJson<{ preset: SavedPreset }>(`/api/presets${buildQuery({ db: dbId })}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, filters }),
    }),

  deletePreset: (dbId: string, id: number) =>
    fetchJson<{ deleted: boolean }>(
      `/api/presets/${id}${buildQuery({ db: dbId })}`,
      { method: 'DELETE' }
    ),

  getMapPoints: (
    dbId: string,
    filters: {
      neighborhood?: string;
      category?: string;
      tier?: string;
      website_state?: string;
      triage?: string;
      q?: string;
    }
  ) =>
    fetchJson<{ db_id: string; exists: boolean; points: MapPoint[] }>(
      `/api/map/points${buildQuery({ db: dbId, ...filters })}`
    ),

  getPlaces: (
    dbId: string,
    params: {
      q?: string;
      neighborhood?: string;
      category?: string;
      website?: string;
      excluded?: string;
      source?: string;
      status?: string;
      page: number;
      page_size: number;
    }
  ) =>
    fetchJson<PlacesResponse>(
      `/api/places${buildQuery({ db: dbId, ...params })}`
    ),

  getRuns: (dbId: string) =>
    fetchJson<RunsResponse>(`/api/runs${buildQuery({ db: dbId })}`),
};
