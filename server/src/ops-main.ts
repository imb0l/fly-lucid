import { openDb } from './db/db.js';
import { DEFAULT_OPS_POLL_MS, runOpsPoller } from './ingest/aviation-weather.js';

const dbPath = process.env.DB_PATH ?? './data/fly.db';
const pollMs =
  process.env.OPS_POLL_MS === undefined
    ? DEFAULT_OPS_POLL_MS
    : Number(process.env.OPS_POLL_MS);

const controller = new AbortController();
let stopping = false;

function stop(signal: NodeJS.Signals): void {
  if (stopping) {
    return;
  }
  stopping = true;
  console.log(`ops: received ${signal}, shutting down`);
  controller.abort();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const db = openDb(dbPath);

try {
  await runOpsPoller({ db, intervalMs: pollMs, signal: controller.signal });
  db.close();
  process.exit(0);
} catch (error) {
  console.error(`ops: ${error instanceof Error ? error.message : String(error)}`);
  db.close();
  process.exit(1);
}
