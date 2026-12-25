import { useState } from 'react';
import {
  BarChart3,
  Database,
  History,
  Keyboard,
  ListFilter,
  MapPin,
  Monitor,
  Moon,
  RefreshCw,
  Store,
  Sun,
} from 'lucide-react';
import type { DbEntry, TabId, ThemePref } from '../types';

const TABS: Array<{ id: TabId; label: string; icon: typeof ListFilter }> = [
  { id: 'leads', label: 'Leads', icon: ListFilter },
  { id: 'overview', label: 'Overview', icon: BarChart3 },
  { id: 'map', label: 'Riga Map', icon: MapPin },
  { id: 'places', label: 'Places', icon: Store },
  { id: 'runs', label: 'Runs & Costs', icon: History },
];

export function TopBar({
  activeTab,
  onTabChange,
  databases,
  activeDbId,
  onDbChange,
  hasNewData,
  autoRefresh,
  onToggleAutoRefresh,
  onManualRefresh,
  themePref,
  onThemeChange,
}: {
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  databases: DbEntry[];
  activeDbId: string;
  onDbChange: (dbId: string) => void;
  hasNewData: boolean;
  autoRefresh: boolean;
  onToggleAutoRefresh: () => void;
  onManualRefresh: () => void;
  themePref: ThemePref;
  onThemeChange: (pref: ThemePref) => void;
}) {
  const [showShortcuts, setShowShortcuts] = useState(false);

  const cycleTheme = () => {
    const next: ThemePref =
      themePref === 'system' ? 'light' : themePref === 'light' ? 'dark' : 'system';
    onThemeChange(next);
  };

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur">
      <div className="px-4 h-12 flex items-center justify-between gap-3">
        <div className="flex items-center gap-4 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-indigo-600 text-white text-xs font-bold">
              B
            </span>
            <span className="font-semibold text-sm tracking-tight">busyscrape</span>
          </div>

          <nav className="flex items-center gap-1 overflow-x-auto">
            {TABS.map((t) => {
              const Icon = t.icon;
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => onTabChange(t.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-100 dark:hover:bg-slate-800/70'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hasNewData && (
            <button
              onClick={onManualRefresh}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200 border border-amber-300 dark:border-amber-500/40 text-xs font-medium cursor-pointer animate-pulse"
            >
              <RefreshCw className="w-3 h-3" />
              New data available — Refresh
            </button>
          )}

          <div className="flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 px-2 py-1">
            <Database className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={activeDbId}
              onChange={(e) => onDbChange(e.target.value)}
              className="bg-transparent text-xs font-medium focus:outline-none cursor-pointer pr-1"
              title="Switch SQLite database"
            >
              {databases.map((d) => (
                <option key={d.id} value={d.id} className="bg-white dark:bg-slate-900">
                  {d.label} {!d.exists ? '(missing)' : ''}
                </option>
              ))}
            </select>
          </div>

          <button
            onClick={onToggleAutoRefresh}
            title="Toggle 10s auto-refresh when DB changes"
            className={`px-2 py-1 rounded-md border text-[11px] font-medium cursor-pointer ${
              autoRefresh
                ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300'
                : 'border-slate-200 dark:border-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            Auto {autoRefresh ? 'ON' : 'OFF'}
          </button>

          <button
            onClick={onManualRefresh}
            title="Refresh data"
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={cycleTheme}
            title={`Theme: ${themePref} (click to cycle)`}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-800 text-xs text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            {themePref === 'light' && <Sun className="w-3.5 h-3.5" />}
            {themePref === 'dark' && <Moon className="w-3.5 h-3.5" />}
            {themePref === 'system' && <Monitor className="w-3.5 h-3.5" />}
            <span className="capitalize hidden sm:inline">{themePref}</span>
          </button>

          <div className="relative">
            <button
              onClick={() => setShowShortcuts((s) => !s)}
              title="Keyboard shortcuts"
              className="p-1.5 rounded-md border border-slate-200 dark:border-slate-800 text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Keyboard className="w-3.5 h-3.5" />
            </button>
            {showShortcuts && (
              <div className="absolute right-0 mt-2 w-60 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-3 text-xs z-50 space-y-1.5">
                <div className="font-semibold text-slate-800 dark:text-slate-100 pb-1 border-b border-slate-100 dark:border-slate-800">
                  Leads Keyboard Shortcuts
                </div>
                <div className="flex justify-between"><span className="text-slate-500">Next / Prev row</span><kbd className="font-mono px-1 bg-slate-100 dark:bg-slate-800 rounded">j / k</kbd></div>
                <div className="flex justify-between"><span className="text-slate-500">Open detail drawer</span><kbd className="font-mono px-1 bg-slate-100 dark:bg-slate-800 rounded">Enter</kbd></div>
                <div className="flex justify-between"><span className="text-slate-500">Toggle star</span><kbd className="font-mono px-1 bg-slate-100 dark:bg-slate-800 rounded">s</kbd></div>
                <div className="flex justify-between"><span className="text-slate-500">Focus search</span><kbd className="font-mono px-1 bg-slate-100 dark:bg-slate-800 rounded">/</kbd></div>
                <div className="flex justify-between"><span className="text-slate-500">Close drawer / clear</span><kbd className="font-mono px-1 bg-slate-100 dark:bg-slate-800 rounded">Esc</kbd></div>
              </div>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
