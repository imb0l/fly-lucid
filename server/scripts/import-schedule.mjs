// Import scheduled departures from FR24 harvests into scheduled_flights.
// Scans every data/fr24-*.json file recursively for objects with flt|orig|dest|schedDep
// (schedule snapshots and harvest arrays both qualify; rows with realDep are
// actuals and are imported too — the schedule time is still authoritative).
//
// Inserts are OR IGNORE against the (flt, orig, dest, sched_ts) primary key, so
// re-running only reports what is new and never overwrites an existing row.
//
// Run `pnpm -C server build` first; it imports server/dist.
// Usage: node server/scripts/import-schedule.mjs [dbPath]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DATA_DIR = path.join(ROOT, 'data');
// Only FR24 capture files may contribute schedule legs; board-*/backtest-* are generated output.
const SOURCE_FILE = /^fr24-.*\.json$/i;

const dbPath = process.argv[2] ?? path.join(ROOT, 'server/data/fly.db');
const { openDb } = await import(pathToFileURL(path.join(ROOT, 'server/dist/db/db.js')).href);
const db = openDb(dbPath);

// --- scan ---------------------------------------------------------------
function* jsonFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* jsonFiles(full);
    else if (entry.isFile() && SOURCE_FILE.test(entry.name)) yield full;
  }
}

const isScheduleRow = (r) =>
  r && typeof r === 'object' &&
  typeof r.flt === 'string' && r.flt.trim() !== '' &&
  typeof r.orig === 'string' && r.orig.trim() !== '' &&
  typeof r.dest === 'string' && r.dest.trim() !== '' &&
  typeof r.schedDep === 'number' && Number.isFinite(r.schedDep);

let filesScanned = 0;
let rowsScanned = 0;
const insert = db.prepare(
  `INSERT OR IGNORE INTO scheduled_flights (flt, orig, dest, sched_ts, source, fetched_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
let inserted = 0;

db.transaction(() => {
  for (const file of jsonFiles(DATA_DIR)) {
    filesScanned += 1;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      console.error(`skip unreadable ${path.relative(ROOT, file)}: ${err.message}`);
      continue;
    }
    const source = path.relative(ROOT, file);
    const fetchedAt = Math.floor(fs.statSync(file).mtimeMs / 1000);
    const walk = (node) => {
      if (isScheduleRow(node)) {
        rowsScanned += 1;
        const res = insert.run(
          node.flt.trim(),
          node.orig.trim(),
          node.dest.trim(),
          node.schedDep,
          source,
          fetchedAt,
        );
        inserted += res.changes;
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      } else if (node && typeof node === 'object') {
        for (const key of Object.keys(node)) walk(node[key]);
      }
    };
    walk(parsed);
  }
})();

// --- report -------------------------------------------------------------
const uniqueLegs = db.prepare('SELECT COUNT(*) AS n FROM scheduled_flights').get().n;
console.log(JSON.stringify({ filesScanned, rowsScanned, inserted, uniqueLegs }, null, 2));
db.close();
