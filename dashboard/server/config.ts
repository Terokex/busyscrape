import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Support both tsx (dashboard/server) and compiled (dashboard/dist-server)
export const DASHBOARD_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(DASHBOARD_DIR, '..');
export const DATA_DIR = path.join(REPO_ROOT, 'data');
export const ZONES_PATH = path.join(REPO_ROOT, 'config', 'riga_zones.geojson');
export const DIST_DIR = path.join(DASHBOARD_DIR, 'dist');

export const DEFAULT_DB_PATH = process.env.BUSYSCRAPE_DB
  ? path.resolve(REPO_ROOT, process.env.BUSYSCRAPE_DB)
  : path.join(DATA_DIR, 'busyscrape.db');

export const STATE_DB_PATH = process.env.BUSYSCRAPE_STATE_DB
  ? path.resolve(REPO_ROOT, process.env.BUSYSCRAPE_STATE_DB)
  : path.join(DATA_DIR, 'dashboard_state.db');

export const HOST = process.env.HOST || '127.0.0.1';
export const PORT = Number(process.env.PORT || 3001);
