import type { Db } from '../db/db.js';

/** Delays outside this range (minutes) are treated as implausible. */
const DELAY_MIN = -180;
const DELAY_MAX = 720;
/** Minimum historical delay samples required before an adjustment is reported. */
const MIN_DELAY_SAMPLES = 3;
/** Delay samples are drawn from the most recent four weeks only. */
const DELAY_LOOKBACK_SEC = 28 * 86400;

export interface ScheduleAnchorParams {
  flt: string;
  origin: string;
  dest: string;
  /** WAT date (UTC+1), formatted YYYY-MM-DD. */
  dateWat: string;
  /** Requested departure minute within the WAT day. */
  atMin: number;
  /** Point-in-time cutoff in Unix seconds; later events are ignored. */
  nowSec: number;
}

export interface ScheduleAnchorResult {
  scheduledMin: number | null;
  scheduledTs: number | null;
  delaySamples: number;
  delayMedianMin: number | null;
  delayP10Min: number | null;
  delayP90Min: number | null;
  adjustedP50Min: number | null;
  confidence: number;
  source: 'scheduled_flights' | 'events_sched' | null;
}

interface ScheduledRow {
  sched_ts: number;
}

interface DelayRow {
  delay_min: number;
}

function watDayStartSec(dateWat: string): number {
  const [y, m, d] = dateWat.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) / 1000 - 3600;
}

function nearestRank(sorted: readonly number[], p: number): number {
  const idx = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

export function estimateScheduleAnchor(
  db: Db,
  params: ScheduleAnchorParams,
): ScheduleAnchorResult {
  const nullResult: ScheduleAnchorResult = {
    scheduledMin: null,
    scheduledTs: null,
    delaySamples: 0,
    delayMedianMin: null,
    delayP10Min: null,
    delayP90Min: null,
    adjustedP50Min: null,
    confidence: 0,
    source: null,
  };

  const dayStart = watDayStartSec(params.dateWat);
  const targetTs = dayStart + params.atMin * 60;
  const scheduled = db
    .prepare<
      [string, string, string, number, number, number, number],
      ScheduledRow
    >(
      `SELECT sched_ts FROM scheduled_flights
       WHERE flt = ? AND orig = ? AND dest = ?
         AND sched_ts >= ? AND sched_ts < ?
         AND fetched_at IS NOT NULL AND fetched_at <= ?
       ORDER BY ABS(sched_ts - ?) LIMIT 1`,
    )
    .get(
      params.flt,
      params.origin,
      params.dest,
      dayStart,
      dayStart + 86400,
      params.nowSec,
      targetTs,
    );
  if (!scheduled) return nullResult;

  const delays = db
    .prepare<
      [string, string, string, number, number],
      DelayRow
    >(
      `SELECT (ts - sched_ts) / 60 AS delay_min FROM events
       WHERE kind = 'DEP' AND flt = ? AND airport = ? AND dest = ?
         AND sched_ts IS NOT NULL
         AND ts >= ? AND ts < ?`,
    )
    .all(
      params.flt,
      params.origin,
      params.dest,
      params.nowSec - DELAY_LOOKBACK_SEC,
      params.nowSec,
    )
    .map((r) => r.delay_min)
    .filter((d) => d >= DELAY_MIN && d <= DELAY_MAX)
    .sort((a, b) => a - b);

  const result: ScheduleAnchorResult = {
    ...nullResult,
    scheduledTs: scheduled.sched_ts,
    scheduledMin: (scheduled.sched_ts - dayStart) / 60,
    source: 'scheduled_flights',
  };

  if (delays.length >= MIN_DELAY_SAMPLES) {
    const median = delays.length % 2 === 1
      ? delays[(delays.length - 1) / 2]
      : delays[delays.length / 2 - 1];
    result.delaySamples = delays.length;
    result.delayMedianMin = median;
    result.delayP10Min = nearestRank(delays, 0.1);
    result.delayP90Min = nearestRank(delays, 0.9);
    result.adjustedP50Min = Math.round(
      (scheduled.sched_ts - dayStart) / 60 + median,
    );
    result.confidence = Math.min(1, delays.length / 10);
  }
  return result;
}
