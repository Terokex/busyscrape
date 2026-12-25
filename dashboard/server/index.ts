import { HOST, PORT, STATE_DB_PATH } from './config.js';
import { DbManager } from './dbManager.js';
import { createApp } from './routes.js';
import { StateDb } from './stateDb.js';

const dbManager = new DbManager();
const stateDb = new StateDb(STATE_DB_PATH);

const app = createApp({ dbManager, stateDb });

const server = app.listen(PORT, HOST, () => {
  console.log(`busyscrape dashboard API listening at http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => {
    stateDb.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
