import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { openDb } from '../src/db/db.js';

const script = fileURLToPath(new URL('../scripts/score-goal-window.mjs', import.meta.url));
const snapshotHeader = 'horizon_min,captured_at_ts,sched_wat,flt,orig,dest,carrier,status,p50,p10,p90,n,score,tail_reg,tail_status,tail_adjusted,feed_stale,safe_by,model_version';
const lockHeader = 'captured_at_ts,sched_wat,flt,orig,dest,carrier,status,p50,p10,p90,safe_by,n,score,tail_reg,tail_status,tail_adjusted,feed_stale,model_version';

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-lucid-goal-window-'));
  fs.mkdirSync(path.join(root, 'docs/forecast'), { recursive: true });
  fs.mkdirSync(path.join(root, 'server/data'), { recursive: true });
  for (const day of ['2026-12-18', '2026-12-19']) {
    fs.writeFileSync(path.join(root, `docs/forecast/live-snapshots-${day}.csv`), `${snapshotHeader}\n`);
  }
  return root;
}

function runScorer(root: string, extra: string[]) {
  return spawnSync(process.execPath, [
    script,
    '--day', '2026-12-18,2026-12-19',
    '--start', '2026-12-18T14:50:00Z',
    '--horizon', 'both',
    ...extra,
  ], {
    env: { ...process.env, FLY_LUCID_ROOT: root },
    encoding: 'utf8',
  });
}

describe('score-goal-window preflight lock handling', () => {
  it('includes explicit v9 preflight lock rows as horizon 0', () => {
    const root = makeRoot();
    try {
      const day19Header = lockHeader;
      fs.writeFileSync(path.join(root, 'docs/forecast/live-lock-2026-12-19-v9-preflight.csv'), `${day19Header}\n`);
      fs.writeFileSync(
        path.join(root, 'docs/forecast/live-lock-2026-12-18-v9-preflight.csv'),
        [lockHeader, '1797605401,16:30,AB123,LOS,ABV,TST,candidate,16:25,14:30,18:00,13:30,10,0.9,,unknown,false,false,live-v9-2026-12-18'].join('\n') + '\n',
      );
      const dayStart = Date.UTC(2026, 11, 18) / 1000 - 3600;
      const db = openDb(path.join(root, 'server/data/fly.db'));
      db.prepare("INSERT INTO events (hex, reg, flt, airline, kind, airport, dest, ts) VALUES (?, ?, ?, ?, 'DEP', ?, ?, ?)")
        .run('ABC123', '5N-TST', 'AB123', 'TST', 'LOS', 'ABV', dayStart + (16 * 60 + 40) * 60);
      db.close();

      const res = runScorer(root, ['--include-lock', '--lock-label', 'v9-preflight', '--out', path.join(root, 'out.md'), '--no-validity-gate']);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.includeLock).toBe(true);
      expect(parsed.lockLabel).toBe('v9-preflight');
      const preflight = parsed.byHorizon.find((h: { name: string }) => h.name === '0');
      expect(preflight).toMatchObject({ n: 1, mae: 15, coveragePct: 100, safeByLatePct: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails loudly when an explicit preflight lock file is missing', () => {
    const root = makeRoot();
    try {
      const res = runScorer(root, ['--include-lock', '--lock-label', 'v9-preflight', '--out', path.join(root, 'out.md'), '--no-validity-gate']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('missing');
      expect(res.stderr).toContain('live-lock-2026-12-18-v9-preflight.csv');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks a window INVALID when poll_log has a gap over five minutes', () => {
    const root = makeRoot();
    try {
      for (const d of ['2026-12-18', '2026-12-19']) {
        fs.writeFileSync(path.join(root, `docs/forecast/board-${d}-locked-v9.md`), '# test board\n');
      }
      const startTs = Math.floor(new Date('2026-12-18T14:50:00Z').getTime() / 1000);
      const db = openDb(path.join(root, 'server/data/fly.db'));
      db.prepare('INSERT INTO poll_log (ts, ok, aircraft) VALUES (?, 1, 10)').run(startTs + 10);
      db.close();
      const out = path.join(root, 'out.md');
      const res = runScorer(root, ['--board-label', 'v9', '--out', out]);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.validity.reasons.join(' ')).toContain('poller gap');
      expect(fs.readFileSync(out, 'utf8')).toContain('INVALID');
      expect(fs.readFileSync(out, 'utf8')).not.toContain('MAE');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks a window INVALID when an expected snapshot horizon is missing', () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, 'docs/forecast/board-2026-12-18-locked-v9.md'), '# test board\n\n| Sched WAT | Flight | Route | Carrier | Pred p50 | Window | Method | Hist n |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| 18:00 | AB123 | LOS-ABV | TST | 18:00 | 17:00-19:00 | blend | 10 |\n');
      fs.writeFileSync(path.join(root, 'docs/forecast/board-2026-12-19-locked-v9.md'), '# test board\n');
      const startTs = Math.floor(new Date('2026-12-18T14:50:00Z').getTime() / 1000);
      const db = openDb(path.join(root, 'server/data/fly.db'));
      const ins = db.prepare('INSERT INTO poll_log (ts, ok, aircraft) VALUES (?, 1, 10)');
      for (let t = startTs + 10; t <= startTs + 86400; t += 240) ins.run(t);
      db.close();
      const out = path.join(root, 'out.md');
      const res = runScorer(root, ['--board-label', 'v9', '--out', out]);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.validity.snapshots.missingCount).toBe(2);
      expect(parsed.validity.reasons.join(' ')).toContain('expected snapshot horizon');
      expect(fs.readFileSync(out, 'utf8')).toContain('INVALID');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks a window INVALID when dense failed polls replace successful coverage', () => {
    const root = makeRoot();
    try {
      for (const d of ['2026-12-18', '2026-12-19']) {
        fs.writeFileSync(path.join(root, `docs/forecast/board-${d}-locked-v9.md`), '# test board\n');
      }
      const startTs = Math.floor(new Date('2026-12-18T14:50:00Z').getTime() / 1000);
      const db = openDb(path.join(root, 'server/data/fly.db'));
      const ins = db.prepare('INSERT INTO poll_log (ts, ok, aircraft) VALUES (?, ?, 10)');
      db.transaction(() => {
        ins.run(startTs + 10, 1);
        for (let t = startTs + 60; t <= startTs + 86400; t += 60) ins.run(t, 0);
      })();
      db.close();
      const out = path.join(root, 'out.md');
      const res = runScorer(root, ['--board-label', 'v9', '--out', out]);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.valid).toBe(false);
      expect(parsed.validity.poll.failedCount).toBeGreaterThan(1000);
      expect(parsed.validity.reasons.join(' ')).toContain('poller gap');
      expect(fs.readFileSync(out, 'utf8')).toContain('INVALID');
      expect(fs.readFileSync(out, 'utf8')).toContain('failed:');
      expect(fs.readFileSync(out, 'utf8')).not.toContain('MAE');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('emits criteria metrics only when poll and snapshot coverage are complete', () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, 'docs/forecast/board-2026-12-18-locked-v9.md'), '# test board\n\n| Sched WAT | Flight | Route | Carrier | Pred p50 | Window | Method | Hist n |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| 18:00 | AB123 | LOS-ABV | TST | 18:00 | 17:00-19:00 | blend | 10 |\n');
      fs.writeFileSync(path.join(root, 'docs/forecast/board-2026-12-19-locked-v9.md'), '# test board\n');
      const startTs = Math.floor(new Date('2026-12-18T14:50:00Z').getTime() / 1000);
      const dayStart = Date.UTC(2026, 11, 18) / 1000 - 3600;
      const snap = path.join(root, 'docs/forecast/live-snapshots-2026-12-18.csv');
      fs.appendFileSync(snap, [
        `${120},${startTs + 3600},18:00,AB123,LOS,ABV,TST,candidate,18:05,17:00,19:00,10,1,,unknown,false,false,16:30,live-v9`,
        `${60},${startTs + 5400},18:00,AB123,LOS,ABV,TST,candidate,18:05,17:00,19:00,10,1,,unknown,false,false,16:30,live-v9`,
      ].join('\n') + '\n');
      const db = openDb(path.join(root, 'server/data/fly.db'));
      const ins = db.prepare('INSERT INTO poll_log (ts, ok, aircraft) VALUES (?, 1, 10)');
      for (let t = startTs + 10; t <= startTs + 86400; t += 240) ins.run(t);
      db.prepare("INSERT INTO events (hex, reg, flt, airline, kind, airport, dest, ts) VALUES (?, ?, ?, ?, 'DEP', ?, ?, ?)")
        .run('ABC123', '5N-TST', 'AB123', 'TST', 'LOS', 'ABV', dayStart + (18 * 60 + 10) * 60);
      db.close();
      const out = path.join(root, 'out.md');
      const res = runScorer(root, ['--board-label', 'v9', '--out', out]);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.valid).toBe(true);
      expect(parsed.overall).toMatchObject({ n: 2, mae: 5, coveragePct: 100, safeByLatePct: 0 });
      expect(fs.readFileSync(out, 'utf8')).not.toContain('INVALID');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
