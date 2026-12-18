import { describe, expect, it } from 'vitest';

import { openDb, type Db } from '../src/db/db.js';
import { estimateScheduleAnchor } from '../src/model/schedule-anchor.js';

const DAY = '2026-03-10';
// WAT day start: midnight UTC minus one hour.
const DAY_START = Date.UTC(2026, 2, 10) / 1000 - 3600;
const NOW = DAY_START + 30 * 86400; // cutoff long after the target day
const FETCHED_AT = DAY_START; // deterministic fetch time before NOW

function makeDb(): Db {
  const db = openDb(':memory:');
  return db;
}

interface SchedRow {
  flt: string;
  orig: string;
  dest: string;
  sched_ts: number;
  fetched_at: number | null;
}

function seedSchedule(db: Db, rows: SchedRow[]): void {
  const insert = db.prepare(
    'INSERT INTO scheduled_flights (flt, orig, dest, sched_ts, fetched_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    insert.run(r.flt, r.orig, r.dest, r.sched_ts, r.fetched_at);
  }
}

interface Delay {
  /** Departure offset from DAY_START in minutes. */
  at: number;
  /** Scheduled time offset in minutes; null seed a NULL sched_ts. */
  sched: number | null;
}

function seedEvents(db: Db, flt: string, delays: Delay[]): void {
  const insert = db.prepare(
    'INSERT INTO events (hex, flt, kind, airport, dest, ts, sched_ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const d of delays) {
    insert.run(
      `hex-${flt}-${d.at}`,
      flt,
      'DEP',
      'LOS',
      'ABV',
      DAY_START + d.at * 60,
      d.sched === null ? null : DAY_START + d.sched * 60,
    );
  }
}

describe('estimateScheduleAnchor', () => {
  it('selects the scheduled flight nearest to atMin within the WAT day', () => {
    const db = makeDb();
    seedSchedule(db, [
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 6 * 3600, fetched_at: FETCHED_AT },
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 10 * 3600 + 90, fetched_at: FETCHED_AT },
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 14 * 3600, fetched_at: FETCHED_AT },
    ]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 10 * 60,
      nowSec: NOW,
    });
    expect(res.scheduledTs).toBe(DAY_START + 10 * 3600 + 90);
    expect(res.scheduledMin).toBe(10 * 60 + 1.5);
    expect(res.source).toBe('scheduled_flights');
    expect(res.confidence).toBe(0);
  });

  it('computes median, p10, p90 and adjusted p50 from historical delays', () => {
    const db = makeDb();
    seedSchedule(db, [{ flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 8 * 3600, fetched_at: FETCHED_AT }]);
    // Delays: 10, 20, 30, 40, 50 -> median 30, p10 10, p90 50.
    seedEvents(db, 'P47001', [
      { at: 5 * 24 * 60 + 8 * 60 + 10, sched: 5 * 24 * 60 + 8 * 60 },
      { at: 6 * 24 * 60 + 8 * 60 + 20, sched: 6 * 24 * 60 + 8 * 60 },
      { at: 7 * 24 * 60 + 8 * 60 + 30, sched: 7 * 24 * 60 + 8 * 60 },
      { at: 8 * 24 * 60 + 8 * 60 + 40, sched: 8 * 24 * 60 + 8 * 60 },
      { at: 9 * 24 * 60 + 8 * 60 + 50, sched: 9 * 24 * 60 + 8 * 60 },
    ]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 8 * 60,
      nowSec: NOW,
    });
    expect(res.delaySamples).toBe(5);
    expect(res.delayMedianMin).toBe(30);
    expect(res.delayP10Min).toBe(10);
    expect(res.delayP90Min).toBe(50);
    expect(res.adjustedP50Min).toBe(8 * 60 + 30);
    expect(res.confidence).toBeCloseTo(0.5);
  });

  it('ignores events at/after the cutoff and null or implausible delays', () => {
    const db = makeDb();
    seedSchedule(db, [{ flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 8 * 3600, fetched_at: FETCHED_AT }]);
    seedEvents(db, 'P47001', [
      { at: 9 * 24 * 60 + 8 * 60 + 24 * 60, sched: 9 * 24 * 60 + 8 * 60 }, // in window: +1440, filtered (>720)
      { at: 8 * 24 * 60 + 8 * 60, sched: null }, // NULL sched_ts
      { at: 30 * 24 * 60, sched: 30 * 24 * 60 - 10 }, // ts at cutoff: future, ignored
      { at: 5 * 24 * 60 + 8 * 60 + 20, sched: 5 * 24 * 60 + 8 * 60 }, // in window: +20
      { at: 4 * 24 * 60 + 8 * 60 + 25, sched: 4 * 24 * 60 + 8 * 60 }, // +25
      { at: 3 * 24 * 60 + 8 * 60 + 20, sched: 3 * 24 * 60 + 8 * 60 }, // +20
    ]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 8 * 60,
      nowSec: NOW,
    });
    expect(res.delaySamples).toBe(3);
    expect(res.delayMedianMin).toBe(20);
    expect(res.delayP10Min).toBe(20);
    expect(res.delayP90Min).toBe(25);
    expect(res.adjustedP50Min).toBe(8 * 60 + 20);
    expect(res.confidence).toBeCloseTo(0.3);
  });

  it('ignores NULL and future fetched_at rows and selects the nearest eligible flight', () => {
    const db = makeDb();
    seedSchedule(db, [
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 10 * 3600, fetched_at: null },
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 10 * 3600 + 10, fetched_at: NOW + 1 },
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 10 * 3600 + 120, fetched_at: FETCHED_AT },
    ]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 10 * 60,
      nowSec: NOW,
    });
    expect(res.scheduledTs).toBe(DAY_START + 10 * 3600 + 120);
    expect(res.scheduledMin).toBe(10 * 60 + 2);
    expect(res.source).toBe('scheduled_flights');
  });

  it('returns an all-null result when only NULL or future fetched_at rows exist', () => {
    const db = makeDb();
    seedSchedule(db, [
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 8 * 3600, fetched_at: null },
      { flt: 'P47001', orig: 'LOS', dest: 'ABV', sched_ts: DAY_START + 8 * 3600 + 60, fetched_at: NOW + 1 },
    ]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 8 * 60,
      nowSec: NOW,
    });
    expect(res).toEqual({
      scheduledMin: null,
      scheduledTs: null,
      delaySamples: 0,
      delayMedianMin: null,
      delayP10Min: null,
      delayP90Min: null,
      adjustedP50Min: null,
      confidence: 0,
      source: null,
    });
  });

  it('returns an all-null result when no scheduled_flights row exists', () => {
    const db = makeDb();
    seedEvents(db, 'P47001', [{ at: 24 * 60, sched: 24 * 60 - 5 }]);
    const res = estimateScheduleAnchor(db, {
      flt: 'P47001',
      origin: 'LOS',
      dest: 'ABV',
      dateWat: DAY,
      atMin: 8 * 60,
      nowSec: NOW,
    });
    expect(res).toEqual({
      scheduledMin: null,
      scheduledTs: null,
      delaySamples: 0,
      delayMedianMin: null,
      delayP10Min: null,
      delayP90Min: null,
      adjustedP50Min: null,
      confidence: 0,
      source: null,
    });
  });
});
