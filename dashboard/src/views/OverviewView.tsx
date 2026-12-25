import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { formatCategory } from '../components/Badges';
import {
  DEFAULT_DOMAIN_FILTERS,
  type DomainFilterState,
  type OverviewResponse,
} from '../types';

export function OverviewView({
  dbId,
  refreshToken,
  onDrillDown,
}: {
  dbId: string;
  refreshToken: number;
  onDrillDown: (patch: Partial<DomainFilterState>) => void;
}) {
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setLoading(true);
    api
      .getOverview(dbId)
      .then(setData)
      .finally(() => setLoading(false));
  }, [dbId, refreshToken]);

  if (loading && !data) {
    return <div className="p-6 text-sm text-slate-500">Loading overview analytics...</div>;
  }
  if (!data) return null;

  const ratedPct =
    data.domains.active > 0
      ? Math.round((data.rated_domains / data.domains.active) * 100)
      : 0;

  return (
    <div className="p-4 space-y-4 max-w-7xl mx-auto">
      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <KpiCard
          title="Riga Places"
          value={data.places.active_included}
          sub={`${data.places.missing_website} missing URL • ${data.places.excluded} excluded`}
        />
        <KpiCard
          title="Active Websites"
          value={data.domains.active}
          sub={`${data.domains.custom_domains} custom • ${data.domains.builder_domains} builder`}
          onClick={() => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, status: 'active' })}
        />
        <KpiCard
          title="Rated Coverage"
          value={`${data.rated_domains} (${ratedPct}%)`}
          sub={`${data.domains.pending} pending • ${data.domains.dead} dead`}
          onClick={() => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, rated: 'rated' })}
        />
        <KpiCard
          title="Hot & Good Leads"
          value={data.hot_leads + data.good_leads}
          sub={`${data.hot_leads} hot • ${data.good_leads} good`}
          accent="rose"
          onClick={() => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, tier: 'hot_lead' })}
        />
        <KpiCard
          title="Outreach Active"
          value={
            data.triage_funnel
              .filter((f) => ['shortlisted', 'contacted', 'replied', 'won'].includes(f.status))
              .reduce((acc, f) => acc + f.count, 0)
          }
          sub={data.triage_funnel
            .filter((f) => f.count > 0 && f.status !== 'new')
            .map((f) => `${f.status}: ${f.count}`)
            .join(' • ') || 'Start triaging leads'}
          accent="indigo"
        />
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <BarCard
          title="Active Domains by Neighborhood"
          items={data.by_neighborhood.map((r) => ({
            label: r.neighborhood,
            value: r.count,
            onClick: () => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, neighborhood: r.neighborhood }),
          }))}
          barClass="bg-indigo-500"
        />
        <BarCard
          title="Active Domains by Category"
          items={data.by_category.map((r) => ({
            label: formatCategory(r.category),
            value: r.count,
            onClick: () => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, category: r.category }),
          }))}
          barClass="bg-sky-500"
        />
        <BarCard
          title="Lead Tier Distribution"
          items={data.by_lead_tier.map((r) => ({
            label: r.tier.replace(/_/g, ' '),
            value: r.count,
            onClick: () => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, tier: r.tier }),
          }))}
          barClass="bg-rose-500"
        />
        <BarCard
          title="Top CMS & Builders"
          items={data.by_cms.slice(0, 8).map((r) => ({
            label: r.cms,
            value: r.count,
            onClick: () => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, cms: r.cms }),
          }))}
          barClass="bg-emerald-500"
        />
        <BarCard
          title="Most Common Gap Flags"
          items={data.top_gap_flags.map((r) => ({
            label: r.flag,
            value: r.count,
            mono: true,
            onClick: () => onDrillDown({ ...DEFAULT_DOMAIN_FILTERS, gap: r.flag }),
          }))}
          barClass="bg-amber-500"
        />
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
            Lead Score Histogram (1–100)
          </h3>
          <div className="h-44 flex items-end gap-1.5 pt-4">
            {(() => {
              const max = Math.max(1, ...data.score_histogram.map((b) => b.count));
              return data.score_histogram.map((b) => (
                <button
                  key={b.label}
                  onClick={() =>
                    onDrillDown({
                      ...DEFAULT_DOMAIN_FILTERS,
                      min_score: String(b.min),
                      max_score: String(b.max),
                    })
                  }
                  className="flex-1 flex flex-col items-center gap-1 group cursor-pointer h-full justify-end"
                  title={`${b.label}: ${b.count} domains`}
                >
                  <span className="text-[10px] font-mono text-slate-500 opacity-0 group-hover:opacity-100">
                    {b.count}
                  </span>
                  <div
                    className="w-full rounded-t bg-indigo-500/80 group-hover:bg-indigo-500 transition-all"
                    style={{ height: `${Math.max(b.count > 0 ? 6 : 0, (b.count / max) * 100)}%` }}
                  />
                  <span className="text-[9px] font-mono text-slate-400">{b.min}</span>
                </button>
              ));
            })()}
          </div>
        </div>
      </div>
    </div>
  );
}

function KpiCard({
  title,
  value,
  sub,
  accent,
  onClick,
}: {
  title: string;
  value: string | number;
  sub: string;
  accent?: 'rose' | 'indigo';
  onClick?: () => void;
}) {
  const numCls =
    accent === 'rose'
      ? 'text-rose-600 dark:text-rose-400'
      : accent === 'indigo'
        ? 'text-indigo-600 dark:text-indigo-400'
        : 'text-slate-900 dark:text-slate-100';
  return (
    <div
      onClick={onClick}
      className={`rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 ${
        onClick ? 'cursor-pointer hover:border-indigo-400 dark:hover:border-indigo-600 transition-colors' : ''
      }`}
    >
      <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">{title}</div>
      <div className={`mt-1 text-2xl font-bold font-mono ${numCls}`}>{value}</div>
      <div className="mt-1 text-[11px] text-slate-400 truncate">{sub}</div>
    </div>
  );
}

function BarCard({
  title,
  items,
  barClass,
}: {
  title: string;
  items: Array<{ label: string; value: number; mono?: boolean; onClick?: () => void }>;
  barClass: string;
}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2.5">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{title}</h3>
      {items.length === 0 ? (
        <div className="text-xs text-slate-400 py-4">No data available</div>
      ) : (
        <div className="space-y-1.5">
          {items.map((it) => (
            <button
              key={it.label}
              onClick={it.onClick}
              className="w-full text-left group cursor-pointer"
            >
              <div className="flex items-center justify-between text-xs mb-0.5">
                <span className={`truncate group-hover:text-indigo-600 dark:group-hover:text-indigo-400 ${it.mono ? 'font-mono text-[11px]' : ''}`}>
                  {it.label}
                </span>
                <span className="font-mono text-slate-500 ml-2">{it.value}</span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full ${barClass} opacity-85 group-hover:opacity-100 transition-all`}
                  style={{ width: `${(it.value / max) * 100}%` }}
                />
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
