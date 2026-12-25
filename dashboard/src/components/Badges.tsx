import React from 'react';

const TIER_STYLES: Record<string, string> = {
  hot_lead:
    'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
  good_lead:
    'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
  moderate:
    'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30',
  low_priority:
    'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  skip:
    'bg-zinc-100 text-zinc-500 border-zinc-200 dark:bg-zinc-800/70 dark:text-zinc-400 dark:border-zinc-700',
};

const TIER_LABELS: Record<string, string> = {
  hot_lead: 'Hot Lead',
  good_lead: 'Good Lead',
  moderate: 'Moderate',
  low_priority: 'Low Priority',
  skip: 'Skip',
};

export const TRIAGE_STYLES: Record<string, string> = {
  new: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  shortlisted: 'bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30',
  contacted: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
  replied: 'bg-cyan-100 text-cyan-800 border-cyan-200 dark:bg-cyan-500/15 dark:text-cyan-300 dark:border-cyan-500/30',
  won: 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  ignored: 'bg-zinc-100 text-zinc-500 border-zinc-200 dark:bg-zinc-800/60 dark:text-zinc-400 dark:border-zinc-700',
};

const STATUS_STYLES: Record<string, string> = {
  active: 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  pending: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  dead: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
  parked: 'bg-orange-100 text-orange-800 border-orange-200 dark:bg-orange-500/15 dark:text-orange-300 dark:border-orange-500/30',
  redirected_social: 'bg-purple-100 text-purple-800 border-purple-200 dark:bg-purple-500/15 dark:text-purple-300 dark:border-purple-500/30',
  excluded_chain: 'bg-zinc-100 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-400 dark:border-zinc-700',
};

export function LeadTierBadge({ tier }: { tier: string | null }) {
  if (!tier) {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium border bg-slate-50 text-slate-400 border-slate-200 dark:bg-slate-900 dark:text-slate-500 dark:border-slate-800">
        Unrated
      </span>
    );
  }
  const cls = TIER_STYLES[tier] || TIER_STYLES.skip;
  return (
    <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium border ${cls}`}>
      {TIER_LABELS[tier] || tier}
    </span>
  );
}

export function DomainStatusBadge({ status }: { status: string }) {
  const cls = STATUS_STYLES[status] || STATUS_STYLES.pending;
  return (
    <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium border ${cls}`}>
      {status}
    </span>
  );
}

export function HostingBadge({
  isCustom,
  builder,
}: {
  isCustom: boolean;
  builder: string | null;
}) {
  if (isCustom) {
    return (
      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
        Custom
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300">
      {builder || 'Builder'}
    </span>
  );
}

export function ScorePill({ score }: { score: number | null }) {
  if (score === null || score === undefined) {
    return <span className="text-xs text-slate-400 dark:text-slate-500 font-mono">—</span>;
  }
  let cls = 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
  if (score >= 85) cls = 'bg-rose-500/15 text-rose-700 dark:text-rose-300 font-semibold';
  else if (score >= 70) cls = 'bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold';
  else if (score >= 50) cls = 'bg-sky-500/15 text-sky-700 dark:text-sky-300';

  return (
    <span className={`inline-flex items-center justify-center min-w-[2.1rem] rounded px-1.5 py-0.5 text-xs font-mono ${cls}`}>
      {score}
    </span>
  );
}

export function GapFlagChip({ flag }: { flag: string }) {
  return (
    <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-mono bg-rose-50 text-rose-700 border border-rose-200/80 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/60">
      {flag}
    </span>
  );
}

export function formatCategory(cat: string | null): string {
  if (!cat) return '—';
  return cat.replace(/_/g, ' ');
}

export function TriageSelect({
  value,
  onChange,
  compact = true,
}: {
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
}) {
  const cls = TRIAGE_STYLES[value] || TRIAGE_STYLES.new;
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      className={`rounded border font-medium cursor-pointer focus:outline-none focus:ring-1 focus:ring-indigo-500 ${cls} ${
        compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'
      }`}
    >
      <option value="new">new</option>
      <option value="shortlisted">shortlisted</option>
      <option value="contacted">contacted</option>
      <option value="replied">replied</option>
      <option value="won">won</option>
      <option value="ignored">ignored</option>
    </select>
  );
}

export const ScoreBar: React.FC<{ label: string; value: number }> = ({ label, value }) => {
  const color =
    value >= 75
      ? 'bg-emerald-500'
      : value >= 50
        ? 'bg-sky-500'
        : value >= 35
          ? 'bg-amber-500'
          : 'bg-rose-500';
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs">
        <span className="text-slate-600 dark:text-slate-300">{label}</span>
        <span className="font-mono font-medium">{value}/100</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
      </div>
    </div>
  );
};
