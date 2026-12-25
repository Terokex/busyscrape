import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  MapPin,
  Plus,
  Star,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api/client';
import type { DomainDetailResponse } from '../types';
import {
  DomainStatusBadge,
  formatCategory,
  GapFlagChip,
  HostingBadge,
  LeadTierBadge,
  ScoreBar,
  ScorePill,
  TriageSelect,
} from './Badges';

export function DomainDetailDrawer({
  dbId,
  domainKey,
  allTags,
  onClose,
  onTriageUpdated,
}: {
  dbId: string;
  domainKey: string | null;
  allTags: string[];
  onClose: () => void;
  onTriageUpdated: () => void;
}) {
  const [detail, setDetail] = useState<DomainDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [newTag, setNewTag] = useState('');
  const [showSiteText, setShowSiteText] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!domainKey) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setShowSiteText(false);
    setShowHistory(false);
    api
      .getDomainDetail(dbId, domainKey)
      .then((res) => {
        if (!cancelled) {
          setDetail(res);
          setNotes(res.triage.notes || '');
          setSaveState('idle');
        }
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [dbId, domainKey]);

  if (!domainKey) return null;

  const patchTriage = async (patch: {
    triage_status?: string;
    starred?: boolean;
    notes?: string;
    tags?: string[];
  }) => {
    if (!detail) return;
    const res = await api.patchTriage(dbId, detail.domain.domain_key, patch);
    setDetail((prev) => (prev ? { ...prev, triage: res.triage } : prev));
    onTriageUpdated();
  };

  const handleNotesChange = (next: string) => {
    setNotes(next);
    setSaveState('saving');
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(async () => {
      try {
        await patchTriage({ notes: next });
        setSaveState('saved');
      } catch {
        setSaveState('idle');
      }
    }, 500);
  };

  const handleAddTag = async () => {
    if (!detail) return;
    const clean = newTag.trim().toLowerCase();
    if (!clean) return;
    if (!detail.triage.tags.includes(clean)) {
      await patchTriage({ tags: [...detail.triage.tags, clean] });
    }
    setNewTag('');
  };

  const handleRemoveTag = async (tag: string) => {
    if (!detail) return;
    await patchTriage({ tags: detail.triage.tags.filter((t) => t !== tag) });
  };

  const latestRating = detail?.ratings[0] || null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-slate-950/40 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <aside className="relative z-10 w-full max-w-2xl bg-white dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col h-full">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3 bg-slate-50/70 dark:bg-slate-900/60">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-semibold truncate">
                {detail?.domain.primary_name || domainKey}
              </h2>
              {detail && (
                <>
                  <DomainStatusBadge status={detail.domain.status} />
                  <HostingBadge
                    isCustom={detail.domain.is_custom_domain}
                    builder={detail.domain.builder_platform}
                  />
                </>
              )}
            </div>
            <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <a
                href={detail?.domain.canonical_url || `https://${domainKey}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 truncate"
              >
                {domainKey}
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
              {detail?.domain.primary_neighborhood && (
                <span>• {detail.domain.primary_neighborhood}</span>
              )}
              {detail?.domain.primary_category && (
                <span>• {formatCategory(detail.domain.primary_category)}</span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {detail && (
              <>
                <button
                  onClick={() => patchTriage({ starred: !detail.triage.starred })}
                  title="Toggle star"
                  className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Star
                    className={`w-4 h-4 ${
                      detail.triage.starred
                        ? 'fill-amber-400 text-amber-400'
                        : 'text-slate-400'
                    }`}
                  />
                </button>
                <TriageSelect
                  value={detail.triage.triage_status}
                  onChange={(status) => patchTriage({ triage_status: status })}
                  compact={false}
                />
              </>
            )}
            <button
              onClick={onClose}
              className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              title="Close (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {loading && (
            <div className="text-sm text-slate-500 py-8 text-center">Loading domain audit...</div>
          )}
          {error && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 dark:bg-rose-950/40 dark:border-rose-800 p-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {detail && (
            <>
              {/* Outreach & Notes */}
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 p-3.5 space-y-3 bg-slate-50/40 dark:bg-slate-900/30">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Outreach Notes &amp; Tags
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    {saveState === 'saving'
                      ? 'Saving...'
                      : saveState === 'saved'
                        ? 'Saved'
                        : detail.triage.updated_at
                          ? `Updated ${new Date(detail.triage.updated_at).toLocaleDateString()}`
                          : ''}
                  </span>
                </div>

                <textarea
                  value={notes}
                  onChange={(e) => handleNotesChange(e.target.value)}
                  rows={2}
                  placeholder="Add outreach notes, contact angle, follow-up reminders..."
                  className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />

                <div className="flex items-center flex-wrap gap-1.5">
                  {detail.triage.tags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 px-2 py-0.5 text-[11px] font-medium"
                    >
                      #{tag}
                      <button
                        onClick={() => handleRemoveTag(tag)}
                        className="hover:text-rose-500 cursor-pointer"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))}
                  <div className="inline-flex items-center gap-1">
                    <input
                      list="busyscrape-all-tags"
                      value={newTag}
                      onChange={(e) => setNewTag(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddTag();
                        }
                      }}
                      placeholder="Add tag..."
                      className="w-28 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-indigo-500"
                    />
                    <datalist id="busyscrape-all-tags">
                      {allTags.map((t) => (
                        <option key={t} value={t} />
                      ))}
                    </datalist>
                    <button
                      onClick={handleAddTag}
                      className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                      title="Add tag"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </section>

              {/* LLM Evaluation */}
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    LLM Lead Evaluation
                  </h3>
                  {latestRating && (
                    <span className="text-[11px] font-mono text-slate-400">
                      {latestRating.model} • {latestRating.rated_at.slice(0, 10)}
                    </span>
                  )}
                </div>

                {!latestRating ? (
                  <div className="text-xs text-slate-500 py-2">
                    Not rated yet. Run <code className="font-mono bg-slate-100 dark:bg-slate-800 px-1 rounded">./busyscrape rate</code> to evaluate this website.
                  </div>
                ) : (
                  <>
                    <div className="flex items-center gap-4 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-500">Lead Score</span>
                        <ScorePill score={latestRating.overall_score} />
                        <LeadTierBadge tier={latestRating.lead_tier} />
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-500">Site Quality</span>
                        <span className="font-mono text-xs font-semibold">
                          {latestRating.site_quality_score}/100
                        </span>
                      </div>
                      <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
                        {latestRating.business_type}
                      </div>
                    </div>

                    <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                      {latestRating.summary}
                    </p>

                    <div className="grid grid-cols-2 gap-3 pt-1">
                      <ScoreBar label="Design Modernity" value={latestRating.sub_scores.design_modernity} />
                      <ScoreBar label="UX & Mobile" value={latestRating.sub_scores.ux_mobile} />
                      <ScoreBar label="Technical SEO" value={latestRating.sub_scores.technical_seo} />
                      <ScoreBar label="Conversion Readiness" value={latestRating.sub_scores.conversion_readiness} />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      <div className="rounded-md bg-rose-50/70 dark:bg-rose-950/25 border border-rose-200/70 dark:border-rose-900/50 p-2.5">
                        <div className="text-[11px] font-semibold text-rose-800 dark:text-rose-300 mb-1">
                          Issues
                        </div>
                        {latestRating.issues.length === 0 ? (
                          <div className="text-[11px] text-slate-400">None reported</div>
                        ) : (
                          <ul className="space-y-1 text-[11px] text-rose-900 dark:text-rose-200 list-disc pl-4">
                            {latestRating.issues.map((iss, idx) => (
                              <li key={idx}>{iss}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="rounded-md bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/70 dark:border-emerald-900/50 p-2.5">
                        <div className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 mb-1">
                          Opportunities
                        </div>
                        {latestRating.opportunities.length === 0 ? (
                          <div className="text-[11px] text-slate-400">None reported</div>
                        ) : (
                          <ul className="space-y-1 text-[11px] text-emerald-900 dark:text-emerald-200 list-disc pl-4">
                            {latestRating.opportunities.map((opp, idx) => (
                              <li key={idx}>{opp}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>

                    {latestRating.niche_tags.length > 0 && (
                      <div className="flex items-center flex-wrap gap-1">
                        {latestRating.niche_tags.map((nt) => (
                          <span
                            key={nt}
                            className="rounded px-1.5 py-0.5 text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono"
                          >
                            {nt}
                          </span>
                        ))}
                      </div>
                    )}

                    {detail.ratings.length > 1 && (
                      <div className="pt-1 border-t border-slate-100 dark:border-slate-800">
                        <button
                          onClick={() => setShowHistory((h) => !h)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 cursor-pointer"
                        >
                          {showHistory ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                          Rating History ({detail.ratings.length} evaluations)
                        </button>
                        {showHistory && (
                          <div className="mt-2 space-y-2">
                            {detail.ratings.slice(1).map((r) => (
                              <div
                                key={r.id}
                                className="rounded border border-slate-200 dark:border-slate-800 p-2 text-xs space-y-1"
                              >
                                <div className="flex items-center justify-between">
                                  <div className="flex items-center gap-2">
                                    <ScorePill score={r.overall_score} />
                                    <LeadTierBadge tier={r.lead_tier} />
                                    <span className="font-mono text-[11px] text-slate-500">{r.model}</span>
                                  </div>
                                  <span className="text-[11px] text-slate-400">{r.rated_at.slice(0, 10)}</span>
                                </div>
                                <p className="text-[11px] text-slate-600 dark:text-slate-400">{r.summary}</p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </section>

              {/* Technical & UX Signals */}
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Technical, UX &amp; SEO Audit
                </h3>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                  <CheckTile ok={detail.signals.technical_health.uses_https} label="HTTPS" />
                  <CheckTile ok={detail.signals.ux_mobile.has_viewport_meta} label="Viewport Meta" />
                  <CheckTile ok={detail.signals.seo_metadata.has_meta_description} label="Meta Description" />
                  <CheckTile ok={detail.signals.seo_metadata.has_og_tags} label="OpenGraph Tags" />
                  <CheckTile ok={detail.signals.seo_metadata.has_structured_data} label="JSON-LD Schema" />
                  <CheckTile ok={detail.signals.conversion.has_contact_form} label="Contact Form" />
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs pt-1">
                  <MetaItem label="CMS" value={detail.signals.technical_health.cms_platform} />
                  <MetaItem
                    label="Load Time"
                    value={
                      detail.signals.technical_health.load_time_ms !== null
                        ? `${detail.signals.technical_health.load_time_ms} ms`
                        : '—'
                    }
                  />
                  <MetaItem
                    label="Languages"
                    value={detail.signals.seo_metadata.detected_languages.join(', ').toUpperCase() || '—'}
                  />
                  <MetaItem label="Widget" value={detail.signals.conversion.booking_or_shop_widget} />
                  <MetaItem label="Copyright" value={detail.signals.ux_mobile.copyright_year?.toString() || '—'} />
                  <MetaItem label="H1 Count" value={detail.signals.ux_mobile.h1_count?.toString() ?? '—'} />
                  <MetaItem
                    label="Images Missing Alt"
                    value={`${detail.signals.ux_mobile.img_missing_alt_pct}% (${detail.signals.ux_mobile.img_count})`}
                  />
                  <MetaItem
                    label="Pages Crawled"
                    value={String(detail.signals.conversion.pages_crawled_count)}
                  />
                </div>

                {detail.signals.detected_gap_flags.length > 0 && (
                  <div className="flex items-center flex-wrap gap-1 pt-1">
                    {detail.signals.detected_gap_flags.map((f) => (
                      <GapFlagChip key={f} flag={f} />
                    ))}
                  </div>
                )}

                {(detail.domain.page_title || detail.domain.meta_description) && (
                  <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1 text-xs">
                    {detail.domain.page_title && (
                      <div>
                        <span className="text-slate-400">Title: </span>
                        <span className="text-slate-700 dark:text-slate-200">{detail.domain.page_title}</span>
                      </div>
                    )}
                    {detail.domain.meta_description && (
                      <div>
                        <span className="text-slate-400">Meta: </span>
                        <span className="text-slate-600 dark:text-slate-300">{detail.domain.meta_description}</span>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Linked Locations */}
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 p-4 space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Linked Riga Storefronts ({detail.locations.length})
                </h3>
                {detail.locations.length === 0 ? (
                  <div className="text-xs text-slate-400">No linked active locations</div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {detail.locations.map((loc) => (
                      <div key={loc.place_id} className="py-2 flex items-start justify-between gap-2 text-xs">
                        <div>
                          <div className="font-medium flex items-center gap-1.5">
                            <MapPin className="w-3 h-3 text-indigo-500 shrink-0" />
                            {loc.name}
                          </div>
                          <div className="text-slate-500 dark:text-slate-400 pl-4">
                            {loc.neighborhood} • {loc.address || 'No street address'}
                          </div>
                        </div>
                        <div className="text-right text-[11px] font-mono text-slate-400 shrink-0">
                          <div>{loc.raw_category || formatCategory(loc.bucket_category)}</div>
                          <div>
                            {loc.lat.toFixed(4)}, {loc.lon.toFixed(4)}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Extracted Site Text */}
              <section className="rounded-lg border border-slate-200 dark:border-slate-800 p-4">
                <button
                  onClick={() => setShowSiteText((s) => !s)}
                  className="w-full flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-500 cursor-pointer"
                >
                  <span>Extracted Clean Site Text ({detail.domain.text_char_count} chars)</span>
                  {showSiteText ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                </button>
                {showSiteText && (
                  <div className="mt-3 space-y-2">
                    {detail.domain.crawled_urls.length > 0 && (
                      <div className="text-[11px] text-slate-400 font-mono space-y-0.5">
                        {detail.domain.crawled_urls.map((u) => (
                          <div key={u} className="truncate">• {u}</div>
                        ))}
                      </div>
                    )}
                    <pre className="whitespace-pre-wrap text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-3 max-h-64 overflow-y-auto font-sans leading-relaxed">
                      {detail.domain.site_text_clean || '(No visible text extracted)'}
                    </pre>
                  </div>
                )}
              </section>

              {/* Rating Errors if any */}
              {detail.rating_errors.length > 0 && (
                <section className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50/60 dark:bg-amber-950/20 p-4 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="w-4 h-4" />
                    Rating Errors ({detail.rating_errors.length})
                  </div>
                  {detail.rating_errors.map((re) => (
                    <div key={re.id} className="text-xs space-y-1">
                      <div className="font-mono text-[11px] text-amber-900 dark:text-amber-200">
                        {re.model} • {re.occurred_at}
                      </div>
                      <div className="text-rose-700 dark:text-rose-300">{re.error_message}</div>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

function CheckTile({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div
      className={`flex items-center gap-1.5 rounded px-2 py-1.5 border ${
        ok
          ? 'border-emerald-200 bg-emerald-50/60 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-300'
          : 'border-rose-200 bg-rose-50/60 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300'
      }`}
    >
      {ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <XCircle className="w-3.5 h-3.5 shrink-0" />}
      <span className="truncate font-medium">{label}</span>
    </div>
  );
}

function MetaItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50 px-2 py-1.5">
      <div className="text-[10px] text-slate-400 uppercase">{label}</div>
      <div className="font-mono text-xs truncate">{value}</div>
    </div>
  );
}
