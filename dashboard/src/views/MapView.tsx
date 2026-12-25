import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import Supercluster from 'supercluster';
import { Search } from 'lucide-react';
import { api } from '../api/client';
import { formatCategory } from '../components/Badges';
import type { FacetsResponse, MapPoint } from '../types';

const TIER_COLORS: Record<string, string> = {
  hot_lead: '#e11d48',
  good_lead: '#f59e0b',
  moderate: '#0ea5e9',
  low_priority: '#64748b',
  skip: '#94a3b8',
};

const STATE_COLORS: Record<string, string> = {
  active_rated: '#10b981',
  active_unrated: '#6366f1',
  no_website: '#94a3b8',
  dead_or_parked: '#e11d48',
  social_redirect: '#a855f7',
  pending: '#f59e0b',
  excluded_chain: '#475569',
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function MapView({
  dbId,
  facets,
  resolvedTheme,
  refreshToken,
  onOpenDomain,
}: {
  dbId: string;
  facets: FacetsResponse | null;
  resolvedTheme: 'light' | 'dark';
  refreshToken: number;
  onOpenDomain: (key: string) => void;
}) {
  const mapElRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const zonesLayerRef = useRef<L.GeoJSON | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);

  const [points, setPoints] = useState<MapPoint[]>([]);
  const [zonesData, setZonesData] = useState<{
    geojson: GeoJSON.FeatureCollection;
    counts: { domainCounts: Record<string, number>; placeCounts: Record<string, number> };
  } | null>(null);

  const [colorBy, setColorBy] = useState<'tier' | 'website_state'>('tier');
  const [neighborhood, setNeighborhood] = useState('');
  const [category, setCategory] = useState('');
  const [tier, setTier] = useState('');
  const [websiteState, setWebsiteState] = useState('');
  const [q, setQ] = useState('');

  // Initialize Leaflet map once
  useEffect(() => {
    if (!mapElRef.current || mapRef.current) return;
    const map = L.map(mapElRef.current, {
      center: [56.952, 24.115],
      zoom: 13,
      zoomControl: true,
    });
    mapRef.current = map;
    markersLayerRef.current = L.layerGroup().addTo(map);

    return () => {
      map.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
      zonesLayerRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  // Sync CartoDB tile layer with theme
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const url =
      resolvedTheme === 'dark'
        ? 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
        : 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png';

    tileLayerRef.current = L.tileLayer(url, {
      attribution: '&copy; OpenStreetMap &copy; CARTO',
      subdomains: 'abcd',
      maxZoom: 19,
    }).addTo(map);
  }, [resolvedTheme]);

  // Load GeoJSON zones
  useEffect(() => {
    api.getGeoZones(dbId).then(setZonesData).catch(() => {});
  }, [dbId, refreshToken]);

  // Render GeoJSON polygons
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !zonesData) return;
    if (zonesLayerRef.current) {
      map.removeLayer(zonesLayerRef.current);
    }
    const layer = L.geoJSON(zonesData.geojson, {
      style: (feature) => {
        const name = feature?.properties?.name;
        const selected = neighborhood && name === neighborhood;
        return {
          color: selected ? '#6366f1' : resolvedTheme === 'dark' ? '#64748b' : '#475569',
          weight: selected ? 2.5 : 1.5,
          fillColor: '#6366f1',
          fillOpacity: selected ? 0.14 : 0.04,
        };
      },
      onEachFeature: (feature, lyr) => {
        const name = String(feature.properties?.name || '');
        const dCnt = zonesData.counts.domainCounts[name] || 0;
        const pCnt = zonesData.counts.placeCounts[name] || 0;
        lyr.bindTooltip(`${name}: ${dCnt} active domains (${pCnt} places)`, {
          sticky: true,
        });
        lyr.on('click', () => {
          setNeighborhood((prev) => (prev === name ? '' : name));
        });
      },
    }).addTo(map);
    zonesLayerRef.current = layer;
  }, [zonesData, neighborhood, resolvedTheme]);

  // Load map points
  useEffect(() => {
    api
      .getMapPoints(dbId, {
        neighborhood,
        category,
        tier,
        website_state: websiteState,
        q,
      })
      .then((res) => setPoints(res.points))
      .catch(() => {});
  }, [dbId, neighborhood, category, tier, websiteState, q, refreshToken]);

  const clusterIndex = useMemo(() => {
    const sc = new Supercluster<{ point: MapPoint }>({
      radius: 48,
      maxZoom: 16,
    });
    sc.load(
      points.map((pt) => ({
        type: 'Feature',
        properties: { point: pt },
        geometry: {
          type: 'Point',
          coordinates: [pt.lon, pt.lat],
        },
      }))
    );
    return sc;
  }, [points]);

  // Render clusters + markers on move/zoom
  useEffect(() => {
    const map = mapRef.current;
    const group = markersLayerRef.current;
    if (!map || !group) return;

    const renderClusters = () => {
      group.clearLayers();
      const b = map.getBounds();
      const zoom = Math.round(map.getZoom());
      const clusters = clusterIndex.getClusters(
        [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
        zoom
      );

      for (const feat of clusters) {
        const [lon, lat] = feat.geometry.coordinates;
        const props = feat.properties as {
          cluster?: boolean;
          cluster_id?: number;
          point_count?: number;
          point?: MapPoint;
        };

        if (props.cluster && props.cluster_id !== undefined) {
          const count = props.point_count || 0;
          const size = count >= 50 ? 36 : count >= 15 ? 30 : 24;
          const icon = L.divIcon({
            className: 'busyscrape-cluster',
            html: `<div style="width:${size}px;height:${size}px;border-radius:9999px;background:#4f46e5;color:#fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid rgba(255,255,255,0.85);box-shadow:0 2px 6px rgba(0,0,0,0.3);">${count}</div>`,
            iconSize: [size, size],
          });
          const m = L.marker([lat, lon], { icon });
          m.on('click', () => {
            const expansionZoom = Math.min(
              clusterIndex.getClusterExpansionZoom(props.cluster_id!),
              17
            );
            map.setView([lat, lon], expansionZoom);
          });
          group.addLayer(m);
        } else if (props.point) {
          const pt = props.point;
          const color =
            colorBy === 'tier'
              ? (pt.lead_tier && TIER_COLORS[pt.lead_tier]) ||
                (pt.domain_key ? '#6366f1' : '#94a3b8')
              : STATE_COLORS[pt.website_state] || '#94a3b8';

          const icon = L.divIcon({
            className: 'busyscrape-pin',
            html: `<div style="width:12px;height:12px;border-radius:9999px;background:${color};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div>`,
            iconSize: [12, 12],
            iconAnchor: [6, 6],
          });

          const m = L.marker([lat, lon], { icon });
          const popupEl = document.createElement('div');
          popupEl.className = 'text-xs space-y-1 min-w-[180px]';
          popupEl.innerHTML = `
            <div style="font-weight:600;font-size:13px;">${escapeHtml(pt.name)}</div>
            <div style="opacity:0.75;">${escapeHtml(pt.neighborhood)} • ${escapeHtml(formatCategory(pt.bucket_category))}</div>
            ${pt.address ? `<div style="opacity:0.7;">${escapeHtml(pt.address)}</div>` : ''}
            ${
              pt.domain_key
                ? `<div style="font-family:monospace;font-size:11px;margin-top:4px;">${escapeHtml(pt.domain_key)}${
                    pt.overall_score !== null ? ` • Score ${pt.overall_score}` : ' • Unrated'
                  }</div>`
                : `<div style="opacity:0.65;font-style:italic;margin-top:4px;">No standalone website</div>`
            }
          `;
          if (pt.domain_key) {
            const btn = document.createElement('button');
            btn.textContent = 'Inspect Domain →';
            btn.style.cssText =
              'margin-top:6px;padding:4px 8px;border-radius:4px;background:#4f46e5;color:#fff;font-size:11px;font-weight:500;cursor:pointer;border:none;';
            btn.onclick = () => onOpenDomain(pt.domain_key!);
            popupEl.appendChild(btn);
          }
          m.bindPopup(popupEl);
          group.addLayer(m);
        }
      }
    };

    renderClusters();
    map.on('moveend zoomend', renderClusters);
    return () => {
      map.off('moveend zoomend', renderClusters);
    };
  }, [clusterIndex, colorBy, onOpenDomain]);

  return (
    <div className="flex flex-col h-[calc(100vh-3.05rem)]">
      {/* Controls bar */}
      <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Filter map places..."
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-7 pr-2 py-1 text-xs w-44"
            />
          </div>
          <select
            value={neighborhood}
            onChange={(e) => setNeighborhood(e.target.value)}
            className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="">Neighborhood: All</option>
            {(facets?.neighborhoods || []).map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="">Category: All</option>
            {(facets?.categories || []).map((c) => (
              <option key={c} value={c}>{formatCategory(c)}</option>
            ))}
          </select>
          <select
            value={tier}
            onChange={(e) => setTier(e.target.value)}
            className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="">Tier: All</option>
            {(facets?.lead_tiers || []).map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <select
            value={websiteState}
            onChange={(e) => setWebsiteState(e.target.value)}
            className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="">Site State: All</option>
            <option value="active_rated">Active (Rated)</option>
            <option value="active_unrated">Active (Unrated)</option>
            <option value="no_website">No Website</option>
            <option value="dead_or_parked">Dead / Parked</option>
            <option value="social_redirect">Social Redirect</option>
            <option value="pending">Pending</option>
          </select>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-slate-400">Color:</span>
            <select
              value={colorBy}
              onChange={(e) => setColorBy(e.target.value as 'tier' | 'website_state')}
              className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
            >
              <option value="tier">Lead Tier</option>
              <option value="website_state">Website Status</option>
            </select>
          </div>
          <span className="font-mono text-slate-500">{points.length} pins</span>
        </div>
      </div>

      {/* Map + Legend */}
      <div className="relative flex-1">
        <div ref={mapElRef} className="w-full h-full" />
        <div className="absolute bottom-4 left-4 z-[400] rounded-lg border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur px-3 py-2 text-[11px] shadow-md space-y-1">
          {colorBy === 'tier' ? (
            <>
              <LegendRow color={TIER_COLORS.hot_lead} label="Hot Lead" />
              <LegendRow color={TIER_COLORS.good_lead} label="Good Lead" />
              <LegendRow color={TIER_COLORS.moderate} label="Moderate" />
              <LegendRow color="#6366f1" label="Active (Unrated)" />
              <LegendRow color="#94a3b8" label="No Website / Low" />
            </>
          ) : (
            <>
              <LegendRow color={STATE_COLORS.active_rated} label="Active (Rated)" />
              <LegendRow color={STATE_COLORS.active_unrated} label="Active (Unrated)" />
              <LegendRow color={STATE_COLORS.no_website} label="No Website" />
              <LegendRow color={STATE_COLORS.dead_or_parked} label="Dead / Parked" />
              <LegendRow color={STATE_COLORS.social_redirect} label="Social Redirect" />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function LegendRow({ color, label }: { color: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: color }} />
      <span>{label}</span>
    </div>
  );
}
