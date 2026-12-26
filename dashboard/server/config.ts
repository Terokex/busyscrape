import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Support both tsx (dashboard/server) and compiled (dashboard/dist-server)
export const DASHBOARD_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(DASHBOARD_DIR, '..');
export const DATA_DIR = process.env.BUSYSCRAPE_DATA_DIR
  ? path.resolve(REPO_ROOT, process.env.BUSYSCRAPE_DATA_DIR)
  : path.join(REPO_ROOT, 'data');
export const ZONES_PATH = path.join(REPO_ROOT, 'config', 'riga_zones.geojson');
export const DIST_DIR = path.join(DASHBOARD_DIR, 'dist');

export const DEFAULT_DB_PATH = process.env.BUSYSCRAPE_DB
  ? path.resolve(REPO_ROOT, process.env.BUSYSCRAPE_DB)
  : path.join(DATA_DIR, 'busyscrape.db');

export const STATE_DB_PATH = process.env.BUSYSCRAPE_STATE_DB
  ? path.resolve(REPO_ROOT, process.env.BUSYSCRAPE_STATE_DB)
  : path.join(DATA_DIR, 'dashboard_state.db');

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 3001;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535 || String(parsed) !== raw.trim()) {
    return 3001;
  }
  return parsed;
}

export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'off') return false;
  if (lower === 'true' || lower === 'on') return true;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return trimmed;
}

export const HOST = process.env.HOST || '127.0.0.1';
export const PORT = parsePort(process.env.PORT);
export const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);
