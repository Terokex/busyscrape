'use strict';

const path = require('node:path');

const DASHBOARD_DIR = path.resolve(__dirname, 'dashboard');
const SCRIPT_PATH = path.join(DASHBOARD_DIR, 'dist-server', 'index.js');

const optionalEnv = {};
for (const key of [
  'BUSYSCRAPE_DB',
  'BUSYSCRAPE_STATE_DB',
  'BUSYSCRAPE_DATA_DIR',
  'TRUST_PROXY',
]) {
  if (process.env[key] !== undefined && process.env[key] !== '') {
    optionalEnv[key] = process.env[key];
  }
}

module.exports = {
  apps: [
    {
      name: process.env.PM2_APP_NAME || 'busyscrape-dashboard',
      cwd: DASHBOARD_DIR,
      script: SCRIPT_PATH,
      interpreter: 'node',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 2000,
      max_memory_restart: '512M',
      kill_timeout: 5000,
      wait_ready: true,
      listen_timeout: 10000,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production',
        HOST: process.env.HOST || '0.0.0.0',
        PORT: process.env.PORT || '3001',
        ...optionalEnv,
      },
      env_local: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: process.env.PORT || '3001',
        ...optionalEnv,
      },
    },
  ],
};
