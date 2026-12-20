#!/usr/bin/env node
// Evaluate server/dist/model/forecast.js on historical observed DEP events,
// one pass per mode (base | rotation | schedule | adaptive | all). Run
// `pnpm -C server build` first so dist matches the phase-one flags.
// Usage: node server/scripts/evaluate-levers.mjs [--db server/data/fly.db]
//   [--horizon 60] [--at prior|actual|sched] [--issue sched|actual]
//   [--from ISO] [--to ISO]
//   [--modes base,rotation,schedule,adaptive,all] [--csv path]
// Default --issue sched matches the live snapshot horizon: issue time is
// scheduled departure minus horizon. Targets without a linked scheduled_ts
// are excluded because they cannot be issued at a scheduled horizon without
// looking past the actual departure. --issue actual is the old diagnostic
// that looks at data up to horizon before the observed actual; it is leaky
// on delayed flights.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const HORIZON_MIN = Number(opt('horizon', '60'));
const AT_MODE = opt('at', 'prior');
const ISSUE_MODE = opt('issue', 'sched');
const FROM_ARG = opt('from', null);
const TO_ARG = opt('to', null);
const CSV_PATH = opt('csv', null);
const DB_PATH = opt('db', path.join(ROOT, 'server/data/fly.db'));
const LOOKBACK_DAYS = 28;

const MODE_FLAGS = {
  base: { enableRotationModel: false, enableScheduleAnchor: false, enableAdaptiveDelay: false },
  rotation: { enableRotationModel: true, enableScheduleAnchor: false, enableAdaptiveDelay: false },
  schedule: { enableRotationModel: false, enableScheduleAnchor: true, enableAdaptiveDelay: false },
  adaptive: { enableRotationModel: false, enableScheduleAnchor: false, enableAdaptiveDelay: true },
  all: { enableRotationModel: true, enableScheduleAnchor: true, enableAdaptiveDelay: true },
};
const modesArg = String(opt('modes', 'base')).split(',').map((s) => s.trim()).filter(Boolean);
const unknown = modesArg.filter((m) => !(m in MODE_FLAGS));
if (
  !Number.isFinite(HORIZON_MIN) || HORIZON_MIN <= 0 ||
  !['prior', 'actual', 'sched'].includes(AT_MODE) ||
  !['sched', 'actual'].includes(ISSUE_MODE) ||
  unknown.length
) {
  console.error('usage: evaluate-levers.mjs [--db path] [--horizon minutes] [--at prior|actual|sched] [--issue sched|actual] [--from ISO] [--to ISO] [--modes base,rotation,schedule,adaptive,all] [--csv path]');
  process.exit(2);
}
const modes = [...new Set(modesArg)];

const fromTs = FROM_ARG ? Math.floor(new Date(FROM_ARG).getTime() / 1000) : null;
const toTs = TO_ARG ? Math.floor(new Date(TO_ARG).getTime() / 1000) : null;
if (FROM_ARG && !Number.isFinite(fromTs)) { console.error(`bad --from: ${FROM_ARG}`); process.exit(2); }
if (TO_ARG && !Number.isFinite(toTs)) { console.error(`bad --to: ${TO_ARG}`); process.exit(2); }

const require = createRequire(path.join(ROOT, 'server/package.json'));
const Database = require('better-sqlite3');
const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
const F = await import(pathToFileURL(path.join(ROOT, 'server/dist/model/forecast.js')).href);

// Unique observed DEP events in the window, oldest first.
const events = db
  .prepare(
    `SELECT flt, airport AS orig, dest, ts, sched_ts, airline
       FROM events
      WHERE kind = 'DEP' AND flt IS NOT NULL AND dest IS NOT NULL
        ${fromTs !== null ? 'AND ts >= :fromTs' : ''}
        ${toTs !== null ? 'AND ts <= :toTs' : ''}
      ORDER BY ts ASC, flt ASC, airport ASC, dest ASC`,
  )
  .all({ ...(fromTs !== null ? { fromTs } : {}), ...(toTs !== null ? { toTs } : {}) });

const seen = new Set();
const targets = [];
for (const ev of events) {
  const key = `${ev.flt}|${ev.orig}|${ev.dest}|${ev.ts}`;
  if (seen.has(key)) continue;
  seen.add(key);
  if (ISSUE_MODE === 'sched') {
    if (ev.sched_ts === null || ev.sched_ts === undefined) continue;
    const scheduledIssue = ev.sched_ts - HORIZON_MIN * 60;
    if (scheduledIssue >= ev.ts) continue;
  }
  targets.push(ev);
}

const median = (sortedAsc) =>
  sortedAsc.length ? sortedAsc[Math.floor((sortedAsc.length - 1) / 2)] : null;
const round1 = (v) => (v === null || !Number.isFinite(v) ? null : +v.toFixed(1));

function summarize(scored) {
  const n = scored.length;
  const base = { scored: n, mae: null, medianAbs: null, bias: null, maxAbsError: null, coveragePct: null, meanWidth: null, safeByLatePct: null, fractionOver60Min: null, fractionOver120Min: null };
  if (!n) return base;
  const errs = scored.map((s) => s.err);
  const absErrs = errs.map(Math.abs).sort((a, b) => a - b);
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const covered = scored.filter((s) => s.covered).length;
  const late = scored.filter((s) => s.late).length;
  return {
    scored: n,
    mae: round1(avg(absErrs)),
    medianAbs: round1(absErrs[Math.floor((absErrs.length - 1) / 2)]),
    bias: round1(avg(errs)),
    maxAbsError: round1(absErrs[absErrs.length - 1]),
    coveragePct: round1((100 * covered) / n),
    meanWidth: round1(avg(scored.map((s) => s.candidate.p90 - s.candidate.p10))),
    safeByLatePct: round1((100 * late) / n),
    fractionOver60Min: round1((100 * absErrs.filter((e) => e > 60).length) / n),
    fractionOver120Min: round1((100 * absErrs.filter((e) => e > 120).length) / n),
  };
}

function dayStartOf(ts) {
  const [Y, M, D] = F.watDateStr(ts).split('-').map(Number);
  return Date.UTC(Y, M - 1, D) / 1000 - 3600;
}

const csvRows = CSV_PATH ? ['mode,flt,orig,dest,day,actual_ts,p10,p50,p90,safe_by,act_min,error,covered,late'] : [];

const scoredByMode = new Map();
const results = modes.map((mode) => {
  const flags = MODE_FLAGS[mode];
  const scored = [];
  let candidateHits = 0;
  let missingCandidates = 0;
  for (const ev of targets) {
    const actualTs = ev.ts;
    const hasSched = ev.sched_ts !== null && ev.sched_ts !== undefined;
    const issue =
      (ISSUE_MODE === 'sched' && hasSched ? ev.sched_ts : actualTs) -
      HORIZON_MIN * 60;
    const samples = F.depSamples(db, ev.orig, ev.dest, ev.flt, issue - LOOKBACK_DAYS * 86400, issue, null);
    const actMin = F.minuteOfDayWat(actualTs);
    let atMin = actMin;
    if (AT_MODE === 'prior') {
      atMin = median(samples.map((ts) => F.minuteOfDayWat(ts)).sort((a, b) => a - b)) ?? actMin;
    } else if (AT_MODE === 'sched') {
      atMin = hasSched ? F.minuteOfDayWat(ev.sched_ts) : actMin;
    }
    const result = F.forecast(db, {
      origin: ev.orig,
      dest: ev.dest,
      dateWat: ISSUE_MODE === 'sched' && hasSched ? F.watDateStr(ev.sched_ts) : F.watDateStr(actualTs),
      atMin,
      nowSec: issue,
      feedStale: true,
      ...flags,
    });
    const candidate = result.candidates.find((c) => c.flightNo === ev.flt);
    if (!candidate) {
      missingCandidates += 1;
      continue;
    }
    candidateHits += 1;
    const err = actMin - candidate.p50;
    const covered = actMin >= candidate.p10 && actMin <= candidate.p90;
    const late = dayStartOf(actualTs) + candidate.safeBy * 60 > actualTs;
    scored.push({ ev, candidate, err, covered, late });
    if (CSV_PATH) {
      csvRows.push(
        [
          mode,
          ev.flt,
          ev.orig,
          ev.dest,
          F.watDateStr(actualTs),
          new Date(actualTs * 1000).toISOString(),
          candidate.p10,
          candidate.p50,
          candidate.p90,
          candidate.safeBy,
          actMin,
          round1(err),
          covered ? '1' : '0',
          late ? '1' : '0',
        ].join(','),
      );
    }
  }
  const metrics = summarize(scored);
  const kanScored = scored.filter((s) => s.ev.orig === 'KAN' || s.ev.dest === 'KAN');
  const result = {
    mode,
    horizon: HORIZON_MIN,
    atMode: AT_MODE,
    issueMode: ISSUE_MODE,
    from: FROM_ARG,
    to: TO_ARG,
    targets: targets.length,
    candidateHits,
    missingCandidates,
    ...metrics,
    kan: { scored: kanScored.length, ...summarize(kanScored) },
  };
  scoredByMode.set(mode, scored);
  return result;
});

db.close();

// All modes must have scored the same set of targets; mode-independent key.
const keyOf = (s) => `${s.ev.flt}|${s.ev.orig}|${s.ev.dest}|${s.ev.ts}`;
const scoredSets = new Map([...scoredByMode].map(([mode, rows]) => [mode, rows.map(keyOf).sort()]));
const [refMode, refKeys] = scoredSets.entries().next().value;
for (const [mode, keys] of scoredSets) {
  if (mode === refMode) continue;
  if (keys.length !== refKeys.length) {
    console.error(`scored target sets differ between modes: ${refMode} has ${refKeys.length}, ${mode} has ${keys.length}`);
    process.exit(1);
  }
  const onlyInRef = refKeys.filter((k) => !keys.includes(k));
  const onlyInMode = keys.filter((k) => !refKeys.includes(k));
  if (onlyInRef.length || onlyInMode.length) {
    console.error(`scored target sets differ between modes ${refMode} and ${mode}:`);
    for (const k of onlyInRef) console.error(`  scored in ${refMode} only: ${k}`);
    for (const k of onlyInMode) console.error(`  scored in ${mode} only: ${k}`);
    process.exit(1);
  }
}

if (CSV_PATH) {
  fs.writeFileSync(path.isAbsolute(CSV_PATH) ? CSV_PATH : path.join(ROOT, CSV_PATH), csvRows.join('\n') + '\n');
}

console.log(JSON.stringify(results, null, 2));
