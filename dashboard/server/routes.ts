import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import { DIST_DIR, TRUST_PROXY, ZONES_PATH } from './config.js';
import { DbManager } from './dbManager.js';
import {
  getDomainDetail,
  getFacets,
  getOverview,
  getRunsAndErrors,
  hasTables,
  queryDomains,
  queryMapPoints,
  queryPlaces,
  type DomainListItem,
} from './queries.js';
import { safeJsonParse } from './signals.js';
import { StateDb } from './stateDb.js';

export interface AppDependencies {
  dbManager: DbManager;
  stateDb: StateDb;
  zonesPath?: string;
  distDir?: string;
  trustProxy?: boolean | number | string;
}

function csvEscape(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsv(items: DomainListItem[]): string {
  const headers = [
    'domain_key',
    'primary_name',
    'canonical_url',
    'primary_neighborhood',
    'primary_category',
    'location_count',
    'is_custom_domain',
    'builder_platform',
    'status',
    'cms_platform',
    'uses_https',
    'load_time_ms',
    'overall_score',
    'lead_tier',
    'site_quality_score',
    'business_type',
    'gap_flags',
    'triage_status',
    'starred',
    'tags',
    'notes',
    'summary',
  ];
  const lines = [headers.join(',')];
  for (const item of items) {
    lines.push(
      [
        item.domain_key,
        item.primary_name ?? '',
        item.canonical_url,
        item.primary_neighborhood ?? '',
        item.primary_category ?? '',
        item.location_count,
        item.is_custom_domain,
        item.builder_platform ?? '',
        item.status,
        item.cms_platform ?? '',
        item.uses_https,
        item.load_time_ms ?? '',
        item.overall_score ?? '',
        item.lead_tier ?? '',
        item.site_quality_score ?? '',
        item.business_type ?? '',
        item.gap_flags.join(' | '),
        item.triage_status,
        item.starred,
        item.tags.join(' | '),
        item.notes,
        item.summary ?? '',
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return lines.join('\r\n') + '\r\n';
}

function strParam(val: unknown): string | undefined {
  return typeof val === 'string' ? val : undefined;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  const trustProxy = deps.trustProxy ?? TRUST_PROXY;
  if (trustProxy !== false) {
    app.set('trust proxy', trustProxy);
  }
  app.use(express.json({ limit: '1mb' }));

  const zonesPath = deps.zonesPath ?? ZONES_PATH;
  const distDir = deps.distDir ?? DIST_DIR;

  app.get('/api/health', (_req: Request, res: Response) => {
    try {
      const stateDbOk = deps.stateDb.ping();
      const databases = deps.dbManager.listDatabases();
      const defaultDb = databases.find((d) => d.isDefault);
      const uiBuilt = fs.existsSync(path.join(distDir, 'index.html'));
      res.json({
        status: 'ok',
        uptime_seconds: Math.floor(process.uptime()),
        pid: process.pid,
        ui_built: uiBuilt,
        databases_count: databases.length,
        default_db_exists: Boolean(defaultDb?.exists),
        state_db_ok: stateDbOk,
      });
    } catch (err) {
      res.status(503).json({
        status: 'error',
        error: (err as Error).message,
        state_db_ok: false,
      });
    }
  });

  app.get('/api/databases', (_req: Request, res: Response) => {
    res.json({ databases: deps.dbManager.listDatabases() });
  });

  app.get('/api/meta/freshness', (req: Request, res: Response) => {
    try {
      const info = deps.dbManager.getFreshness(strParam(req.query.db));
      res.json(info);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/meta/facets', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) => getFacets(db, deps.stateDb, e.id)
      );
      res.json({
        db_id: entry.id,
        exists: entry.exists,
        ...(result ?? getFacetsFallback(deps.stateDb, entry.id)),
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/geo/zones', (req: Request, res: Response) => {
    try {
      const geojson = safeJsonParse<Record<string, unknown>>(
        fs.existsSync(zonesPath) ? fs.readFileSync(zonesPath, 'utf8') : '{}',
        { type: 'FeatureCollection', features: [] }
      );
      const { result } = deps.dbManager.withScraperDb(strParam(req.query.db), (db) => {
        const domainCounts: Record<string, number> = {};
        const placeCounts: Record<string, number> = {};
        if (hasTables(db, ['domains'])) {
          for (const r of db
            .prepare(
              "SELECT primary_neighborhood AS n, COUNT(*) AS c FROM domains WHERE status = 'active' GROUP BY primary_neighborhood"
            )
            .all()) {
            if (r.n) domainCounts[String(r.n)] = Number(r.c);
          }
        }
        if (hasTables(db, ['places'])) {
          for (const r of db
            .prepare(
              "SELECT neighborhood AS n, COUNT(*) AS c FROM places WHERE status = 'active' AND is_excluded = 0 GROUP BY neighborhood"
            )
            .all()) {
            if (r.n) placeCounts[String(r.n)] = Number(r.c);
          }
        }
        return { domainCounts, placeCounts };
      });
      res.json({
        geojson,
        counts: result ?? { domainCounts: {}, placeCounts: {} },
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/overview', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) => getOverview(db, deps.stateDb, e.id)
      );
      if (!result) {
        res.json({
          db_id: entry.id,
          exists: false,
          empty: true,
          places: { total: 0, active_included: 0, excluded: 0, with_website: 0, missing_website: 0 },
          domains: {
            total: 0, active: 0, pending: 0, dead: 0, parked: 0,
            redirected_social: 0, excluded_chain: 0, custom_domains: 0, builder_domains: 0,
          },
          rated_domains: 0,
          hot_leads: 0,
          good_leads: 0,
          triage_funnel: [],
          by_neighborhood: [],
          by_category: [],
          by_cms: [],
          by_lead_tier: [],
          score_histogram: [],
          top_gap_flags: [],
        });
        return;
      }
      res.json({ db_id: entry.id, exists: true, ...result });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/domains', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) =>
          queryDomains(db, deps.stateDb, e.id, {
            q: strParam(req.query.q),
            neighborhood: strParam(req.query.neighborhood),
            category: strParam(req.query.category),
            cms: strParam(req.query.cms),
            hosting: strParam(req.query.hosting),
            status: strParam(req.query.status),
            tier: strParam(req.query.tier),
            rated: strParam(req.query.rated),
            triage: strParam(req.query.triage),
            starred: strParam(req.query.starred),
            tag: strParam(req.query.tag),
            gap: strParam(req.query.gap),
            model: strParam(req.query.model),
            min_score: strParam(req.query.min_score),
            max_score: strParam(req.query.max_score),
            sort: strParam(req.query.sort),
            dir: strParam(req.query.dir),
            page: strParam(req.query.page),
            page_size: strParam(req.query.page_size),
          })
      );
      res.json({
        db_id: entry.id,
        exists: entry.exists,
        ...(result ?? { total: 0, page: 1, page_size: 50, items: [] }),
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/domains/export', (req: Request, res: Response) => {
    try {
      const format = strParam(req.query.format) || 'csv';
      const keysParam = strParam(req.query.domain_keys);
      const domainKeys = keysParam
        ? keysParam.split(',').map((k) => k.trim()).filter(Boolean)
        : undefined;

      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) =>
          queryDomains(db, deps.stateDb, e.id, {
            q: strParam(req.query.q),
            neighborhood: strParam(req.query.neighborhood),
            category: strParam(req.query.category),
            cms: strParam(req.query.cms),
            hosting: strParam(req.query.hosting),
            status: strParam(req.query.status),
            tier: strParam(req.query.tier),
            rated: strParam(req.query.rated),
            triage: strParam(req.query.triage),
            starred: strParam(req.query.starred),
            tag: strParam(req.query.tag),
            gap: strParam(req.query.gap),
            model: strParam(req.query.model),
            min_score: strParam(req.query.min_score),
            max_score: strParam(req.query.max_score),
            sort: strParam(req.query.sort),
            dir: strParam(req.query.dir),
            domain_keys: domainKeys,
            page: '1',
            page_size: '10000',
          })
      );
      const items = result?.items ?? [];
      const baseName = entry.id.replace(/\.db$/i, '');

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${baseName}-leads.json"`
        );
        res.send(JSON.stringify(items, null, 2));
        return;
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${baseName}-leads.csv"`
      );
      res.send('\uFEFF' + toCsv(items));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/domain', (req: Request, res: Response) => {
    try {
      const key = strParam(req.query.key);
      if (!key) {
        res.status(400).json({ error: 'Missing query parameter: key' });
        return;
      }
      const { result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) => getDomainDetail(db, deps.stateDb, e.id, key)
      );
      if (!result) {
        res.status(404).json({ error: `Domain not found: ${key}` });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/triage', (req: Request, res: Response) => {
    try {
      const key = strParam(req.query.key);
      if (!key) {
        res.status(400).json({ error: 'Missing query parameter: key' });
        return;
      }
      const entry = deps.dbManager.resolveDb(strParam(req.query.db));
      const updated = deps.stateDb.upsertTriage(entry.id, key, {
        triage_status: req.body?.triage_status,
        starred: req.body?.starred,
        notes: req.body?.notes,
        tags: Array.isArray(req.body?.tags) ? req.body.tags : undefined,
      });
      res.json({ triage: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/triage/bulk', (req: Request, res: Response) => {
    try {
      const entry = deps.dbManager.resolveDb(strParam(req.query.db));
      const domainKeys = Array.isArray(req.body?.domain_keys) ? req.body.domain_keys : [];
      const updatedCount = deps.stateDb.bulkUpdateTriage(entry.id, domainKeys, {
        triage_status: req.body?.triage_status,
        starred: req.body?.starred,
        add_tag: req.body?.add_tag,
        remove_tag: req.body?.remove_tag,
      });
      res.json({ updated: updatedCount });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/presets', (req: Request, res: Response) => {
    try {
      const entry = deps.dbManager.resolveDb(strParam(req.query.db));
      res.json({ presets: deps.stateDb.listPresets(entry.id) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/presets', (req: Request, res: Response) => {
    try {
      const entry = deps.dbManager.resolveDb(strParam(req.query.db));
      const preset = deps.stateDb.savePreset(
        entry.id,
        String(req.body?.name || ''),
        req.body?.filters && typeof req.body.filters === 'object' ? req.body.filters : {}
      );
      res.status(201).json({ preset });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/presets/:id', (req: Request, res: Response) => {
    try {
      const entry = deps.dbManager.resolveDb(strParam(req.query.db));
      const id = Number(req.params.id);
      const deleted = deps.stateDb.deletePreset(entry.id, id);
      res.json({ deleted });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/map/points', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db, e) =>
          queryMapPoints(db, deps.stateDb, e.id, {
            neighborhood: strParam(req.query.neighborhood),
            category: strParam(req.query.category),
            tier: strParam(req.query.tier),
            website_state: strParam(req.query.website_state),
            triage: strParam(req.query.triage),
            q: strParam(req.query.q),
          })
      );
      res.json({ db_id: entry.id, exists: entry.exists, points: result ?? [] });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/places', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db) =>
          queryPlaces(db, {
            q: strParam(req.query.q),
            neighborhood: strParam(req.query.neighborhood),
            category: strParam(req.query.category),
            website: strParam(req.query.website),
            excluded: strParam(req.query.excluded),
            source: strParam(req.query.source),
            status: strParam(req.query.status),
            page: strParam(req.query.page),
            page_size: strParam(req.query.page_size),
          })
      );
      res.json({
        db_id: entry.id,
        exists: entry.exists,
        ...(result ?? {
          total: 0,
          page: 1,
          page_size: 50,
          summary: { total: 0, active_included: 0, missing_website: 0, with_website: 0, excluded: 0 },
          items: [],
        }),
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/runs', (req: Request, res: Response) => {
    try {
      const { entry, result } = deps.dbManager.withScraperDb(
        strParam(req.query.db),
        (db) => getRunsAndErrors(db)
      );
      res.json({
        db_id: entry.id,
        exists: entry.exists,
        ...(result ?? {
          summary: {
            crawl_runs_count: 0,
            rate_runs_count: 0,
            rating_errors_count: 0,
            prompt_tokens: 0,
            cached_tokens: 0,
            completion_tokens: 0,
            total_cost_usd: 0,
            total_cache_hits: 0,
            total_rated_api: 0,
          },
          crawl_runs: [],
          rate_runs: [],
          rating_errors: [],
        }),
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Production static SPA fallback
  const indexHtml = path.join(distDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          if (filePath === indexHtml) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml);
    });
  } else {
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res
        .status(503)
        .type('text/plain')
        .send(
          'Dashboard frontend is not built (missing dist/index.html). Run "npm --prefix dashboard run build" and restart.'
        );
    });
  }

  return app;
}

function getFacetsFallback(stateDb: StateDb, dbId: string) {
  return {
    neighborhoods: [],
    categories: [],
    cms_platforms: [],
    statuses: [],
    lead_tiers: ['hot_lead', 'good_lead', 'moderate', 'low_priority', 'skip'],
    triage_statuses: ['new', 'shortlisted', 'contacted', 'replied', 'won', 'ignored'],
    models: [],
    gap_flags: [],
    tags: stateDb.listAllTags(dbId),
  };
}
