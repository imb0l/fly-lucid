import { openDb } from './db/db.js';
import { seedAirports } from './db/seed-airports.js';
import { DEFAULT_WEATHER_POLL_MS, runWeatherPoller } from './ingest/weather.js';

const dbPath = process.env.DB_PATH ?? './data/fly.db';
const pollMs =
  process.env.WEATHER_POLL_MS === undefined
    ? DEFAULT_WEATHER_POLL_MS
    : Number(process.env.WEATHER_POLL_MS);

const controller = new AbortController();
let stopping = false;

function stop(signal: NodeJS.Signals): void {
  if (stopping) {
    return;
  }
  stopping = true;
  console.log(`weather: received ${signal}, shutting down`);
  controller.abort();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const db = openDb(dbPath);
seedAirports(db);

try {
  await runWeatherPoller({ db, intervalMs: pollMs, signal: controller.signal });
  db.close();
  process.exit(0);
} catch (error) {
  console.error(`weather: ${error instanceof Error ? error.message : String(error)}`);
  db.close();
  process.exit(1);
}
