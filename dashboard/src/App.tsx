import { useCallback, useEffect, useState } from 'react';
import { api } from './api/client';
import { DomainDetailDrawer } from './components/DomainDetailDrawer';
import { EmptyDbState } from './components/EmptyDbState';
import { TopBar } from './components/TopBar';
import { useFreshness } from './hooks/useFreshness';
import { useTheme } from './hooks/useTheme';
import {
  DEFAULT_DOMAIN_FILTERS,
  type DbEntry,
  type DomainFilterState,
  type FacetsResponse,
  type TabId,
} from './types';
import { LeadsView } from './views/LeadsView';
import { MapView } from './views/MapView';
import { OverviewView } from './views/OverviewView';
import { PlacesView } from './views/PlacesView';
import { RunsView } from './views/RunsView';

export function App() {
  const { pref: themePref, setPref: setThemePref, resolvedTheme } = useTheme();
  const [activeTab, setActiveTab] = useState<TabId>('leads');
  const [databases, setDatabases] = useState<DbEntry[]>([]);
  const [activeDbId, setActiveDbId] = useState<string>('');
  const [facets, setFacets] = useState<FacetsResponse | null>(null);
  const [filters, setFilters] = useState<DomainFilterState>(DEFAULT_DOMAIN_FILTERS);
  const [openDomainKey, setOpenDomainKey] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);

  const triggerRefresh = useCallback(() => {
    setRefreshToken((t) => t + 1);
  }, []);

  const { hasNewData, autoRefresh, setAutoRefresh, acknowledgeRefresh } =
    useFreshness(activeDbId, triggerRefresh);

  const loadDatabases = useCallback(async () => {
    const res = await api.listDatabases();
    setDatabases(res.databases);
    setActiveDbId((prev) => {
      if (prev && res.databases.some((d) => d.id === prev)) return prev;
      const existing = res.databases.find((d) => d.exists);
      return existing?.id || res.databases[0]?.id || 'busyscrape.db';
    });
  }, []);

  useEffect(() => {
    loadDatabases();
  }, [loadDatabases]);

  useEffect(() => {
    if (!activeDbId) return;
    api.getFacets(activeDbId).then(setFacets).catch(() => {});
  }, [activeDbId, refreshToken]);

  const handleManualRefresh = async () => {
    await acknowledgeRefresh();
    await loadDatabases();
    triggerRefresh();
  };

  const handleDbChange = (nextDbId: string) => {
    setActiveDbId(nextDbId);
    setOpenDomainKey(null);
    setFilters(DEFAULT_DOMAIN_FILTERS);
  };

  const handleDrillDown = (patch: Partial<DomainFilterState>) => {
    setFilters({ ...DEFAULT_DOMAIN_FILTERS, ...patch });
    setActiveTab('leads');
  };

  const activeEntry = databases.find((d) => d.id === activeDbId);
  const isDbMissing = activeEntry ? !activeEntry.exists : false;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        databases={databases}
        activeDbId={activeDbId}
        onDbChange={handleDbChange}
        hasNewData={hasNewData}
        autoRefresh={autoRefresh}
        onToggleAutoRefresh={() => setAutoRefresh((v) => !v)}
        onManualRefresh={handleManualRefresh}
        themePref={themePref}
        onThemeChange={setThemePref}
      />

      <main className="flex-1">
        {isDbMissing ? (
          <EmptyDbState
            dbId={activeDbId}
            exists={false}
            databases={databases}
            onSelectDb={handleDbChange}
          />
        ) : (
          <>
            {activeTab === 'leads' && (
              <LeadsView
                dbId={activeDbId}
                facets={facets}
                filters={filters}
                onFiltersChange={setFilters}
                refreshToken={refreshToken}
                openDomainKey={openDomainKey}
                onOpenDomain={setOpenDomainKey}
                onCloseDrawer={() => setOpenDomainKey(null)}
              />
            )}
            {activeTab === 'overview' && (
              <OverviewView
                dbId={activeDbId}
                refreshToken={refreshToken}
                onDrillDown={handleDrillDown}
              />
            )}
            {activeTab === 'map' && (
              <MapView
                dbId={activeDbId}
                facets={facets}
                resolvedTheme={resolvedTheme}
                refreshToken={refreshToken}
                onOpenDomain={setOpenDomainKey}
              />
            )}
            {activeTab === 'places' && (
              <PlacesView
                dbId={activeDbId}
                facets={facets}
                refreshToken={refreshToken}
                onOpenDomain={setOpenDomainKey}
              />
            )}
            {activeTab === 'runs' && (
              <RunsView
                dbId={activeDbId}
                refreshToken={refreshToken}
                onOpenDomain={setOpenDomainKey}
              />
            )}
          </>
        )}
      </main>

      <DomainDetailDrawer
        dbId={activeDbId}
        domainKey={openDomainKey}
        allTags={facets?.tags || []}
        onClose={() => setOpenDomainKey(null)}
        onTriageUpdated={triggerRefresh}
      />
    </div>
  );
}
export default App;
