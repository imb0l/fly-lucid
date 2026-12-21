#!/usr/bin/env node
// Score live snapshot forecasts in an exact prospective window (T, T+24h].
// Usage: node server/scripts/score-goal-window.mjs --day YYYY-MM-DD[,YYYY-MM-DD] --start ISO [--horizon 60|120|both] [--include-lock --lock-label <label>] [--out path]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const ROOT = process.env.FLY_LUCID_ROOT ? path.resolve(process.env.FLY_LUCID_ROOT) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt; };
const day = opt('day', null);
const startIso = opt('start', null);
const days = String(day ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (!days.length || days.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d)) || !startIso) { console.error('usage: score-goal-window.mjs --day YYYY-MM-DD[,YYYY-MM-DD] --start ISO [--horizon 60|120|both] [--include-lock --lock-label <label>] [--out path]'); process.exit(2); }
const horizonArg = opt('horizon', '60');
const includeLock = argv.includes('--include-lock');
const lockLabel = opt('lock-label', null);
if (includeLock && (!lockLabel || !/^[a-z0-9-]+$/.test(lockLabel))) { console.error('--include-lock requires --lock-label <label> (a-z, 0-9, hyphen)'); process.exit(2); }
const validityGate = !argv.includes('--no-validity-gate');
const boardLabel = opt('board-label', null) ?? (includeLock && lockLabel ? lockLabel.replace(/-preflight$/, '') : null);
const snapshotKeys = new Set();
const earlySnapshots = [];
const startTs = Math.floor(new Date(startIso).getTime() / 1000);
const endTs = startTs + 86400;
const dayStartOf = (dstr) => { const [Y, M, D] = dstr.split('-').map(Number); return Date.UTC(Y, M - 1, D) / 1000 - 3600; };
const toMin = (hm) => { const p = String(hm).split(':').map(Number); return p.length === 2 ? p[0] * 60 + p[1] : null; };
const rows = [];
for (const oneDay of days) {
  const ds0 = dayStartOf(oneDay);
  const csvPath = path.join(ROOT, `docs/forecast/live-snapshots-${oneDay}.csv`);
  if (!fs.existsSync(csvPath)) { console.error(`missing ${csvPath}`); process.exit(1); }
  const [header, ...lines] = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
  const cols = header.split(',');
  const idx = (n) => cols.indexOf(n);
  for (const line of lines) {
    if (!line.trim()) continue;
    const c = line.split(',');
    const horizon = Number(c[idx('horizon_min')]);
    const schedMin = toMin(c[idx('sched_wat')]);
    const schedTs = ds0 + schedMin * 60;
    if (!(schedTs > startTs) || schedTs > endTs) continue;
    snapshotKeys.add(`${horizon}|${c[idx('flt')]}|${c[idx('orig')]}|${c[idx('dest')]}|${c[idx('sched_wat')]}`);
    const capturedAt = Number(c[idx('captured_at_ts')]);
    if (capturedAt < startTs) earlySnapshots.push({ day: oneDay, horizon, sched: c[idx('sched_wat')], flt: c[idx('flt')], capturedAt });
    if (horizonArg !== 'both' && horizon !== Number(horizonArg)) continue;
    if (c[idx('status')] !== 'candidate') continue;
    rows.push({ horizon, day: oneDay, dayStart: ds0, capturedAt, schedMin, schedTs, flt: c[idx('flt')], orig: c[idx('orig')], dest: c[idx('dest')], carrier: c[idx('carrier')], p50: toMin(c[idx('p50')]), p10: toMin(c[idx('p10')]), p90: toMin(c[idx('p90')]), safeBy: toMin(c[idx('safe_by')]), n: Number(c[idx('n')]), modelVersion: c[idx('model_version')] });
  }
}
const dayStart = dayStartOf(days[0]);
if (includeLock) {
  for (const oneDay of days) {
    const ds0 = dayStartOf(oneDay);
    const lockPath = path.join(ROOT, `docs/forecast/live-lock-${oneDay}-${lockLabel}.csv`);
    if (!fs.existsSync(lockPath)) { console.error(`missing ${lockPath} for --include-lock`); process.exit(1); }
    const [lhead, ...llines] = fs.readFileSync(lockPath, 'utf8').trim().split('\n');
    const lcols = lhead.split(',');
    const lidx = (n) => lcols.indexOf(n);
    for (const line of llines) {
      if (!line.trim()) continue;
      const c = line.split(',');
      if (c[lidx('status')] !== 'candidate') continue;
      const schedMin = toMin(c[lidx('sched_wat')]);
      const schedTs = ds0 + schedMin * 60;
      if (!(schedTs > startTs) || schedTs > startTs + 7200 || schedTs > endTs) continue;
      rows.push({ horizon: 0, day: oneDay, dayStart: ds0, capturedAt: Number(c[lidx('captured_at_ts')]), schedMin, schedTs, flt: c[lidx('flt')], orig: c[lidx('orig')], dest: c[lidx('dest')], carrier: c[lidx('carrier')], p50: toMin(c[lidx('p50')]), p10: toMin(c[lidx('p10')]), p90: toMin(c[lidx('p90')]), safeBy: toMin(c[lidx('safe_by')]), n: Number(c[lidx('n')]), modelVersion: c[lidx('model_version')] });
    }
  }
}
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const db = new Database(path.join(ROOT, 'server/data/fly.db'), { readonly: true });
const actuals = db.prepare("SELECT flt, airport AS orig, dest, ts FROM events WHERE kind='DEP' AND flt IS NOT NULL AND dest IS NOT NULL AND ts BETWEEN :lo AND :hi ORDER BY ts ASC").all({ lo: Math.min(...days.map(dayStartOf)) - 86400, hi: Math.max(...days.map(dayStartOf)) + 2 * 86400 });
const pollRows = validityGate ? db.prepare("SELECT ts, ok FROM poll_log WHERE ts BETWEEN :lo AND :hi ORDER BY ts ASC").all({ lo: startTs, hi: endTs }) : [];
db.close();
const pollValidity = { count: pollRows.length, successCount: 0, failedCount: 0, gapCount: 0, maxGapSec: 0, gaps: [] };
if (validityGate) {
  const successful = pollRows.filter((r) => r.ok === 1);
  pollValidity.successCount = successful.length;
  pollValidity.failedCount = pollRows.length - successful.length;
  const gaps = [];
  let prev = startTs;
  for (const r of successful) {
    if (r.ts - prev > 300) gaps.push({ from: prev, to: r.ts, seconds: r.ts - prev });
    prev = r.ts;
  }
  if (endTs - prev > 300) gaps.push({ from: prev, to: endTs, seconds: endTs - prev });
  pollValidity.gapCount = gaps.length;
  pollValidity.maxGapSec = gaps.reduce((max, g) => Math.max(max, g.seconds), 0);
  pollValidity.gaps = gaps.slice(0, 10).map((g) => ({ from: new Date(g.from * 1000).toISOString(), to: new Date(g.to * 1000).toISOString(), seconds: g.seconds }));
}
const snapshotValidity = { checked: false, expected: 0, missingCount: 0, missing: [], error: null };
if (validityGate) {
  if (!boardLabel) {
    snapshotValidity.error = 'missing --board-label';
  } else {
    snapshotValidity.checked = true;
    for (const oneDay of days) {
      const ds0 = dayStartOf(oneDay);
      const boardPath = path.join(ROOT, `docs/forecast/board-${oneDay}-locked-${boardLabel}.md`);
      if (!fs.existsSync(boardPath)) {
        snapshotValidity.error = `missing board ${path.relative(ROOT, boardPath)}`;
        break;
      }
      for (const line of fs.readFileSync(boardPath, 'utf8').split('\n')) {
        const m = /^\|\s*(\d\d:\d\d)\s*\|\s*([^|]+?)\s*\|\s*([A-Z]{3})-([A-Z]{3})\s*\|/.exec(line);
        if (!m) continue;
        const sched = m[1];
        const flt = m[2].trim();
        const orig = m[3];
        const dest = m[4];
        const schedTs = ds0 + toMin(sched) * 60;
        if (!(schedTs > startTs) || schedTs > endTs) continue;
        for (const h of [120, 60]) {
          if (schedTs - h * 60 < startTs) continue;
          snapshotValidity.expected += 1;
          const key = `${h}|${flt}|${orig}|${dest}|${sched}`;
          if (!snapshotKeys.has(key)) snapshotValidity.missing.push({ day: oneDay, horizon: h, sched, flt, route: `${orig}-${dest}` });
        }
      }
    }
    snapshotValidity.missingCount = snapshotValidity.missing.length;
    snapshotValidity.missing = snapshotValidity.missing.slice(0, 10);
  }
}
const validityReasons = [];
if (validityGate) {
  if (pollValidity.successCount === 0) validityReasons.push('no successful poller observations in window');
  if (pollValidity.gapCount > 0) validityReasons.push(`${pollValidity.gapCount} poller gap(s) >300s between successful polls (max ${pollValidity.maxGapSec}s)`);
  if (earlySnapshots.length > 0) validityReasons.push(`${earlySnapshots.length} snapshot row(s) captured before T`);
  if (snapshotValidity.error) validityReasons.push(snapshotValidity.error);
  if (snapshotValidity.missingCount > 0) validityReasons.push(`${snapshotValidity.missingCount} expected snapshot horizon row(s) missing`);
}
const valid = !validityGate || validityReasons.length === 0;
const validity = { gate: validityGate, valid, reasons: validityReasons, poll: pollValidity, snapshots: snapshotValidity, earlySnapshots: earlySnapshots.slice(0, 10) };
const byKey = new Map();
for (const a of actuals) { const k = `${a.flt}|${a.orig}|${a.dest}`; if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(a.ts); }
const candidates = [];
rows.forEach((r, bi) => {
  for (const ts of byKey.get(`${r.flt}|${r.orig}|${r.dest}`) ?? []) {
    const delta = ts - r.schedTs;
    if (delta >= -21600 && 43200 >= delta) candidates.push({ bi, ts, abs: Math.abs(delta) });
  }
});
candidates.sort((a, b) => a.abs - b.abs);
const usedB = new Set(); const usedT = new Set(); const matchTs = new Map();
for (const c of candidates) {
  const tkey = `${rows[c.bi].horizon}|${c.ts}`;
  if (usedB.has(c.bi) || usedT.has(tkey)) continue;
  usedB.add(c.bi); usedT.add(tkey); matchTs.set(c.bi, c.ts);
}
const scored = [];
rows.forEach((r, bi) => { const ts = matchTs.get(bi); if (ts !== undefined) scored.push({ ...r, actualTs: ts, actMin: (ts - r.dayStart) / 60 }); });
const avg = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
const median = (a) => a.length ? [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)] : null;
function summarize(name, rs) {
  if (!rs.length) return { name, n: 0 };
  const errs = rs.map((r) => r.actMin - r.p50);
  const covered = rs.filter((r) => r.actMin >= r.p10 && r.p90 >= r.actMin).length;
  const late = rs.filter((r) => (r.dayStart + r.safeBy * 60) > r.actualTs).length;
  return { name, n: rs.length, mae: +avg(errs.map(Math.abs)).toFixed(1), medianAbs: +median(errs.map(Math.abs)).toFixed(1), bias: +avg(errs).toFixed(1), coveragePct: +(100 * covered / rs.length).toFixed(1), meanWidth: +avg(rs.map((r) => r.p90 - r.p10)).toFixed(1), safeByLatePct: +(100 * late / rs.length).toFixed(1), late };
}
function group(fn) { const m = new Map(); for (const r of scored) { const k = fn(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([k, rs]) => summarize(String(k), rs)); }
const overall = summarize('all', scored);
const kan = summarize('KAN either end', scored.filter((r) => r.orig === 'KAN' || r.dest === 'KAN'));
const outPath = opt('out', path.join(ROOT, `docs/forecast/goal-window-${day}.md`));
if (!valid) {
  const invalidMd = [
    `# INVALID goal-window score — ${day} (WAT)`,
    '',
    `Window: (${startIso}, +24h], scheduled departures only. Horizon: ${horizonArg}.`,
    `Snapshot rows in window: ${rows.length}; scored with observed actual: ${scored.length}.`,
    '',
    '**Validity gate FAILED — no criteria evaluation emitted.**',
    '',
    ...validityReasons.map((r) => `- ${r}`),
    '',
    `Poller observations: ${pollValidity.count}; successful: ${pollValidity.successCount}; failed: ${pollValidity.failedCount}; gaps >300s between successful polls: ${pollValidity.gapCount} (max ${pollValidity.maxGapSec}s).`,
    `Expected snapshot horizon rows: ${snapshotValidity.expected}; missing: ${snapshotValidity.missingCount}.`,
    '',
    'Poller gaps:',
    ...pollValidity.gaps.map((g) => `- ${g.from} -> ${g.to} (${g.seconds}s)`),
    '',
    'Missing snapshot rows (sample):',
    ...snapshotValidity.missing.map((m) => `- ${m.day} T-${m.horizon} ${m.sched} ${m.flt} ${m.route}`),
    '',
  ].join('\n');
  fs.writeFileSync(outPath, invalidMd);
  console.log(JSON.stringify({ day, startIso, endIso: new Date(endTs * 1000).toISOString(), horizonArg, includeLock, lockLabel: includeLock ? lockLabel : null, rows: rows.length, scored: scored.length, valid, validity, out: path.relative(ROOT, outPath) }, null, 2));
  process.exit(0);
}
const md = [`# Goal-window score — ${day} (WAT)`, '', `Window: (${startIso}, +24h], scheduled departures only. Horizon: ${horizonArg}.`, `Snapshot rows in window: ${rows.length}; scored with observed actual: ${scored.length}.`, '', '| Subset | n | MAE | Median abs err | Bias | Coverage | Mean width | safeBy-late |', '|---|---:|---:|---:|---:|---:|---:|---:|', `| ${overall.name} | ${overall.n} | ${overall.mae ?? 'n/a'} | ${overall.medianAbs ?? 'n/a'} | ${overall.bias ?? 'n/a'} | ${overall.coveragePct ?? 'n/a'}% | ${overall.meanWidth ?? 'n/a'} | ${overall.safeByLatePct ?? 'n/a'}% (${overall.late ?? 0}) |`, `| ${kan.name} | ${kan.n} | ${kan.mae ?? 'n/a'} | ${kan.medianAbs ?? 'n/a'} | ${kan.bias ?? 'n/a'} | ${kan.coveragePct ?? 'n/a'}% | ${kan.meanWidth ?? 'n/a'} | ${kan.safeByLatePct ?? 'n/a'}% (${kan.late ?? 0}) |`, '', 'Primary verdict horizon: T-60 (criteria evaluated per horizon; T-120 secondary, preflight supplementary for the first 2h). The mixed overall row above blends horizons and is not the verdict.', '', '## By horizon', '', '| Horizon | n | MAE | Bias | Coverage | Mean width | safeBy-late |', '|---|---:|---:|---:|---:|---:|---:|', ...group((r) => r.horizon).map((s) => `| ${s.name === '0' ? 'preflight' : s.name} | ${s.n} | ${s.mae} | ${s.bias} | ${s.coveragePct}% | ${s.meanWidth} | ${s.safeByLatePct}% (${s.late}) |`), '', '## By origin', '', '| Origin | n | MAE | Bias | Coverage | safeBy-late |', '|---|---:|---:|---:|---:|---:|', ...group((r) => r.orig).map((s) => `| ${s.name} | ${s.n} | ${s.mae} | ${s.bias} | ${s.coveragePct}% | ${s.safeByLatePct}% |`), ''].join('\n');
fs.writeFileSync(outPath, md);
console.log(JSON.stringify({ day, startIso, endIso: new Date(endTs * 1000).toISOString(), horizonArg, includeLock, lockLabel: includeLock ? lockLabel : null, rows: rows.length, scored: scored.length, valid, validity, overall, kan, byHorizon: group((r) => r.horizon), byOrigin: group((r) => r.orig), out: path.relative(ROOT, outPath) }, null, 2));
