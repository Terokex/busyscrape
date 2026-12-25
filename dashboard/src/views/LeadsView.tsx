import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Download,
  RotateCcw,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import { api } from '../api/client';
import {
  DEFAULT_DOMAIN_FILTERS,
  type DomainFilterState,
  type DomainListItem,
  type FacetsResponse,
  type SavedPreset,
} from '../types';
import {
  DomainStatusBadge,
  formatCategory,
  GapFlagChip,
  HostingBadge,
  LeadTierBadge,
  ScorePill,
  TriageSelect,
} from '../components/Badges';

export function LeadsView({
  dbId,
  facets,
  filters,
  onFiltersChange,
  refreshToken,
  openDomainKey,
  onOpenDomain,
  onCloseDrawer,
}: {
  dbId: string;
  facets: FacetsResponse | null;
  filters: DomainFilterState;
  onFiltersChange: (next: DomainFilterState) => void;
  refreshToken: number;
  openDomainKey: string | null;
  onOpenDomain: (key: string) => void;
  onCloseDrawer: () => void;
}) {
  const [items, setItems] = useState<DomainListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [focusedIdx, setFocusedIdx] = useState<number>(-1);
  const [presets, setPresets] = useState<SavedPreset[]>([]);
  const [showPresets, setShowPresets] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [bulkTag, setBulkTag] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const loadDomains = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getDomains(dbId, filters, page, pageSize);
      setItems(res.items);
      setTotal(res.total);
    } finally {
      setLoading(false);
    }
  }, [dbId, filters, page, pageSize]);

  useEffect(() => {
    loadDomains();
  }, [loadDomains, refreshToken]);

  useEffect(() => {
    api.listPresets(dbId).then((r) => setPresets(r.presets)).catch(() => {});
  }, [dbId, refreshToken]);

  // Reset to page 1 when filters change
  const updateFilter = (patch: Partial<DomainFilterState>) => {
    setPage(1);
    setFocusedIdx(-1);
    onFiltersChange({ ...filters, ...patch });
  };

  const toggleSort = (col: string) => {
    if (filters.sort === col) {
      updateFilter({ dir: filters.dir === 'desc' ? 'asc' : 'desc' });
    } else {
      updateFilter({ sort: col, dir: col === 'primary_name' || col === 'domain_key' ? 'asc' : 'desc' });
    }
  };

  const toggleRowSelect = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (items.length > 0 && items.every((it) => selectedKeys.has(it.domain_key))) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(items.map((it) => it.domain_key)));
    }
  };

  const handleInlineTriage = async (key: string, patch: { triage_status?: string; starred?: boolean }) => {
    setItems((prev) =>
      prev.map((it) => (it.domain_key === key ? { ...it, ...patch } : it))
    );
    await api.patchTriage(dbId, key, patch);
  };

  const handleBulk = async (action: {
    triage_status?: string;
    starred?: boolean;
    add_tag?: string;
    remove_tag?: string;
  }) => {
    if (selectedKeys.size === 0) return;
    await api.bulkTriage(dbId, {
      domain_keys: Array.from(selectedKeys),
      ...action,
    });
    setBulkTag('');
    await loadDomains();
  };

  const handleSavePreset = async () => {
    if (!presetName.trim()) return;
    const res = await api.savePreset(dbId, presetName.trim(), filters);
    setPresets((prev) => [...prev.filter((p) => p.id !== res.preset.id), res.preset].sort((a, b) => a.name.localeCompare(b.name)));
    setPresetName('');
  };

  const handleDeletePreset = async (id: number) => {
    await api.deletePreset(dbId, id);
    setPresets((prev) => prev.filter((p) => p.id !== id));
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape') {
        if (openDomainKey) {
          onCloseDrawer();
        } else if (selectedKeys.size > 0) {
          setSelectedKeys(new Set());
        } else if (isInput && target) {
          (target as HTMLElement).blur();
        }
        return;
      }

      if (isInput) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'j') {
        e.preventDefault();
        setFocusedIdx((idx) => Math.min(items.length - 1, idx < 0 ? 0 : idx + 1));
      } else if (e.key === 'k') {
        e.preventDefault();
        setFocusedIdx((idx) => Math.max(0, idx <= 0 ? 0 : idx - 1));
      } else if (e.key === 'Enter' && focusedIdx >= 0 && items[focusedIdx]) {
        e.preventDefault();
        onOpenDomain(items[focusedIdx].domain_key);
      } else if (e.key === 's' && focusedIdx >= 0 && items[focusedIdx]) {
        e.preventDefault();
        const item = items[focusedIdx];
        handleInlineTriage(item.domain_key, { starred: !item.starred });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [items, focusedIdx, openDomainKey, selectedKeys.size, onCloseDrawer, onOpenDomain]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="p-4 space-y-3">
      {/* Filter Toolbar */}
      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              ref={searchInputRef}
              value={filters.q}
              onChange={(e) => updateFilter({ q: e.target.value })}
              placeholder="Search business, domain, summary, notes... (/)"
              className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
          </div>

          <FilterSelect
            label="Neighborhood"
            value={filters.neighborhood}
            onChange={(v) => updateFilter({ neighborhood: v })}
            options={facets?.neighborhoods || []}
          />
          <FilterSelect
            label="Category"
            value={filters.category}
            onChange={(v) => updateFilter({ category: v })}
            options={facets?.categories || []}
            formatOpt={formatCategory}
          />
          <FilterSelect
            label="CMS"
            value={filters.cms}
            onChange={(v) => updateFilter({ cms: v })}
            options={facets?.cms_platforms || []}
          />
          <FilterSelect
            label="Lead Tier"
            value={filters.tier}
            onChange={(v) => updateFilter({ tier: v })}
            options={facets?.lead_tiers || []}
          />
          <FilterSelect
            label="Triage"
            value={filters.triage}
            onChange={(v) => updateFilter({ triage: v })}
            options={facets?.triage_statuses || []}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={filters.status}
              onChange={(e) => updateFilter({ status: e.target.value })}
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
            >
              <option value="active">Status: active</option>
              <option value="all">Status: all</option>
              <option value="pending">Status: pending</option>
              <option value="dead">Status: dead</option>
              <option value="parked">Status: parked</option>
              <option value="redirected_social">Status: redirected_social</option>
              <option value="excluded_chain">Status: excluded_chain</option>
            </select>

            <select
              value={filters.hosting}
              onChange={(e) => updateFilter({ hosting: e.target.value })}
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
            >
              <option value="all">Hosting: all</option>
              <option value="custom">Custom domains only</option>
              <option value="builder">Builder subdomains only</option>
            </select>

            <select
              value={filters.rated}
              onChange={(e) => updateFilter({ rated: e.target.value })}
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
            >
              <option value="all">Rating: all</option>
              <option value="rated">Rated only</option>
              <option value="unrated">Unrated only</option>
            </select>

            <FilterSelect
              label="Gap Flag"
              value={filters.gap}
              onChange={(v) => updateFilter({ gap: v })}
              options={facets?.gap_flags || []}
            />

            {facets && facets.tags.length > 0 && (
              <FilterSelect
                label="Tag"
                value={filters.tag}
                onChange={(v) => updateFilter({ tag: v })}
                options={facets.tags}
              />
            )}

            {facets && facets.models.length > 1 && (
              <FilterSelect
                label="Model"
                value={filters.model}
                onChange={(v) => updateFilter({ model: v })}
                options={facets.models}
              />
            )}

            <button
              onClick={() => updateFilter({ starred: filters.starred === 'true' ? '' : 'true' })}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer ${
                filters.starred === 'true'
                  ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300'
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
              }`}
            >
              <Star className={`w-3 h-3 ${filters.starred === 'true' ? 'fill-amber-400 text-amber-400' : ''}`} />
              Starred
            </button>
          </div>

          <div className="flex items-center gap-2">
            {/* Presets */}
            <div className="relative">
              <button
                onClick={() => setShowPresets((s) => !s)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Bookmark className="w-3 h-3" />
                Presets ({presets.length})
              </button>
              {showPresets && (
                <div className="absolute right-0 mt-1.5 w-72 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-3 z-40 space-y-2">
                  <div className="flex gap-1.5">
                    <input
                      value={presetName}
                      onChange={(e) => setPresetName(e.target.value)}
                      placeholder="Save current filters as..."
                      className="flex-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
                    />
                    <button
                      onClick={handleSavePreset}
                      className="px-2 py-1 rounded bg-indigo-600 text-white text-xs font-medium cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                  <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                    {presets.length === 0 ? (
                      <div className="text-xs text-slate-400 py-2">No saved presets yet</div>
                    ) : (
                      presets.map((p) => (
                        <div key={p.id} className="py-1.5 flex items-center justify-between gap-2">
                          <button
                            onClick={() => {
                              setPage(1);
                              onFiltersChange({ ...DEFAULT_DOMAIN_FILTERS, ...p.filters });
                              setShowPresets(false);
                            }}
                            className="text-left text-xs font-medium hover:text-indigo-600 dark:hover:text-indigo-400 truncate flex-1 cursor-pointer"
                          >
                            {p.name}
                          </button>
                          <button
                            onClick={() => handleDeletePreset(p.id)}
                            className="text-slate-400 hover:text-rose-500 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              onClick={() => {
                setPage(1);
                onFiltersChange(DEFAULT_DOMAIN_FILTERS);
              }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              Reset
            </button>

            <a
              href={api.buildExportUrl(dbId, filters, 'csv')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium"
            >
              <Download className="w-3 h-3" />
              CSV
            </a>
            <a
              href={api.buildExportUrl(dbId, filters, 'json')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium"
            >
              <Download className="w-3 h-3" />
              JSON
            </a>
          </div>
        </div>
      </div>

      {/* Bulk Action Bar */}
      {selectedKeys.size > 0 && (
        <div className="rounded-lg border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50 dark:bg-indigo-950/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="font-medium text-indigo-900 dark:text-indigo-200">
            {selectedKeys.size} selected
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) handleBulk({ triage_status: e.target.value });
                e.target.value = '';
              }}
              className="rounded border border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs"
            >
              <option value="" disabled>
                Set triage status...
              </option>
              <option value="new">new</option>
              <option value="shortlisted">shortlisted</option>
              <option value="contacted">contacted</option>
              <option value="replied">replied</option>
              <option value="won">won</option>
              <option value="ignored">ignored</option>
            </select>

            <button
              onClick={() => handleBulk({ starred: true })}
              className="px-2 py-1 rounded border border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900 cursor-pointer"
            >
              Star
            </button>
            <button
              onClick={() => handleBulk({ starred: false })}
              className="px-2 py-1 rounded border border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900 cursor-pointer"
            >
              Unstar
            </button>

            <div className="inline-flex items-center gap-1">
              <input
                value={bulkTag}
                onChange={(e) => setBulkTag(e.target.value)}
                placeholder="Tag..."
                className="w-24 rounded border border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900 px-2 py-1 text-xs"
              />
              <button
                onClick={() => bulkTag.trim() && handleBulk({ add_tag: bulkTag })}
                className="px-2 py-1 rounded bg-indigo-600 text-white cursor-pointer"
              >
                +Tag
              </button>
            </div>

            <a
              href={api.buildExportUrl(dbId, filters, 'csv', Array.from(selectedKeys))}
              className="px-2 py-1 rounded border border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900"
            >
              Export Selected CSV
            </a>

            <button
              onClick={() => setSelectedKeys(new Set())}
              className="text-indigo-700 dark:text-indigo-300 underline cursor-pointer ml-1"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/90 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2 pl-3 pr-2 w-8">
                  <input
                    type="checkbox"
                    checked={items.length > 0 && items.every((it) => selectedKeys.has(it.domain_key))}
                    onChange={toggleSelectAll}
                    className="rounded cursor-pointer"
                  />
                </th>
                <th className="py-2 px-1 w-7" />
                <SortTh label="Business / Domain" col="primary_name" filters={filters} onSort={toggleSort} />
                <th className="py-2 px-2">Area &amp; Category</th>
                <SortTh label="Lead" col="overall_score" filters={filters} onSort={toggleSort} />
                <SortTh label="Quality" col="site_quality_score" filters={filters} onSort={toggleSort} />
                <th className="py-2 px-2">Tech &amp; UX</th>
                <SortTh label="Gaps" col="gap_count" filters={filters} onSort={toggleSort} />
                <SortTh label="Triage" col="triage_status" filters={filters} onSort={toggleSort} />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-slate-400">
                    Loading domains...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-slate-400">
                    No domains match the current filters.
                  </td>
                </tr>
              ) : (
                items.map((item, idx) => {
                  const isFocused = idx === focusedIdx;
                  const isOpen = openDomainKey === item.domain_key;
                  return (
                    <tr
                      key={item.domain_key}
                      onClick={() => {
                        setFocusedIdx(idx);
                        onOpenDomain(item.domain_key);
                      }}
                      className={`cursor-pointer transition-colors ${
                        isOpen
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                          : isFocused
                            ? 'bg-slate-100/80 dark:bg-slate-800/60'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="py-2 pl-3 pr-2" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedKeys.has(item.domain_key)}
                          onChange={() => toggleRowSelect(item.domain_key)}
                          className="rounded cursor-pointer"
                        />
                      </td>
                      <td className="py-2 px-1" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => handleInlineTriage(item.domain_key, { starred: !item.starred })}
                          className="p-0.5 cursor-pointer"
                          title="Star (s)"
                        >
                          <Star
                            className={`w-3.5 h-3.5 ${
                              item.starred
                                ? 'fill-amber-400 text-amber-400'
                                : 'text-slate-300 dark:text-slate-600 hover:text-amber-400'
                            }`}
                          />
                        </button>
                      </td>
                      <td className="py-2 px-2 max-w-[260px]">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                            {item.primary_name || item.domain_key}
                          </span>
                          {item.location_count > 1 && (
                            <span className="rounded px-1 py-0.2 text-[10px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                              {item.location_count} locs
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {item.domain_key}
                          </span>
                          <HostingBadge isCustom={item.is_custom_domain} builder={item.builder_platform} />
                          {item.status !== 'active' && <DomainStatusBadge status={item.status} />}
                        </div>
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap">
                        <div className="text-slate-800 dark:text-slate-200">{item.primary_neighborhood || '—'}</div>
                        <div className="text-[11px] text-slate-400">{formatCategory(item.primary_category)}</div>
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <ScorePill score={item.overall_score} />
                          <LeadTierBadge tier={item.lead_tier} />
                        </div>
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap">
                        {item.site_quality_score !== null ? (
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[11px] w-6">{item.site_quality_score}</span>
                            <div className="w-12 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                              <div
                                className="h-full bg-indigo-500 rounded-full"
                                style={{ width: `${item.site_quality_score}%` }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-400 font-mono">—</span>
                        )}
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                            {item.cms_platform || '—'}
                          </span>
                          {!item.uses_https && item.status === 'active' && (
                            <span className="text-[10px] font-mono text-rose-600 dark:text-rose-400">HTTP</span>
                          )}
                          {item.load_time_ms !== null && (
                            <span className="text-[10px] font-mono text-slate-400">
                              {(item.load_time_ms / 1000).toFixed(1)}s
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono">
                          {item.detected_languages.join(',').toUpperCase() || '—'}
                          {item.booking_or_shop_widget && item.booking_or_shop_widget !== 'none'
                            ? ` • ${item.booking_or_shop_widget}`
                            : ''}
                        </div>
                      </td>
                      <td className="py-2 px-2 max-w-[210px]">
                        <div className="flex flex-wrap gap-1">
                          {item.gap_flags.slice(0, 2).map((f) => (
                            <GapFlagChip key={f} flag={f} />
                          ))}
                          {item.gap_flags.length > 2 && (
                            <span className="text-[10px] font-mono text-slate-400">
                              +{item.gap_flags.length - 2}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-col gap-1">
                          <TriageSelect
                            value={item.triage_status}
                            onChange={(status) =>
                              handleInlineTriage(item.domain_key, { triage_status: status })
                            }
                          />
                          {item.tags.length > 0 && (
                            <div className="flex gap-1 flex-wrap">
                              {item.tags.slice(0, 2).map((t) => (
                                <span
                                  key={t}
                                  className="text-[10px] font-mono text-indigo-600 dark:text-indigo-400"
                                >
                                  #{t}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
          <div>
            Showing {total === 0 ? 0 : (page - 1) * pageSize + 1}–{Math.min(total, page * pageSize)} of{' '}
            <strong className="text-slate-700 dark:text-slate-200">{total}</strong> domains
          </div>
          <div className="flex items-center gap-2">
            <select
              value={pageSize}
              onChange={(e) => {
                setPage(1);
                setPageSize(Number(e.target.value));
              }}
              className="rounded border border-slate-200 dark:border-slate-700 bg-transparent px-1.5 py-0.5 text-xs"
            >
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </select>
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
      </div>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
  formatOpt,
}: {
  label: string;
  value: string;
  onChange: (val: string) => void;
  options: string[];
  formatOpt?: (val: string) => string;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
    >
      <option value="">{label}: All</option>
      {options.map((o) => (
        <option key={o} value={o}>
          {formatOpt ? formatOpt(o) : o}
        </option>
      ))}
    </select>
  );
}

function SortTh({
  label,
  col,
  filters,
  onSort,
}: {
  label: string;
  col: string;
  filters: DomainFilterState;
  onSort: (col: string) => void;
}) {
  const active = filters.sort === col;
  return (
    <th
      onClick={() => onSort(col)}
      className="py-2 px-2 cursor-pointer select-none hover:text-slate-800 dark:hover:text-slate-200 whitespace-nowrap"
    >
      <span className="inline-flex items-center gap-1">
        {label}
        {active &&
          (filters.dir === 'desc' ? (
            <ArrowDown className="w-3 h-3 text-indigo-500" />
          ) : (
            <ArrowUp className="w-3 h-3 text-indigo-500" />
          ))}
      </span>
    </th>
  );
}
