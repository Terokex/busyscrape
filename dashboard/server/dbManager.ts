import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DEFAULT_DB_PATH } from './config.js';

export interface DbEntry {
  id: string;
  label: string;
  path: string;
  exists: boolean;
  isDefault: boolean;
  sizeBytes: number;
  updatedAt: string | null;
}

export interface FreshnessInfo {
  db_id: string;
  exists: boolean;
  signature: string;
  updated_at: string | null;
}

export class DbManager {
  private readonly dataDir: string;
  private readonly defaultDbPath: string;

  constructor(options?: { dataDir?: string; defaultDbPath?: string }) {
    this.dataDir = options?.dataDir ?? DATA_DIR;
    this.defaultDbPath = options?.defaultDbPath ?? DEFAULT_DB_PATH;
  }

  listDatabases(): DbEntry[] {
    const entries = new Map<string, DbEntry>();

    const defaultId = path.basename(this.defaultDbPath);
    entries.set(defaultId, this.inspectFile(defaultId, this.defaultDbPath, true));

    if (fs.existsSync(this.dataDir)) {
      const files = fs.readdirSync(this.dataDir).sort();
      for (const file of files) {
        if (!file.endsWith('.db')) continue;
        if (file === 'dashboard_state.db' || file.endsWith('.state.db')) continue;
        const fullPath = path.join(this.dataDir, file);
        if (!entries.has(file)) {
          entries.set(file, this.inspectFile(file, fullPath, false));
        }
      }
    }

    return Array.from(entries.values()).sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.exists !== b.exists) return a.exists ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
  }

  resolveDb(dbId?: string | null): DbEntry {
    const list = this.listDatabases();
    if (!dbId) return list[0];
    const found = list.find((d) => d.id === dbId);
    if (!found) {
      throw new Error(`Unknown database id: ${dbId}`);
    }
    return found;
  }

  withScraperDb<T>(dbId: string | undefined, fn: (db: DatabaseSync, entry: DbEntry) => T): {
    entry: DbEntry;
    result: T | null;
  } {
    const entry = this.resolveDb(dbId);
    if (!entry.exists) {
      return { entry, result: null };
    }
    const db = new DatabaseSync(entry.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      return { entry, result: fn(db, entry) };
    } finally {
      db.close();
    }
  }

  getFreshness(dbId?: string | null): FreshnessInfo {
    const entry = this.resolveDb(dbId);
    if (!entry.exists) {
      return {
        db_id: entry.id,
        exists: false,
        signature: 'missing',
        updated_at: null,
      };
    }

    const dbStat = fs.statSync(entry.path);
    const walPath = `${entry.path}-wal`;
    let walMtime = 0;
    let walSize = 0;
    if (fs.existsSync(walPath)) {
      const walStat = fs.statSync(walPath);
      walMtime = Math.floor(walStat.mtimeMs);
      walSize = walStat.size;
    }

    const maxMtime = Math.max(Math.floor(dbStat.mtimeMs), walMtime);
    return {
      db_id: entry.id,
      exists: true,
      signature: `${dbStat.size}:${Math.floor(dbStat.mtimeMs)}:${walSize}:${walMtime}`,
      updated_at: new Date(maxMtime).toISOString(),
    };
  }

  private inspectFile(id: string, filePath: string, isDefault: boolean): DbEntry {
    if (!fs.existsSync(filePath)) {
      return {
        id,
        label: isDefault ? `${id} (default)` : id,
        path: filePath,
        exists: false,
        isDefault,
        sizeBytes: 0,
        updatedAt: null,
      };
    }
    const st = fs.statSync(filePath);
    return {
      id,
      label: isDefault ? `${id} (default)` : id,
      path: filePath,
      exists: true,
      isDefault,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  }
}
