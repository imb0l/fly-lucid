import type { Db } from '../db/db.js';

/** WAT is UTC+1: minute-of-day offsets by this many seconds. */
const WAT_OFFSET_SEC = 3600;
/** Recent window of observed departures feeding residual estimates. */
const RECENT_WINDOW_SEC = 6 * 3600;
/** Maximum recent departures inspected for residuals. */
const RECENT_LIMIT = 30;
/** Historical slot lookback for each recent departure. */
const SLOT_LOOKBACK_SEC = 28 * 86400;
/** Sorted prior-slot offsets split into clusters across gaps wider than this. */
const SLOT_CLUSTER_GAP_MIN = 90;
/** Prior departures required to form one slot median. */
const SLOT_MIN_PRIOR = 5;
/** Maximum residuals used in the estimate. */
const MAX_RESIDUALS = 10;
/** Minimum residuals for any adjustment. */
const MIN_RESIDUALS = 3;
/** WAT day length in seconds. */
const DAY_SEC = 86400;

export interface AdaptiveDelayParams {
  origin: string;
  nowSec: number;
}

export interface AdaptiveDelayResult {
  shiftMin: number;
  sampleCount: number;
  medianResidualMin: number;
  persistence: number;
  dispersionMin: number;
  regime: 'normal' | 'elevated' | 'disrupted';
}

interface RecentEventRow {
  flt: string;
  dest: string;
  ts: number;
}

interface PriorRow {
  ts: number;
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

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const recentQuery = `
  SELECT flt, ts, dest FROM events
  WHERE kind = 'DEP'
    AND airport = :origin
    AND ts >= :since
    AND ts < :now
    AND flt IS NOT NULL
    AND dest IS NOT NULL
  ORDER BY ts DESC, id DESC
  LIMIT :limit`;

const priorQuery = `
  SELECT ts FROM events
  WHERE kind = 'DEP'
    AND airport = :origin
    AND flt = :flt
    AND dest = :dest
    AND ts >= :since
    AND ts < :until
  ORDER BY ts ASC`;

export function estimateAdaptiveDelayShift(
  db: Db,
  params: AdaptiveDelayParams,
): AdaptiveDelayResult {
  const { origin, nowSec } = params;

  const recentRows = db
    .prepare(recentQuery)
    .all({
      origin,
      since: nowSec - RECENT_WINDOW_SEC,
      now: nowSec,
      limit: RECENT_LIMIT,
    }) as RecentEventRow[];

  const residuals: number[] = [];
  for (const ev of recentRows) {
    if (residuals.length >= MAX_RESIDUALS) break;

    const evMinute = minuteOfDayWat(ev.ts);
    const priorRows = db
      .prepare(priorQuery)
      .all({
        origin,
        flt: ev.flt,
        dest: ev.dest,
        since: ev.ts - SLOT_LOOKBACK_SEC,
        until: ev.ts,
      }) as PriorRow[];

    const slotDeltas: number[] = priorRows
      .map((p) => wrapMinutes(minuteOfDayWat(p.ts) - evMinute))
      .sort((a, b) => a - b);
    if (slotDeltas.length < SLOT_MIN_PRIOR) continue;

    let bestMedianOffset: number | null = null;
    let clusterStart = 0;
    for (let i = 1; i <= slotDeltas.length; i++) {
      const isBoundary =
        i === slotDeltas.length ||
        slotDeltas[i] - slotDeltas[i - 1] > SLOT_CLUSTER_GAP_MIN;
      if (!isBoundary) continue;
      const cluster = slotDeltas.slice(clusterStart, i);
      clusterStart = i;
      if (cluster.length < SLOT_MIN_PRIOR) continue;
      const clusterMedian = median(cluster);
      if (
        bestMedianOffset === null ||
        Math.abs(clusterMedian) < Math.abs(bestMedianOffset)
      ) {
        bestMedianOffset = clusterMedian;
      }
    }
    if (bestMedianOffset === null) continue;

    residuals.push(wrapMinutes(-bestMedianOffset));
  }

  const sampleCount = residuals.length;
  if (sampleCount < MIN_RESIDUALS) {
    return {
      shiftMin: 0,
      sampleCount,
      medianResidualMin: 0,
      persistence: 0,
      dispersionMin: 0,
      regime: 'normal',
    };
  }

  const medianResidual = median(residuals);
  const absDeviations = residuals.map((r) => Math.abs(r - medianResidual));
  const dispersion = median(absDeviations);

  let persistence = 0;
  if (medianResidual !== 0) {
    const matching = residuals.filter((r) => Math.sign(r) === Math.sign(medianResidual)).length;
    persistence = matching / sampleCount;
  }

  const absMedian = Math.abs(medianResidual);
  let regime: AdaptiveDelayResult['regime'] = 'normal';
  if (sampleCount >= 5 && persistence >= 0.7 && absMedian >= 45) {
    regime = 'disrupted';
  } else if (sampleCount >= 3 && persistence >= 0.6 && absMedian >= 15) {
    regime = 'elevated';
  }

  const base = Math.round(0.5 * medianResidual);
  const cap =
    regime === 'disrupted'
      ? Math.max(60, Math.min(120, Math.round(absMedian * 0.8)))
      : regime === 'elevated'
        ? 60
        : 45;
  let shiftMin = Math.max(-cap, Math.min(cap, base));
  if (regime === 'normal' && absMedian < 10) {
    shiftMin = 0;
  }

  return {
    shiftMin,
    sampleCount,
    medianResidualMin: Math.round(medianResidual),
    persistence: Math.round(persistence * 100) / 100,
    dispersionMin: Math.round(dispersion),
    regime,
  };
}
