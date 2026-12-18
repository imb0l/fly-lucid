import { setTimeout as delay } from 'node:timers/promises';

import type { Db } from '../db/db.js';

export const TAF_API_URL = 'https://aviationweather.gov/api/data/taf';
export const TAF_TIMEOUT_MS = 20_000;
export const TAF_USER_AGENT = 'fly-lucid-ops/1.0';
export const DEFAULT_OPS_POLL_MS = 30 * 60_000;
/** Keep one month of point-in-time TAF advisories for audit/replay. */
export const TAF_RETENTION_SEC = 30 * 86_400;
export const MAX_OPS_BACKOFF_MS = 60 * 60_000;

export interface TafAdvisoryRow {
  airport: string;
  icao: string;
  fetchedAt: number;
  issuedAt: number | null;
  validFrom: number | null;
  validTo: number | null;
  rawText: string;
  minVisibilityM: number | null;
  maxGustKt: number | null;
  hasConvective: boolean;
  hasPrecip: boolean;
}

/**
 * Heuristic extraction of aviation impact signals from a raw TAF string:
 * - Gusts: max of all `GnnnKT` groups (METAR-style gust speed, null when none).
 * - Visibility: minimum over standalone 4-digit groups (0..9999 meters).
 *   Groups touching a slash (`R24L/3000` RVR) or letters (`BKN020`, wind
 *   runs like `27010KT`) are ignored; CAVOK reports 9999 m. This is a
 *   conservative estimate — the API payload has no structured visibility.
 * - Convective: any TS, CB, or TCU mention. Precip: any common precipitation
 *   code (RA, DZ, SN, GR, GS, SG, PL).
 */
export function parseTafText(raw: string): {
  minVisibilityM: number | null;
  maxGustKt: number | null;
  hasConvective: boolean;
  hasPrecip: boolean;
} {
  let maxGustKt: number | null = null;
  for (const match of raw.matchAll(/G(\d{2,3})KT/g)) {
    const gust = Number(match[1]);
    if (maxGustKt === null || gust > maxGustKt) {
      maxGustKt = gust;
    }
  }

  let minVisibilityM: number | null = null;
  if (/CAVOK/.test(raw)) {
    minVisibilityM = 9999;
  } else {
    // Standalone 4-digit groups only: nothing word-ish or slash before/after.
    for (const match of raw.matchAll(/(?<![\w/])(\d{4})(?![\w/])/g)) {
      const value = Number(match[1]);
      if (!Number.isFinite(value) || value < 0 || value > 9999) {
        continue;
      }
      if (minVisibilityM === null || value < minVisibilityM) {
        minVisibilityM = value;
      }
    }
  }

  return {
    minVisibilityM,
    maxGustKt,
    hasConvective: /TS|CB|TCU/.test(raw),
    hasPrecip: /(?:RA|DZ|SN|GR|GS|SG|PL)/.test(raw),
  };
}

interface TafPayloadEntry {
  icaoId?: unknown;
  issueTime?: unknown;
  validTimeFrom?: unknown;
  validTimeTo?: unknown;
  rawTAF?: unknown;
}

/**
 * Parse the aviationweather.gov TAF JSON payload into advisory rows for the
 * given airports. Unmatched or malformed entries are skipped; duplicate rows
 * for the same airport/raw text/valid window collapse to the first.
 */
export function parseTafPayload(
  payload: unknown,
  airports: Array<{ iata: string; icao: string | null }>,
  fetchedAt: number,
): TafAdvisoryRow[] {
  const byIcao = new Map<string, string>();
  for (const airport of airports) {
    if (airport.icao !== null) {
      byIcao.set(airport.icao.toUpperCase(), airport.iata);
    }
  }

  const entries = Array.isArray(payload) ? (payload as unknown[]) : [];
  const rows: TafAdvisoryRow[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const taf = entry as TafPayloadEntry;
    const rawText = typeof taf.rawTAF === 'string' ? taf.rawTAF : '';
    if (rawText === '') {
      continue;
    }
    const icao = typeof taf.icaoId === 'string' ? taf.icaoId.toUpperCase() : '';
    const airport = byIcao.get(icao);
    if (airport === undefined) {
      continue;
    }

    const issuedAt =
      typeof taf.issueTime === 'string' && taf.issueTime !== ''
        ? Math.floor(Date.parse(taf.issueTime) / 1000) || null
        : null;
    const validFrom =
      typeof taf.validTimeFrom === 'number' && Number.isFinite(taf.validTimeFrom)
        ? taf.validTimeFrom
        : null;
    const validTo =
      typeof taf.validTimeTo === 'number' && Number.isFinite(taf.validTimeTo)
        ? taf.validTimeTo
        : null;
    // Rows without finite validity would insert NULL windows that match every
    // timestamp, so skip them instead.
    if (validFrom === null || validTo === null) {
      continue;
    }

    const dedupeKey = `${airport}|${rawText}|${validFrom}|${validTo}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const parsed = parseTafText(rawText);
    rows.push({
      airport,
      icao,
      fetchedAt,
      issuedAt,
      validFrom,
      validTo,
      rawText,
      ...parsed,
    });
  }
  return rows;
}

export interface TafFetchOptions {
  fetchImpl?: typeof fetch;
  nowSec?: number;
  timeoutMs?: number;
}

/** Fetch TAFs in one batch request for every airport with an ICAO code. */
export async function fetchTafAdvisories(
  db: Db,
  options: TafFetchOptions = {},
): Promise<TafAdvisoryRow[]> {
  const airports = db
    .prepare<[], { iata: string; icao: string }>(
      'SELECT DISTINCT iata, icao FROM airports WHERE icao IS NOT NULL ORDER BY iata',
    )
    .all()
    // The TAF API rejects malformed ids with HTTP 400; airports may still hold
    // legacy/bogus values (e.g. 'NG-0004', 'DN57'), so keep only valid ICAOs.
    .filter((airport) => /^[A-Z]{4}$/.test(airport.icao));
  if (airports.length === 0) {
    return [];
  }
  const ids = airports.map((airport) => airport.icao);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? TAF_TIMEOUT_MS;
  const fetchedAt = options.nowSec ?? Math.floor(Date.now() / 1000);
  const url = `${TAF_API_URL}?ids=${ids.join(',')}&format=json`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': TAF_USER_AGENT, Accept: 'application/json' },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`taf request failed: ${reason}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`taf returned HTTP ${response.status}`);
  }
  if (response.status === 204) {
    // HTTP 204 No Content: no advisories right now.
    return [];
  }
  const payload: unknown = await response.json();
  return parseTafPayload(payload, airports, fetchedAt);
}

/** Store advisory rows idempotently; returns rows inserted. */
export function applyTafAdvisories(db: Db, rows: TafAdvisoryRow[]): number {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO aviation_advisories (
      airport, icao, source, fetched_at, issued_at, valid_from, valid_to,
      raw_text, min_visibility_m, max_gust_kt, has_convective, has_precip
    ) VALUES (
      @airport, @icao, 'taf', @fetchedAt, @issuedAt, @validFrom, @validTo,
      @rawText, @minVisibilityM, @maxGustKt, @hasConvective, @hasPrecip
    )
  `);
  const run = db.transaction((items: TafAdvisoryRow[]): number => {
    let changes = 0;
    for (const row of items) {
      changes += insert
        .run({
          ...row,
          hasConvective: row.hasConvective ? 1 : 0,
          hasPrecip: row.hasPrecip ? 1 : 0,
        })
        .changes;
    }
    return changes;
  });
  return run(rows);
}

/** Delete advisory rows fetched before `beforeTs`; returns rows removed. */
export function pruneTafAdvisories(db: Db, beforeTs: number): number {
  return db.prepare('DELETE FROM aviation_advisories WHERE fetched_at < ?').run(beforeTs).changes;
}

export interface TafFeature {
  airport: string;
  icao: string;
  fetchedAt: number;
  issuedAt: number | null;
  validFrom: number | null;
  validTo: number | null;
  rawText: string;
  minVisibilityM: number | null;
  maxGustKt: number | null;
  hasConvective: boolean;
  hasPrecip: boolean;
}

interface TafDbRow {
  id: number;
  airport: string;
  icao: string;
  fetched_at: number;
  issued_at: number | null;
  valid_from: number | null;
  valid_to: number | null;
  raw_text: string;
  min_visibility_m: number | null;
  max_gust_kt: number | null;
  has_convective: number;
  has_precip: number;
}

/**
 * Point-in-time TAF lookup: the latest advisory for `airport` that was already
 * fetched by `availableByTs` and whose validity window covers `validTs`.
 * Never reads a row fetched after the query's as-of time.
 */
export function readTafFeature(
  db: Db,
  airport: string,
  validTs: number,
  availableByTs: number,
): TafFeature | null {
  const row = db
    .prepare<
      { airport: string; validTs: number; availableByTs: number },
      TafDbRow
    >(
      `SELECT id, airport, icao, fetched_at, issued_at, valid_from, valid_to,
              raw_text, min_visibility_m, max_gust_kt, has_convective, has_precip
       FROM aviation_advisories
       WHERE airport = :airport
         AND fetched_at <= :availableByTs
         AND (valid_from IS NULL OR valid_from <= :validTs)
         AND (valid_to IS NULL OR valid_to >= :validTs)
       ORDER BY fetched_at DESC, id DESC
       LIMIT 1`,
    )
    .get({ airport, validTs, availableByTs });
  if (row === undefined) {
    return null;
  }
  return {
    airport: row.airport,
    icao: row.icao,
    fetchedAt: row.fetched_at,
    issuedAt: row.issued_at,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    rawText: row.raw_text,
    minVisibilityM: row.min_visibility_m,
    maxGustKt: row.max_gust_kt,
    hasConvective: row.has_convective !== 0,
    hasPrecip: row.has_precip !== 0,
  };
}

export interface OpsPollerOptions {
  db: Db;
  intervalMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Fetch TAFs forever until aborted. Failures back off exponentially and never
 * take down the rest of the pipeline: ops runs as its own service/process.
 */
export async function runOpsPoller(options: OpsPollerOptions): Promise<void> {
  const { db, intervalMs = DEFAULT_OPS_POLL_MS, signal, fetchImpl } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`invalid OPS_POLL_MS: ${String(intervalMs)}`);
  }
  const isAborted = (): boolean => signal?.aborted === true;
  let failures = 0;
  while (!isAborted()) {
    const startedAt = Date.now();
    let delayMs = intervalMs;
    try {
      const rows = await fetchTafAdvisories(db, { fetchImpl });
      const inserted = applyTafAdvisories(db, rows);
      const pruned = pruneTafAdvisories(
        db,
        Math.floor(Date.now() / 1000) - TAF_RETENTION_SEC,
      );
      console.log(`ops: fetched ${rows.length} rows, inserted ${inserted}, pruned ${pruned}`);
      failures = 0;
    } catch (error) {
      if (isAborted()) {
        break;
      }
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`ops: ${message}`);
      delayMs = Math.min(intervalMs * 2 ** Math.min(failures - 1, 6), MAX_OPS_BACKOFF_MS);
    }
    try {
      await delay(Math.max(delayMs - (Date.now() - startedAt), 0), undefined, { signal });
    } catch {
      // Aborted while sleeping.
    }
  }
}
