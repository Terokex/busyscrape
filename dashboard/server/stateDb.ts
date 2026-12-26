import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DB_PATH } from './config.js';
import { TRIAGE_STATUSES, type TriageStatus } from './signals.js';

export interface TriageRecord {
  domain_key: string;
  triage_status: TriageStatus;
  starred: boolean;
  notes: string;
  tags: string[];
  updated_at: string | null;
}

export interface SavedPreset {
  id: number;
  name: string;
  filters: Record<string, string>;
  created_at: string;
  updated_at: string;
}

const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS domain_triage (
  db_id TEXT NOT NULL,
  domain_key TEXT NOT NULL,
  triage_status TEXT NOT NULL DEFAULT 'new',
  starred INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (db_id, domain_key)
);

CREATE TABLE IF NOT EXISTS domain_tags (
  db_id TEXT NOT NULL,
  domain_key TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (db_id, domain_key, tag)
);

CREATE INDEX IF NOT EXISTS idx_domain_tags_db_tag
  ON domain_tags(db_id, tag);

CREATE TABLE IF NOT EXISTS saved_presets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  db_id TEXT NOT NULL,
  name TEXT NOT NULL,
  filters_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(db_id, name)
);
`;

function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase().slice(0, 40);
}

export class StateDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = STATE_DB_PATH) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(STATE_SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get();
    return Boolean(row && Number(row.ok) === 1);
  }

  getTriageMap(dbId: string): Map<string, TriageRecord> {
    const map = new Map<string, TriageRecord>();
    const rows = this.db
      .prepare('SELECT domain_key, triage_status, starred, notes, updated_at FROM domain_triage WHERE db_id = ?')
      .all(dbId);

    for (const r of rows) {
      const key = String(r.domain_key);
      map.set(key, {
        domain_key: key,
        triage_status: (r.triage_status as TriageStatus) || 'new',
        starred: Boolean(r.starred),
        notes: String(r.notes || ''),
        tags: [],
        updated_at: (r.updated_at as string) || null,
      });
    }

    const tagRows = this.db
      .prepare('SELECT domain_key, tag FROM domain_tags WHERE db_id = ? ORDER BY tag ASC')
      .all(dbId);

    for (const tr of tagRows) {
      const key = String(tr.domain_key);
      let rec = map.get(key);
      if (!rec) {
        rec = {
          domain_key: key,
          triage_status: 'new',
          starred: false,
          notes: '',
          tags: [],
          updated_at: null,
        };
        map.set(key, rec);
      }
      rec.tags.push(String(tr.tag));
    }

    return map;
  }

  getDomainTriage(dbId: string, domainKey: string): TriageRecord {
    const row = this.db
      .prepare('SELECT triage_status, starred, notes, updated_at FROM domain_triage WHERE db_id = ? AND domain_key = ?')
      .get(dbId, domainKey);
    const tagRows = this.db
      .prepare('SELECT tag FROM domain_tags WHERE db_id = ? AND domain_key = ? ORDER BY tag ASC')
      .all(dbId, domainKey);

    return {
      domain_key: domainKey,
      triage_status: (row?.triage_status as TriageStatus) || 'new',
      starred: Boolean(row?.starred),
      notes: String(row?.notes || ''),
      tags: tagRows.map((t) => String(t.tag)),
      updated_at: (row?.updated_at as string) || null,
    };
  }

  upsertTriage(
    dbId: string,
    domainKey: string,
    patch: {
      triage_status?: string;
      starred?: boolean;
      notes?: string;
      tags?: string[];
    }
  ): TriageRecord {
    if (patch.triage_status !== undefined && !TRIAGE_STATUSES.includes(patch.triage_status as TriageStatus)) {
      throw new Error(`Invalid triage_status: ${patch.triage_status}`);
    }

    const current = this.getDomainTriage(dbId, domainKey);
    const nextStatus = (patch.triage_status as TriageStatus | undefined) ?? current.triage_status;
    const nextStarred = patch.starred !== undefined ? patch.starred : current.starred;
    const nextNotes = patch.notes !== undefined ? patch.notes : current.notes;
    const ts = nowIso();

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO domain_triage (db_id, domain_key, triage_status, starred, notes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(db_id, domain_key) DO UPDATE SET
             triage_status = excluded.triage_status,
             starred = excluded.starred,
             notes = excluded.notes,
             updated_at = excluded.updated_at`
        )
        .run(dbId, domainKey, nextStatus, nextStarred ? 1 : 0, nextNotes, ts);

      if (patch.tags !== undefined) {
        this.db.prepare('DELETE FROM domain_tags WHERE db_id = ? AND domain_key = ?').run(dbId, domainKey);
        const uniqueTags = [...new Set(patch.tags.map(normalizeTag).filter(Boolean))];
        const insTag = this.db.prepare(
          'INSERT OR IGNORE INTO domain_tags (db_id, domain_key, tag, created_at) VALUES (?, ?, ?, ?)'
        );
        for (const tag of uniqueTags) {
          insTag.run(dbId, domainKey, tag, ts);
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getDomainTriage(dbId, domainKey);
  }

  bulkUpdateTriage(
    dbId: string,
    domainKeys: string[],
    action: {
      triage_status?: string;
      starred?: boolean;
      add_tag?: string;
      remove_tag?: string;
    }
  ): number {
    if (action.triage_status !== undefined && !TRIAGE_STATUSES.includes(action.triage_status as TriageStatus)) {
      throw new Error(`Invalid triage_status: ${action.triage_status}`);
    }
    const keys = [...new Set(domainKeys.filter(Boolean))];
    if (keys.length === 0) return 0;
    const ts = nowIso();

    this.db.exec('BEGIN');
    try {
      for (const key of keys) {
        if (action.triage_status !== undefined || action.starred !== undefined) {
          const cur = this.getDomainTriage(dbId, key);
          const nextStatus = (action.triage_status as TriageStatus | undefined) ?? cur.triage_status;
          const nextStarred = action.starred !== undefined ? action.starred : cur.starred;
          this.db
            .prepare(
              `INSERT INTO domain_triage (db_id, domain_key, triage_status, starred, notes, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(db_id, domain_key) DO UPDATE SET
                 triage_status = excluded.triage_status,
                 starred = excluded.starred,
                 updated_at = excluded.updated_at`
            )
            .run(dbId, key, nextStatus, nextStarred ? 1 : 0, cur.notes, ts);
        }
        if (action.add_tag) {
          const tag = normalizeTag(action.add_tag);
          if (tag) {
            this.db
              .prepare('INSERT OR IGNORE INTO domain_tags (db_id, domain_key, tag, created_at) VALUES (?, ?, ?, ?)')
              .run(dbId, key, tag, ts);
          }
        }
        if (action.remove_tag) {
          const tag = normalizeTag(action.remove_tag);
          if (tag) {
            this.db
              .prepare('DELETE FROM domain_tags WHERE db_id = ? AND domain_key = ? AND tag = ?')
              .run(dbId, key, tag);
          }
        }
      }
      this.db.exec('COMMIT');
      return keys.length;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listAllTags(dbId: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT tag FROM domain_tags WHERE db_id = ? ORDER BY tag ASC')
      .all(dbId);
    return rows.map((r) => String(r.tag));
  }

  listPresets(dbId: string): SavedPreset[] {
    const rows = this.db
      .prepare('SELECT id, name, filters_json, created_at, updated_at FROM saved_presets WHERE db_id = ? ORDER BY name ASC')
      .all(dbId);
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      filters: JSON.parse(String(r.filters_json || '{}')) as Record<string, string>,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));
  }

  savePreset(dbId: string, name: string, filters: Record<string, string>): SavedPreset {
    const cleanName = name.trim().slice(0, 60);
    if (!cleanName) throw new Error('Preset name is required');
    const ts = nowIso();
    const json = JSON.stringify(filters);
    this.db
      .prepare(
        `INSERT INTO saved_presets (db_id, name, filters_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(db_id, name) DO UPDATE SET
           filters_json = excluded.filters_json,
           updated_at = excluded.updated_at`
      )
      .run(dbId, cleanName, json, ts, ts);

    const row = this.db
      .prepare('SELECT id, name, filters_json, created_at, updated_at FROM saved_presets WHERE db_id = ? AND name = ?')
      .get(dbId, cleanName);

    return {
      id: Number(row!.id),
      name: String(row!.name),
      filters: JSON.parse(String(row!.filters_json)) as Record<string, string>,
      created_at: String(row!.created_at),
      updated_at: String(row!.updated_at),
    };
  }

  deletePreset(dbId: string, id: number): boolean {
    const res = this.db.prepare('DELETE FROM saved_presets WHERE db_id = ? AND id = ?').run(dbId, id);
    return res.changes > 0;
  }
}
