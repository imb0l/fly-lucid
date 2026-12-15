import { setTimeout as delay } from 'node:timers/promises';

import type { Db } from '../db/db.js';

export const WEATHER_API_URL = 'https://api.open-meteo.com/v1/forecast';
export const WEATHER_TIMEOUT_MS = 15_000;
export const DEFAULT_WEATHER_POLL_MS = 15 * 60_000;
export const MAX_WEATHER_BACKOFF_MS = 60 * 60_000;
export const WEATHER_USER_AGENT = 'fly-lucid-weather/1.0';
/** Keep one month of point-in-time weather forecasts for calibration. */
export const WEATHER_RETENTION_SEC = 30 * 86_400;

export interface WeatherForecastRow {
  airport: string;
  fetchedAt: number;
  validAt: number;
  precipitationMm: number | null;
  showersMm: number | null;
  windKt: number | null;
  gustKt: number | null;
  visibilityM: number | null;
  weatherCode: number | null;
}

interface HourlyWeather {
  time?: Array<string>;
  precipitation?: Array<number | null>;
  showers?: Array<number | null>;
  wind_speed_10m?: Array<number | null>;
  wind_gusts_10m?: Array<number | null>;
  visibility?: Array<number | null>;
  weather_code?: Array<number | null>;
}

interface OpenMeteoResponse {
  hourly?: HourlyWeather;
}

interface AirportWeatherPoint {
  iata: string;
  lat: number;
  lon: number;
}

export interface WeatherFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowSec?: number;
  hours?: number;
}

function numberAt(values: Array<number | null> | undefined, index: number): number | null {
  if (values === undefined) {
    return null;
  }
  const value = values[index];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Build the batch request URL for every airport with coordinates. */
export function buildWeatherUrl(airports: AirportWeatherPoint[], hours: number): string {
  const url = new URL(WEATHER_API_URL);
  url.searchParams.set('latitude', airports.map((airport) => String(airport.lat)).join(','));
  url.searchParams.set('longitude', airports.map((airport) => String(airport.lon)).join(','));
  url.searchParams.set(
    'hourly',
    'precipitation,showers,wind_speed_10m,wind_gusts_10m,visibility,weather_code',
  );
  url.searchParams.set('past_hours', '1');
  url.searchParams.set('forecast_hours', String(hours));
  url.searchParams.set('wind_speed_unit', 'kn');
  url.searchParams.set('timezone', 'UTC');
  return url.toString();
}

/** Parse an Open-Meteo batch payload into hourly point-in-time forecast rows. */
export function parseWeatherPayload(
  payload: unknown,
  airports: AirportWeatherPoint[],
  fetchedAt: number,
): WeatherForecastRow[] {
  const responses: unknown[] = Array.isArray(payload) ? payload : [payload];
  if (responses.length !== airports.length) {
    throw new Error(
      `weather response count ${responses.length} does not match airport count ${airports.length}`,
    );
  }
  const rows: WeatherForecastRow[] = [];
  responses.forEach((rawResponse, airportIndex) => {
    const airport = airports[airportIndex];
    if (airport === undefined) {
      return;
    }
    const response = rawResponse as OpenMeteoResponse;
    const hourly = response.hourly;
    const times = hourly?.time;
    if (hourly === undefined || times === undefined) {
      return;
    }
    times.forEach((time, index) => {
      const validAt = Math.floor(Date.parse(`${time}Z`) / 1000);
      if (!Number.isFinite(validAt)) {
        return;
      }
      rows.push({
        airport: airport.iata,
        fetchedAt,
        validAt,
        precipitationMm: numberAt(hourly.precipitation, index),
        showersMm: numberAt(hourly.showers, index),
        windKt: numberAt(hourly.wind_speed_10m, index),
        gustKt: numberAt(hourly.wind_gusts_10m, index),
        visibilityM: numberAt(hourly.visibility, index),
        weatherCode: numberAt(hourly.weather_code, index),
      });
    });
  });
  return rows;
}

/** Fetch hourly weather forecasts for every seeded airport in one batch request. */
export async function fetchWeatherForecasts(
  db: Db,
  options: WeatherFetchOptions = {},
): Promise<WeatherForecastRow[]> {
  const airports = db
    .prepare<[], AirportWeatherPoint>(
      'SELECT iata, lat, lon FROM airports WHERE lat IS NOT NULL AND lon IS NOT NULL ORDER BY iata',
    )
    .all();
  if (airports.length === 0) {
    return [];
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? WEATHER_TIMEOUT_MS;
  const hours = options.hours ?? 24;
  const fetchedAt = options.nowSec ?? Math.floor(Date.now() / 1000);
  const url = buildWeatherUrl(airports, hours);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': WEATHER_USER_AGENT, Accept: 'application/json' },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`weather request failed: ${reason}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`weather returned HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  return parseWeatherPayload(payload, airports, fetchedAt);
}

/** Store forecast rows idempotently. */
export function applyWeatherForecasts(db: Db, rows: WeatherForecastRow[]): number {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO weather_forecast (
      airport, fetched_at, valid_at, precipitation_mm, showers_mm,
      wind_kt, gust_kt, visibility_m, weather_code
    ) VALUES (
      @airport, @fetchedAt, @validAt, @precipitationMm, @showersMm,
      @windKt, @gustKt, @visibilityM, @weatherCode
    )
  `);
  const run = db.transaction((items: WeatherForecastRow[]): number => {
    let changes = 0;
    for (const row of items) {
      changes += insert.run(row).changes;
    }
    return changes;
  });
  return run(rows);
}

/** Delete weather forecast rows fetched before `beforeTs`; returns rows removed. */
export function pruneWeatherForecasts(db: Db, beforeTs: number): number {
  return db.prepare('DELETE FROM weather_forecast WHERE fetched_at < ?').run(beforeTs).changes;
}

export interface WeatherFeature {
  precipitationMm: number | null;
  showersMm: number | null;
  windKt: number | null;
  gustKt: number | null;
  visibilityM: number | null;
  weatherCode: number | null;
  validAt: number;
  fetchedAt: number;
}

interface WeatherDbRow {
  precipitation_mm: number | null;
  showers_mm: number | null;
  wind_kt: number | null;
  gust_kt: number | null;
  visibility_m: number | null;
  weather_code: number | null;
  valid_at: number;
  fetched_at: number;
}

/**
 * Latest hourly forecast valid nearest `validTs` that was already fetched by
 * `availableByTs`. Never reads a row fetched after forecast issue time.
 */
export function readWeatherFeature(
  db: Db,
  airport: string,
  validTs: number,
  availableByTs: number,
): WeatherFeature | null {
  const row = db
    .prepare<{ airport: string; target: number; lo: number; hi: number; availableBy: number }, WeatherDbRow>(
      `SELECT precipitation_mm, showers_mm, wind_kt, gust_kt, visibility_m,
              weather_code, valid_at, fetched_at
       FROM weather_forecast
       WHERE airport = :airport
         AND fetched_at <= :availableBy
         AND valid_at BETWEEN :lo AND :hi
       ORDER BY ABS(valid_at - :target) ASC, fetched_at DESC
       LIMIT 1`,
    )
    .get({
      airport,
      target: validTs,
      lo: validTs - 5400,
      hi: validTs + 5400,
      availableBy: availableByTs,
    });
  if (row === undefined) {
    return null;
  }
  return {
    precipitationMm: row.precipitation_mm,
    showersMm: row.showers_mm,
    windKt: row.wind_kt,
    gustKt: row.gust_kt,
    visibilityM: row.visibility_m,
    weatherCode: row.weather_code,
    validAt: row.valid_at,
    fetchedAt: row.fetched_at,
  };
}

export interface WeatherPair {
  origin: WeatherFeature | null;
  dest: WeatherFeature | null;
}

/** Point-in-time weather at origin and destination valid around the target departure. */
export function readWeatherPair(
  db: Db,
  origin: string,
  dest: string,
  validTs: number,
  availableByTs: number,
): WeatherPair {
  return {
    origin: readWeatherFeature(db, origin, validTs, availableByTs),
    dest: readWeatherFeature(db, dest, validTs, availableByTs),
  };
}

export interface WeatherPollerOptions {
  db: Db;
  intervalMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Fetch weather forecasts forever until aborted. Failures back off exponentially
 * and never block the aircraft poller: weather runs as its own service/process.
 */
export async function runWeatherPoller(options: WeatherPollerOptions): Promise<void> {
  const { db, intervalMs = DEFAULT_WEATHER_POLL_MS, signal, fetchImpl } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`invalid WEATHER_POLL_MS: ${String(intervalMs)}`);
  }
  const isAborted = (): boolean => signal?.aborted === true;
  let failures = 0;
  while (!isAborted()) {
    const startedAt = Date.now();
    let delayMs = intervalMs;
    try {
      const rows = await fetchWeatherForecasts(db, { fetchImpl });
      const inserted = applyWeatherForecasts(db, rows);
      const pruned = pruneWeatherForecasts(db, Math.floor(Date.now() / 1000) - WEATHER_RETENTION_SEC);
      console.log(`weather: fetched ${rows.length} rows, inserted ${inserted}, pruned ${pruned}`);
      failures = 0;
    } catch (error) {
      if (isAborted()) {
        break;
      }
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`weather: ${message}`);
      delayMs = Math.min(intervalMs * 2 ** Math.min(failures - 1, 6), MAX_WEATHER_BACKOFF_MS);
    }
    try {
      await delay(Math.max(delayMs - (Date.now() - startedAt), 0), undefined, { signal });
    } catch {
      // Aborted while sleeping.
    }
  }
}
