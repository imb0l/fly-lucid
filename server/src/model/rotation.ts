import type { Db } from '../db/db.js';

/** WAT is UTC+1: minute-of-day offsets by this many seconds. */
const WAT_OFFSET_SEC = 3600;
/** Seconds in a day. */
const DAY_SEC = 86_400;
/** Oldest prior event still treated as the aircraft's inbound rotation. */
const ROTATION_MAX_AGE_SEC = 12 * 3600;
/** Turnaround used when too few ARR→DEP pairs are observed. */
const DEFAULT_TURNAROUND_MIN = 45;
/** Valid observed ground turnaround gap bounds (minutes). */
const MIN_TURNAROUND_MIN = 15;
const MAX_TURNAROUND_MIN = 240;
/** Minimum pairs required before a median turnaround is trusted. */
const MIN_TURNAROUND_PAIRS = 3;
/** Valid observed block duration bounds (minutes). */
const MIN_BLOCK_MIN = 10;
const MAX_BLOCK_MIN = 300;
/** Minimum paired legs required before a median block time is trusted. */
const MIN_BLOCK_PAIRS = 3;
/** Historical lateness samples come from the most recent four weeks only. */
const LATENESS_LOOKBACK_SEC = 28 * 86_400;
/** Prior events must land within this many wrapped minutes of the latest one. */
const LATENESS_TOLERANCE_MIN = 180;
/** Minimum prior events required before a lateness median is trusted. */
const MIN_LATENESS_SAMPLES = 5;
/** Share of inbound lateness carried into the forecast samples. */
const LATENESS_SLOPE = 0.5;
/** Confidence reported when an adjustment is applied. */
const ADJUSTED_CONFIDENCE = 0.75;
/** Airborne inbound shift clamps (minutes). */
const MIN_INBOUND_SHIFT_MIN = -30;
const MAX_INBOUND_SHIFT_MIN = 60;

export interface EventRotationParams {
  origin: string;
  dest: string;
  dateWat: string;
  nowSec: number;
  flightNo: string;
  priorReg: string | null;
  airline: string | null;
  /** Epoch-second timestamps of historical departures. */
  samples: number[];
}

export interface EventRotationResult {
  evidence: {
    reg: string | null;
    status: 'event_inbound' | 'event_landed' | 'unknown';
    adjusted: boolean;
    confidence: number;
    inboundFlt: string | null;
    inboundTs: number | null;
  };
  timestamps: number[];
  readyFloorMin: number | null;
  delayShiftMin: number;
}

interface LatestEventRow {
  flt: string | null;
  kind: 'DEP' | 'ARR';
  airport: string;
  dest: string | null;
  ts: number;
}

interface EventTimeRow {
  ts: number;
}

interface KindTimeRow extends EventTimeRow {
  kind: 'DEP' | 'ARR';
}

interface FlightTimeRow extends EventTimeRow {
  flt: string | null;
}

function watDate(ts: number): string {
  const d = new Date((Math.floor(ts) + WAT_OFFSET_SEC) * 1000);
  const year = d.getUTCFullYear().toString().padStart(4, '0');
  const month = (d.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = d.getUTCDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** UTC epoch seconds of WAT midnight at the start of `dateWat`. */
function watDayStartSec(dateWat: string): number {
  const [year, month, day] = dateWat.split('-').map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, day) / 1000 - WAT_OFFSET_SEC;
}

function minuteOfDayWat(ts: number): number {
  const secondsOfDay =
    (((Math.floor(ts) + WAT_OFFSET_SEC) % DAY_SEC) + DAY_SEC) % DAY_SEC;
  return Math.floor(secondsOfDay / 60);
}

/** Wrap a minute difference into -720..720 so after-midnight times compare correctly. */
function wrapMinutes(delta: number): number {
  let wrapped = delta;
  while (wrapped > 720) {
    wrapped -= 1440;
  }
  while (wrapped < -720) {
    wrapped += 1440;
  }
  return wrapped;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function halfShiftMinutes(latenessMin: number): number {
  const rounded = Math.round(LATENESS_SLOPE * latenessMin);
  return rounded === 0 ? 0 : rounded;
}

function unknownResult(reg: string | null, samples: number[]): EventRotationResult {
  return {
    evidence: {
      reg,
      status: 'unknown',
      adjusted: false,
      confidence: 0,
      inboundFlt: null,
      inboundTs: null,
    },
    timestamps: samples,
    readyFloorMin: null,
    delayShiftMin: 0,
  };
}

/**
 * Median minutes between an arrival at `origin` and the same registration's
 * next departure from it, using only events observed before `nowSec`.
 */
function medianTurnaroundMin(
  db: Db,
  reg: string,
  origin: string,
  nowSec: number,
): number {
  const rows = db
    .prepare<[string, string, number], KindTimeRow>(
      `SELECT kind, ts FROM events
       WHERE reg = ? AND airport = ? AND ts < ?
         AND kind IN ('ARR', 'DEP')
       ORDER BY ts ASC, id ASC`,
    )
    .all(reg, origin, nowSec);
  const arrivals: number[] = [];
  const departures: number[] = [];
  for (const row of rows) {
    if (row.kind === 'ARR') {
      arrivals.push(row.ts);
    } else {
      departures.push(row.ts);
    }
  }
  const gaps: number[] = [];
  let depIdx = 0;
  for (const arrTs of arrivals) {
    while (depIdx < departures.length && departures[depIdx]! <= arrTs) {
      depIdx += 1;
    }
    if (depIdx >= departures.length) {
      break;
    }
    const gapMin = (departures[depIdx]! - arrTs) / 60;
    if (gapMin >= MIN_TURNAROUND_MIN && gapMin <= MAX_TURNAROUND_MIN) {
      gaps.push(gapMin);
    }
  }
  return gaps.length >= MIN_TURNAROUND_PAIRS
    ? median(gaps)
    : DEFAULT_TURNAROUND_MIN;
}

/**
 * Median block minutes for paired DEP→ARR events of one registration on a
 * route, preferring pairs for `flt` when at least three are available.
 * Both legs of every pair must be observed strictly before `nowSec`.
 */
function medianBlockMinutes(
  db: Db,
  reg: string,
  flt: string | null,
  fromAirport: string,
  toAirport: string,
  nowSec: number,
): number | null {
  const deps = db
    .prepare<[string, string, string, number], FlightTimeRow>(
      `SELECT flt, ts FROM events
       WHERE kind = 'DEP' AND airport = ? AND dest = ? AND reg = ? AND ts < ?
       ORDER BY ts ASC, id ASC`,
    )
    .all(fromAirport, toAirport, reg, nowSec);
  const arrs = db
    .prepare<[string, string, number], FlightTimeRow>(
      `SELECT flt, ts FROM events
       WHERE kind = 'ARR' AND airport = ? AND reg = ? AND ts < ?
       ORDER BY ts ASC, id ASC`,
    )
    .all(toAirport, reg, nowSec);

  const allDurations: number[] = [];
  const flightDurations: number[] = [];
  const usedArrs = new Set<number>();
  const minDurSec = MIN_BLOCK_MIN * 60;
  const maxDurSec = MAX_BLOCK_MIN * 60;
  for (const dep of deps) {
    for (let i = 0; i < arrs.length; i += 1) {
      if (usedArrs.has(i)) continue;
      const arr = arrs[i]!;
      if (arr.flt !== dep.flt) continue;
      const durSec = arr.ts - dep.ts;
      if (durSec < minDurSec || durSec > maxDurSec) continue;
      usedArrs.add(i);
      const durMin = durSec / 60;
      allDurations.push(durMin);
      if (flt !== null && dep.flt === flt) {
        flightDurations.push(durMin);
      }
      break;
    }
  }
  if (flightDurations.length >= MIN_BLOCK_PAIRS) {
    return median(flightDurations);
  }
  if (allDurations.length >= MIN_BLOCK_PAIRS) {
    return median(allDurations);
  }
  return null;
}

/** Inbound arrival lateness against prior same-flight arrivals at the origin. */
function arrivalLatenessMin(
  db: Db,
  origin: string,
  flt: string | null,
  arrTs: number,
  nowSec: number,
  dateWat: string,
): number {
  if (flt === null) {
    return 0;
  }
  const arrMin = minuteOfDayWat(arrTs);
  const before = Math.min(watDayStartSec(dateWat), nowSec);
  const priorMinutes = db
    .prepare<[string, string, number, number], EventTimeRow>(
      `SELECT ts FROM events
       WHERE kind = 'ARR' AND airport = ? AND flt = ?
         AND ts >= ? AND ts < ?
       ORDER BY ts ASC`,
    )
    .all(origin, flt, nowSec - LATENESS_LOOKBACK_SEC, before)
    .map((row) => minuteOfDayWat(row.ts))
    .filter(
      (min) => Math.abs(wrapMinutes(min - arrMin)) <= LATENESS_TOLERANCE_MIN,
    );
  if (priorMinutes.length < MIN_LATENESS_SAMPLES) {
    return 0;
  }
  return wrapMinutes(arrMin - median(priorMinutes));
}

/** Inbound departure lateness against prior same-flight departures on the leg. */
function departureLatenessMin(
  db: Db,
  dep: LatestEventRow,
  nowSec: number,
): number {
  if (dep.flt === null || dep.dest === null) {
    return 0;
  }
  const depMin = minuteOfDayWat(dep.ts);
  const before = Math.min(dep.ts, nowSec);
  const priorMinutes = db
    .prepare<[string, string, string, number, number], EventTimeRow>(
      `SELECT ts FROM events
       WHERE kind = 'DEP' AND flt = ? AND airport = ? AND dest = ?
         AND ts >= ? AND ts < ?
       ORDER BY ts ASC`,
    )
    .all(
      dep.flt,
      dep.airport,
      dep.dest,
      nowSec - LATENESS_LOOKBACK_SEC,
      before,
    )
    .map((row) => minuteOfDayWat(row.ts))
    .filter(
      (min) => Math.abs(wrapMinutes(min - depMin)) <= LATENESS_TOLERANCE_MIN,
    );
  if (priorMinutes.length < MIN_LATENESS_SAMPLES) {
    return 0;
  }
  return wrapMinutes(depMin - median(priorMinutes));
}

export function estimateEventRotation(
  db: Db,
  params: EventRotationParams,
  options?: { enableShift?: boolean; enableFloor?: boolean },
): EventRotationResult {
  const { origin, dateWat, nowSec, priorReg, samples } = params;
  const enableShift = options?.enableShift ?? true;
  const enableFloor = options?.enableFloor ?? true;

  if (priorReg === null || (!enableShift && !enableFloor)) {
    return unknownResult(priorReg, samples);
  }

  const latest = db
    .prepare<[string, number], LatestEventRow>(
      `SELECT flt, kind, airport, dest, ts FROM events
       WHERE reg = ? AND ts < ?
       ORDER BY ts DESC, id DESC
       LIMIT 1`,
    )
    .get(priorReg, nowSec);
  if (latest === undefined || nowSec - latest.ts > ROTATION_MAX_AGE_SEC) {
    return unknownResult(priorReg, samples);
  }

  if (latest.kind === 'ARR' && latest.airport === origin) {
    const departedSince = db
      .prepare<[string, string, number, number], EventTimeRow>(
        `SELECT ts FROM events
         WHERE reg = ? AND airport = ? AND kind = 'DEP'
           AND ts > ? AND ts < ?
         LIMIT 1`,
      )
      .get(priorReg, origin, latest.ts, nowSec);
    if (departedSince !== undefined) {
      return unknownResult(priorReg, samples);
    }

    const turnaroundMin = medianTurnaroundMin(db, priorReg, origin, nowSec);
    const readyTs = latest.ts + turnaroundMin * 60;
    if (watDate(readyTs) !== dateWat) {
      return unknownResult(priorReg, samples);
    }
    const readyFloorMin = enableFloor ? minuteOfDayWat(readyTs) : null;
    const latenessMin = enableShift
      ? arrivalLatenessMin(db, origin, latest.flt, latest.ts, nowSec, dateWat)
      : 0;
    const delayShiftMin = enableShift ? halfShiftMinutes(latenessMin) : 0;
    const adjusted =
      delayShiftMin !== 0 || (enableFloor && readyFloorMin !== null);
    return {
      evidence: {
        reg: priorReg,
        status: 'event_landed',
        adjusted,
        confidence: adjusted ? ADJUSTED_CONFIDENCE : 0,
        inboundFlt: latest.flt,
        inboundTs: latest.ts,
      },
      timestamps: adjusted
        ? samples.map((ts) => ts + delayShiftMin * 60)
        : samples,
      readyFloorMin,
      delayShiftMin,
    };
  }

  if (latest.kind === 'DEP' && latest.dest === origin) {
    const arrivedSince = db
      .prepare<[string, string, number, number], EventTimeRow>(
        `SELECT ts FROM events
         WHERE reg = ? AND airport = ? AND kind = 'ARR'
           AND ts > ? AND ts < ?
         LIMIT 1`,
      )
      .get(priorReg, origin, latest.ts, nowSec);
    if (arrivedSince !== undefined) {
      return unknownResult(priorReg, samples);
    }

    const blockMin = medianBlockMinutes(
      db,
      priorReg,
      latest.flt,
      latest.airport,
      origin,
      nowSec,
    );
    if (blockMin === null) {
      return unknownResult(priorReg, samples);
    }
    const turnaroundMin = medianTurnaroundMin(db, priorReg, origin, nowSec);
    const expectedArrTs = latest.ts + blockMin * 60;
    const readyTs = expectedArrTs + turnaroundMin * 60;
    if (watDate(readyTs) !== dateWat) {
      return unknownResult(priorReg, samples);
    }
    const readyFloorMin = enableFloor ? minuteOfDayWat(readyTs) : null;
    const latenessMin = enableShift
      ? departureLatenessMin(db, latest, nowSec)
      : 0;
    const roundedShift = halfShiftMinutes(latenessMin);
    const delayShiftMin = enableShift
      ? Math.min(
          MAX_INBOUND_SHIFT_MIN,
          Math.max(MIN_INBOUND_SHIFT_MIN, roundedShift),
        )
      : 0;
    const adjusted =
      delayShiftMin !== 0 || (enableFloor && readyFloorMin !== null);
    return {
      evidence: {
        reg: priorReg,
        status: 'event_inbound',
        adjusted,
        confidence: adjusted ? ADJUSTED_CONFIDENCE : 0,
        inboundFlt: latest.flt,
        inboundTs: latest.ts,
      },
      timestamps: adjusted
        ? samples.map((ts) => ts + delayShiftMin * 60)
        : samples,
      readyFloorMin,
      delayShiftMin,
    };
  }

  return unknownResult(priorReg, samples);
}
