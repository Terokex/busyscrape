import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { api } from '../api/client';
import { formatCategory } from '../components/Badges';
import type { FacetsResponse, PlacesResponse } from '../types';

export function PlacesView({
  dbId,
  facets,
  refreshToken,
  onOpenDomain,
}: {
  dbId: string;
  facets: FacetsResponse | null;
  refreshToken: number;
  onOpenDomain: (key: string) => void;
}) {
  const [data, setData] = useState<PlacesResponse | null>(null);
  const [q, setQ] = useState('');
  const [neighborhood, setNeighborhood] = useState('');
  const [category, setCategory] = useState('');
  const [website, setWebsite] = useState('');
  const [excluded, setExcluded] = useState('all');
  const [source, setSource] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    api
      .getPlaces(dbId, {
        q,
        neighborhood,
        category,
        website,
        excluded,
        source,
        page,
        page_size: 50,
      })
      .then(setData)
      .catch(() => {});
  }, [dbId, q, neighborhood, category, website, excluded, source, page, refreshToken]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  return (
    <div className="p-4 space-y-3">
      {data && (
        <div className="flex flex-wrap gap-2 text-xs">
          <Pill label="Total Places" value={data.summary.total} />
          <Pill label="Active B2C" value={data.summary.active_included} />
          <Pill label="With Website" value={data.summary.with_website} />
          <Pill label="Missing Website" value={data.summary.missing_website} highlight />
          <Pill label="Excluded" value={data.summary.excluded} />
        </div>
      )}

      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 flex flex-wrap items-center gap-2 text-xs">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            value={q}
            onChange={(e) => {
              setPage(1);
              setQ(e.target.value);
            }}
            placeholder="Search place name, address, website, exclusion reason..."
            className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs"
          />
        </div>
        <select
          value={neighborhood}
          onChange={(e) => {
            setPage(1);
            setNeighborhood(e.target.value);
          }}
          className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
        >
          <option value="">Neighborhood: All</option>
          {(facets?.neighborhoods || []).map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <select
          value={category}
          onChange={(e) => {
            setPage(1);
            setCategory(e.target.value);
          }}
          className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
        >
          <option value="">Category: All</option>
          {(facets?.categories || []).map((c) => (
            <option key={c} value={c}>{formatCategory(c)}</option>
          ))}
        </select>
        <select
          value={website}
          onChange={(e) => {
            setPage(1);
            setWebsite(e.target.value);
          }}
          className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
        >
          <option value="">Website: All</option>
          <option value="missing">Missing website</option>
          <option value="has">Has website</option>
        </select>
        <select
          value={excluded}
          onChange={(e) => {
            setPage(1);
            setExcluded(e.target.value);
          }}
          className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
        >
          <option value="all">Filter: All</option>
          <option value="included">Included B2C only</option>
          <option value="excluded">Excluded only</option>
        </select>
        <select
          value={source}
          onChange={(e) => {
            setPage(1);
            setSource(e.target.value);
          }}
          className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
        >
          <option value="">Source: All</option>
          <option value="both">OSM + Overture</option>
          <option value="osm">OSM only</option>
          <option value="overture">Overture only</option>
        </select>
      </div>

      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/90 text-[11px] font-semibold text-slate-500 uppercase">
                <th className="py-2 px-3">Place</th>
                <th className="py-2 px-2">Neighborhood / Address</th>
                <th className="py-2 px-2">Category</th>
                <th className="py-2 px-2">Sources</th>
                <th className="py-2 px-2">Website / Domain</th>
                <th className="py-2 px-3">Filter Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {!data || data.items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    No places found.
                  </td>
                </tr>
              ) : (
                data.items.map((p) => (
                  <tr key={p.place_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2 px-3">
                      <div className="font-medium">{p.name}</div>
                      <div className="font-mono text-[10px] text-slate-400">{p.place_id}</div>
                    </td>
                    <td className="py-2 px-2">
                      <div>{p.neighborhood}</div>
                      <div className="text-[11px] text-slate-400">{p.address || '—'}</div>
                    </td>
                    <td className="py-2 px-2">
                      <div>{formatCategory(p.bucket_category)}</div>
                      <div className="font-mono text-[10px] text-slate-400">{p.raw_category || ''}</div>
                    </td>
                    <td className="py-2 px-2 font-mono text-[11px]">
                      {p.osm_id && p.overture_id
                        ? 'OSM + Overture'
                        : p.osm_id
                          ? 'OSM'
                          : 'Overture'}
                    </td>
                    <td className="py-2 px-2">
                      {p.domain_key ? (
                        <button
                          onClick={() => onOpenDomain(p.domain_key!)}
                          className="font-mono text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                        >
                          {p.domain_key}
                        </button>
                      ) : (
                        <span className="text-slate-400 italic">None</span>
                      )}
                    </td>
                    <td className="py-2 px-3">
                      {p.is_excluded ? (
                        <span className="inline-flex rounded px-1.5 py-0.5 text-[10px] font-mono bg-amber-50 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-200 dark:border-amber-800/50">
                          {p.exclude_reason || 'excluded'}
                        </span>
                      ) : (
                        <span className="inline-flex rounded px-1.5 py-0.5 text-[10px] bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                          included
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {data && (
          <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <div>Total: {data.total} places</div>
            <div className="flex items-center gap-2">
              <button
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="font-mono">
                {page} / {totalPages}
              </span>
              <button
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="p-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Pill({
  label,
  value,
  highlight = false,
}: {
  label: string;
  value: number;
  highlight?: boolean;
}) {
  return (
    <div
      className={`rounded-md border px-2.5 py-1 flex items-center gap-2 ${
        highlight
          ? 'border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-200'
          : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
      }`}
    >
      <span className="text-slate-500 dark:text-slate-400">{label}</span>
      <span className="font-mono font-semibold">{value}</span>
    </div>
  );
}
