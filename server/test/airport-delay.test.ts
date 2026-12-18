import { describe, expect, it } from 'vitest';

import { openDb, type Db } from '../src/db/db.js';
import { estimateAdaptiveDelayShift } from '../src/model/airport-delay.js';

/** Arbitrary anchor; minute-of-day math stays consistent. */
const BASE_DAY = Date.UTC(2026, 10, 1) / 1000 - 3600; // WAT midnight of 2026-11-01
const SLOT_MIN = 600; // daily slot at 10:00 WAT
const DAY = 86400;
/** 15:00 WAT on the anchor day: keeps every day-0 fixture in the prior 6h window. */
const NOW = BASE_DAY + (SLOT_MIN + 300) * 60;

interface EventSpec {
  flt: string;
  /** Offset of the departure from the daily slot minute, in minutes. */
  offsetMin: number;
  /** Days before NOW (0 = today). */
  day: number;
}

function seedEvent(db: Db, spec: EventSpec & { kind?: 'DEP' | 'ARR' }): void {
  const ts = BASE_DAY + spec.day * DAY + (SLOT_MIN + spec.offsetMin) * 60;
  db.prepare(
    'INSERT INTO events (hex, flt, kind, airport, dest, ts) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    `hex-${spec.flt}-${spec.kind ?? 'DEP'}-${spec.day}-${spec.offsetMin}`,
    spec.flt,
    spec.kind ?? 'DEP',
    'LOS',
    'ABV',
    ts,
  );
}

/**
 * Seed `numDays` daily DEP departures of one flight on the fixed slot minute,
 * ending `endDay` days before NOW, with optional per-day offsets.
 */
function seedDailySlot(
  db: Db,
  flt: string,
  numDays: number,
  endDay: number,
  offsets: number[] = [],
): void {
  for (let i = 0; i < numDays; i += 1) {
    const day = endDay - (numDays - 1 - i);
    seedEvent(db, { flt, day, offsetMin: offsets[i] ?? 0 });
  }
}

/** One recent module event on its own flight, with its own daily slot history. */
function seedRecentWithHistory(
  db: Db,
  flt: string,
  residualMin: number,
  historyDays = 10,
): void {
  seedDailySlot(db, flt, historyDays, -1);
  seedEvent(db, { flt, day: 0, offsetMin: residualMin });
}

describe('estimateAdaptiveDelayShift', () => {
  it('returns zeros and normal regime with fewer than 3 valid residuals', () => {
    const db = openDb(':memory:');
    // Each flight has only 2 prior slot departures: no valid residuals at all.
    seedDailySlot(db, 'FLT-A', 2, -1);
    seedEvent(db, { flt: 'FLT-A', day: 0, offsetMin: 40 });

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result).toEqual({
      shiftMin: 0,
      sampleCount: 0,
      medianResidualMin: 0,
      persistence: 0,
      dispersionMin: 0,
      regime: 'normal',
    });
  });

  it('counts only flights with enough history toward sampleCount', () => {
    const db = openDb(':memory:');
    // Two flights with full history, one without: sampleCount stays at 2.
    seedRecentWithHistory(db, 'FLT-A', 25);
    seedRecentWithHistory(db, 'FLT-B', 22);
    seedEvent(db, { flt: 'FLT-C', day: 0, offsetMin: 30 });

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.sampleCount).toBe(2);
    expect(result.shiftMin).toBe(0);
    expect(result.regime).toBe('normal');
  });

  it('shrinks isolated outliers in mixed normal residuals', () => {
    const db = openDb(':memory:');
    // Residuals +20, -15, +12: median 12, persistence 2/3, abs median < 15.
    seedRecentWithHistory(db, 'FLT-A', 20);
    seedRecentWithHistory(db, 'FLT-B', -15);
    seedRecentWithHistory(db, 'FLT-C', 12);

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.sampleCount).toBe(3);
    expect(result.regime).toBe('normal');
    expect(result.medianResidualMin).toBe(12);
    expect(result.persistence).toBe(0.67); // exported persistence is rounded to 2 decimals
    expect(result.shiftMin).toBe(6); // round(0.5 * 12), outlier -15 damped by the median
  });

  it('forces zero shift for small normal residuals', () => {
    const db = openDb(':memory:');
    seedRecentWithHistory(db, 'FLT-A', 8);
    seedRecentWithHistory(db, 'FLT-B', -6);
    seedRecentWithHistory(db, 'FLT-C', 9);

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.medianResidualMin).toBe(8);
    expect(result.shiftMin).toBe(0);
    expect(result.regime).toBe('normal');
  });

  it('produces an elevated shift for sustained moderate delays', () => {
    const db = openDb(':memory:');
    seedRecentWithHistory(db, 'FLT-A', 20);
    seedRecentWithHistory(db, 'FLT-B', 22);
    seedRecentWithHistory(db, 'FLT-C', 18);

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.sampleCount).toBe(3);
    expect(result.regime).toBe('elevated');
    expect(result.medianResidualMin).toBe(20);
    expect(result.persistence).toBe(1);
    expect(result.dispersionMin).toBe(2);
    expect(result.shiftMin).toBe(10); // round(0.5 * 20), inside the elevated cap of 60
  });

  it('applies the larger disrupted cap for sustained large delays', () => {
    const db = openDb(':memory:');
    for (const [i, flt] of ['FLT-A', 'FLT-B', 'FLT-C', 'FLT-D', 'FLT-E'].entries()) {
      seedRecentWithHistory(db, flt, 90 + i * 2);
    }

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.sampleCount).toBe(5);
    expect(result.regime).toBe('disrupted');
    expect(result.persistence).toBe(1);
    // median 94 -> cap max(60, min(120, round(94 * 0.8))) = 75; base = round(0.5 * 94) = 47.
    expect(result.medianResidualMin).toBe(94);
    expect(result.shiftMin).toBe(47);
  });

  it('caps the disrupted shift at 120 minutes', () => {
    const db = openDb(':memory:');
    for (const [i, flt] of ['FLT-A', 'FLT-B', 'FLT-C', 'FLT-D', 'FLT-E'].entries()) {
      seedRecentWithHistory(db, flt, 200 + i * 2);
    }

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    // median 204 -> cap max(60, min(120, round(204 * 0.8))) = 120.
    expect(result.regime).toBe('disrupted');
    expect(result.shiftMin).toBe(102); // min(round(0.5 * 204) = 102, cap 120) = 102
  });

  it('ignores events after nowSec', () => {
    const db = openDb(':memory:');

    const result = estimateAdaptiveDelayShift(db, { origin: 'LOS', nowSec: NOW });
    expect(result.sampleCount).toBe(0);
    expect(result.shiftMin).toBe(0);
  });
});
