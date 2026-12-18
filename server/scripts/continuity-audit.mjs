// Continuity audit: read-only summary of poller coverage, event capture, weather
// fetches, forecast model issuance, and the largest poll gaps per WAT day.
//
// Usage:
//   node server/scripts/continuity-audit.mjs [--db server/data/fly.db] [--days 14] [--now <epoch-seconds>]
//
// The script never writes to the database; it opens it readonly and prints JSON
// to stdout.

import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(ROOT, 'server/package.json'));
const Database = require('better-sqlite3');

function parseArgs(argv) {
  const args = { db: 'server/data/fly.db', days: 14, now: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db') {
      args.db = argv[++i];
    } else if (arg === '--days') {
      args.days = Number(argv[++i]);
    } else if (arg === '--now') {
      args.now = Number(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node server/scripts/continuity-audit.mjs [--db path] [--days N] [--now epoch-seconds]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(args.days) || args.days <= 0) {
    console.error(`invalid --days: ${String(args.days)}`);
    process.exit(2);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

const dbPath = path.isAbsolute(args.db) ? args.db : path.join(ROOT, args.db);
const db = new Database(dbPath, { readonly: true, fileMustExist: true });

const nowSec = args.now !== null ? args.now : Math.floor(Date.now() / 1000);
if (!Number.isFinite(nowSec) || nowSec <= 0) {
  console.error(`invalid --now: ${String(args.now)}`);
  process.exit(2);
}

// A WAT (UTC+1) calendar day for a unix timestamp.
const WAT_OFFSET = 3600;
const watDayStart = (ts) => Math.floor((ts + WAT_OFFSET) / 86_400) * 86_400 - WAT_OFFSET;
const toIso = (ts) => new Date(ts * 1000).toISOString();

const lastDayStart = watDayStart(nowSec);
const firstDayStart = watDayStart(lastDayStart - (args.days - 1) * 86_400);
// Exclusive end; clamped to now so future downtime is never reported as a gap.
const windowEnd = Math.min(lastDayStart + 86_400, nowSec);

const days = [];
for (let dayStart = firstDayStart; dayStart < windowEnd; dayStart += 86_400) {
  const dayEnd = dayStart + 86_400;
  const countEvents = (kind) =>
    db
      .prepare('SELECT count(*) AS n FROM events WHERE kind = ? AND ts >= ? AND ts < ?')
      .get(kind, dayStart, dayEnd)?.n ?? 0;
  const pollRow = db
    .prepare('SELECT coalesce(sum(ok = 1), 0) AS ok, coalesce(sum(ok = 0), 0) AS fail FROM poll_log WHERE ts >= ? AND ts < ?')
    .get(dayStart, dayEnd);
  const weatherFetches =
    db
      .prepare('SELECT count(DISTINCT fetched_at) AS n FROM weather_forecast WHERE fetched_at >= ? AND fetched_at < ?')
      .get(dayStart, dayEnd)?.n ?? 0;

  days.push({
    day: toIso(dayStart),
    depEvents: countEvents('DEP'),
    arrEvents: countEvents('ARR'),
    pollOk: pollRow?.ok ?? 0,
    pollFail: pollRow?.fail ?? 0,
    weatherFetches,
    missingPoll: (pollRow?.ok ?? 0) === 0,
  });
}

// Largest gaps between consecutive successful polls (window edges count as
// anchors so a dead poller at either end shows up).
const okTs = db
  .prepare('SELECT ts FROM poll_log WHERE ok = 1 AND ts >= ? AND ts < ? ORDER BY ts')
  .all(firstDayStart, windowEnd)
  .map((r) => r.ts);
const anchors = [firstDayStart, ...okTs, windowEnd];
const gaps = [];
for (let i = 1; i < anchors.length; i++) {
  const gapSec = anchors[i] - anchors[i - 1];
  if (gapSec > 0) {
    gaps.push({ gapSec, startIso: toIso(anchors[i - 1]), endIso: toIso(anchors[i]) });
  }
}
gaps.sort((a, b) => b.gapSec - a.gapSec);
const largestPollGaps = gaps.slice(0, 5);

const models = db
  .prepare(
    `SELECT model_version AS modelVersion, count(*) AS count,
            min(issued_at) AS minIssuedAt, max(issued_at) AS maxIssuedAt
       FROM forecast_log
      WHERE issued_at >= ? AND issued_at < ?
      GROUP BY model_version
      ORDER BY model_version`,
  )
  .all(firstDayStart, windowEnd)
  .map((r) => ({
    modelVersion: r.modelVersion,
    count: r.count,
    minIssuedAtIso: toIso(r.minIssuedAt),
    maxIssuedAtIso: toIso(r.maxIssuedAt),
  }));

db.close();

process.stdout.write(
  `${JSON.stringify(
    {
      windowStartIso: toIso(firstDayStart),
      windowEndIso: toIso(windowEnd),
      days,
      largestPollGaps,
      models,
    },
    null,
    2,
  )}\n`,
);
