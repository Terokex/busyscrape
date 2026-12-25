import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { RunsResponse } from '../types';

export function RunsView({
  dbId,
  refreshToken,
  onOpenDomain,
}: {
  dbId: string;
  refreshToken: number;
  onOpenDomain: (key: string) => void;
}) {
  const [data, setData] = useState<RunsResponse | null>(null);
  const [expandedErr, setExpandedErr] = useState<number | null>(null);

  useEffect(() => {
    api.getRuns(dbId).then(setData);
  }, [dbId, refreshToken]);

  if (!data) return <div className="p-6 text-sm text-slate-500">Loading pipeline runs...</div>;

  const s = data.summary;
  const cachePct =
    s.prompt_tokens > 0 ? Math.round((s.cached_tokens / s.prompt_tokens) * 100) : 0;

  return (
    <div className="p-4 space-y-5 max-w-7xl mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatBox label="Crawl Runs" value={s.crawl_runs_count} />
        <StatBox label="Rate Runs" value={s.rate_runs_count} />
        <StatBox
          label="Prompt / Cached"
          value={s.prompt_tokens.toLocaleString()}
          sub={`${cachePct}% cached (${s.completion_tokens.toLocaleString()} out)`}
        />
        <StatBox label="Est. LLM Cost" value={`$${s.total_cost_usd.toFixed(4)}`} />
        <StatBox label="Rating Errors" value={s.rating_errors_count} />
      </div>

      {/* Rate Runs */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold uppercase tracking-wider text-slate-500">
          LLM Rate Runs ({data.rate_runs.length})
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 text-[11px] text-slate-500 uppercase">
                <th className="py-2 px-3">ID</th>
                <th className="py-2 px-2">Started</th>
                <th className="py-2 px-2">Model</th>
                <th className="py-2 px-2">Status</th>
                <th className="py-2 px-2">Candidates</th>
                <th className="py-2 px-2">Rated / Cache</th>
                <th className="py-2 px-2">Errors</th>
                <th className="py-2 px-2">Tokens (In/Out)</th>
                <th className="py-2 px-3">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.rate_runs.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-6 text-center text-slate-400">
                    No rate runs recorded
                  </td>
                </tr>
              ) : (
                data.rate_runs.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 px-3 font-mono">#{r.id}</td>
                    <td className="py-2 px-2 font-mono text-[11px]">{r.started_at.slice(0, 19).replace('T', ' ')}</td>
                    <td className="py-2 px-2 font-mono">{r.model}</td>
                    <td className="py-2 px-2">{r.status}</td>
                    <td className="py-2 px-2 font-mono">{r.total_candidates}</td>
                    <td className="py-2 px-2 font-mono">
                      {r.rated_api} / {r.cache_hits}
                    </td>
                    <td className="py-2 px-2 font-mono">{r.errors}</td>
                    <td className="py-2 px-2 font-mono text-[11px]">
                      {r.prompt_tokens.toLocaleString()} / {r.completion_tokens.toLocaleString()}
                    </td>
                    <td className="py-2 px-3 font-mono">
                      {r.estimated_cost_usd !== null ? `$${r.estimated_cost_usd.toFixed(4)}` : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Crawl Runs */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold uppercase tracking-wider text-slate-500">
          Ingest Crawl Runs ({data.crawl_runs.length})
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 text-[11px] text-slate-500 uppercase">
                <th className="py-2 px-3">ID</th>
                <th className="py-2 px-2">Started</th>
                <th className="py-2 px-2">Status</th>
                <th className="py-2 px-2">OSM</th>
                <th className="py-2 px-2">Overture</th>
                <th className="py-2 px-2">Merged</th>
                <th className="py-2 px-2">Excluded</th>
                <th className="py-2 px-3">Domains Linked</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.crawl_runs.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-slate-400">
                    No crawl runs recorded
                  </td>
                </tr>
              ) : (
                data.crawl_runs.map((c) => (
                  <tr key={c.id}>
                    <td className="py-2 px-3 font-mono">#{c.id}</td>
                    <td className="py-2 px-2 font-mono text-[11px]">{c.started_at.slice(0, 19).replace('T', ' ')}</td>
                    <td className="py-2 px-2">{c.status}</td>
                    <td className="py-2 px-2 font-mono">{c.places_osm}</td>
                    <td className="py-2 px-2 font-mono">{c.places_overture}</td>
                    <td className="py-2 px-2 font-mono">{c.places_merged}</td>
                    <td className="py-2 px-2 font-mono">{c.places_excluded}</td>
                    <td className="py-2 px-3 font-mono">{c.domains_linked}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Rating Errors */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold uppercase tracking-wider text-slate-500">
          Rating Errors ({data.rating_errors.length})
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {data.rating_errors.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-400">No rating errors recorded</div>
          ) : (
            data.rating_errors.map((err) => (
              <div key={err.id} className="p-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => onOpenDomain(err.domain_key)}
                      className="font-mono text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      {err.domain_key}
                    </button>
                    <span className="font-mono text-[11px] text-slate-400">{err.model}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-400 font-mono">{err.occurred_at.slice(0, 19)}</span>
                    {err.raw_response && (
                      <button
                        onClick={() => setExpandedErr(expandedErr === err.id ? null : err.id)}
                        className="text-[11px] text-indigo-600 dark:text-indigo-400 underline cursor-pointer"
                      >
                        {expandedErr === err.id ? 'Hide raw' : 'View raw'}
                      </button>
                    )}
                  </div>
                </div>
                <div className="text-rose-600 dark:text-rose-400">{err.error_message}</div>
                {expandedErr === err.id && err.raw_response && (
                  <pre className="mt-1 p-2 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] overflow-x-auto">
                    {err.raw_response}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function StatBox({
  label,
  value,
  sub,
}: {
  label: string;
  value: string | number;
  sub?: string;
}) {
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
      <div className="text-[11px] text-slate-500 uppercase">{label}</div>
      <div className="mt-1 text-xl font-bold font-mono">{value}</div>
      {sub && <div className="text-[11px] text-slate-400 truncate mt-0.5">{sub}</div>}
    </div>
  );
}
