import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  DEFAULT_DB_PATH,
  DIST_DIR,
  HOST,
  PORT,
  STATE_DB_PATH,
  TRUST_PROXY,
} from './config.js';
import { DbManager } from './dbManager.js';
import { createApp } from './routes.js';
import { StateDb } from './stateDb.js';

const dbManager = new DbManager();
const stateDb = new StateDb(STATE_DB_PATH);

const app = createApp({ dbManager, stateDb, trustProxy: TRUST_PROXY });

const uiBuilt = fs.existsSync(path.join(DIST_DIR, 'index.html'));

const server = app.listen(PORT, HOST, () => {
  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? PORT;
  console.log(
    `busyscrape dashboard listening at http://${HOST}:${boundPort} (ui=${uiBuilt ? 'built' : 'api-only'}, db=${DEFAULT_DB_PATH}, state_db=${STATE_DB_PATH})`
  );
  if (!uiBuilt) {
    console.warn(
      'Dashboard frontend build not found (missing dist/index.html). Run "npm --prefix dashboard run build" to serve the UI.'
    );
  }
  if (typeof process.send === 'function') {
    process.send('ready');
  }
});

server.on('error', (err) => {
  console.error('Dashboard server error:', err);
  try {
    stateDb.close();
  } catch {
    // ignore close errors during startup failure
  }
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down busyscrape dashboard...`);

  const forceTimer = setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    server.closeAllConnections?.();
    try {
      stateDb.close();
    } catch {
      // ignore
    }
    process.exit(1);
  }, 4000);
  forceTimer.unref();

  server.close((err) => {
    clearTimeout(forceTimer);
    try {
      stateDb.close();
    } catch {
      // ignore
    }
    process.exit(err ? 1 : 0);
  });
  server.closeIdleConnections?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('message', (msg) => {
  if (msg === 'shutdown') {
    shutdown('PM2 shutdown');
  }
});
