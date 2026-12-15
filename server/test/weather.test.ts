import { describe, expect, it } from 'vitest';

import { openDb, type Db } from '../src/db/db.js';
import {
  applyWeatherForecasts,
  buildWeatherUrl,
  fetchWeatherForecasts,
  parseWeatherPayload,
  pruneWeatherForecasts,
  readWeatherFeature,
  readWeatherPair,
} from '../src/ingest/weather.js';

function dbWithAirports(): Db {
  const db = openDb(':memory:');
  const insert = db.prepare(
    'INSERT INTO airports (iata, icao, name, lat, lon) VALUES (?, NULL, ?, ?, ?)',
  );
  insert.run('ABV', 'Abuja', 9.0068, 7.2632);
  insert.run('LOS', 'Lagos', 6.5774, 3.3212);
  return db;
}

function payloadFor(time: string): unknown {
  return [
    {
      hourly: {
        time: [time],
        precipitation: [2.5],
        showers: [1.25],
        wind_speed_10m: [12.4],
        wind_gusts_10m: [25.1],
        visibility: [4500],
        weather_code: [61],
      },
    },
    {
      hourly: {
        time: [time],
        precipitation: [0.0],
        showers: [0.0],
        wind_speed_10m: [6.2],
        wind_gusts_10m: [11.0],
        visibility: [12000],
        weather_code: [2],
      },
    },
  ];
}

describe('weather forecast ingestion and point-in-time lookup', () => {
  it('builds a batch URL for all airport coordinates', () => {
    const db = dbWithAirports();
    const airports = db.prepare<[], { iata: string; lat: number; lon: number }>('SELECT iata, lat, lon FROM airports ORDER BY iata').all();
    const url = new URL(buildWeatherUrl(airports, 24));
    expect(url.origin + url.pathname).toBe('https://api.open-meteo.com/v1/forecast');
    expect(url.searchParams.get('latitude')).toBe('9.0068,6.5774');
    expect(url.searchParams.get('longitude')).toBe('7.2632,3.3212');
    expect(url.searchParams.get('wind_speed_unit')).toBe('kn');
    expect(url.searchParams.get('forecast_hours')).toBe('24');
    expect(url.searchParams.get('hourly')).toContain('wind_gusts_10m');
  });

  it('parses batch hourly payloads and stores rows idempotently', () => {
    const db = dbWithAirports();
    const airports = db.prepare<[], { iata: string; lat: number; lon: number }>('SELECT iata, lat, lon FROM airports ORDER BY iata').all();
    const rows = parseWeatherPayload(payloadFor('2026-12-15T14:00'), airports, 1000);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      airport: 'ABV',
      fetchedAt: 1000,
      validAt: Date.UTC(2026, 11, 15, 14, 0) / 1000,
      precipitationMm: 2.5,
      windKt: 12.4,
      gustKt: 25.1,
      visibilityM: 4500,
      weatherCode: 61,
    });
    expect(applyWeatherForecasts(db, rows)).toBe(2);
    expect(applyWeatherForecasts(db, rows)).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM weather_forecast').get()).toEqual({ n: 2 });
  });

  it('fetches with an injected transport and parses the response', async () => {
    const db = dbWithAirports();
    let requestedUrl = '';
    const fakeFetch = async (input: string | URL | Request): Promise<Response> => {
      requestedUrl = String(input);
      return new Response(JSON.stringify(payloadFor('2026-12-15T15:00')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const rows = await fetchWeatherForecasts(db, {
      fetchImpl: fakeFetch as typeof fetch,
      nowSec: 1234,
      hours: 6,
    });
    expect(requestedUrl).toContain('api.open-meteo.com');
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.fetchedAt === 1234)).toBe(true);
  });

  it('prunes weather forecast rows older than the retention cutoff', () => {
    const db = dbWithAirports();
    const validAt = Date.UTC(2026, 11, 15, 14, 0) / 1000;
    const row = {
      airport: 'ABV',
      validAt,
      precipitationMm: 1,
      showersMm: 0,
      windKt: 5,
      gustKt: 8,
      visibilityM: 9000,
      weatherCode: 1,
    };
    applyWeatherForecasts(db, [
      { ...row, fetchedAt: 1000 },
      { ...row, fetchedAt: 5000 },
    ]);
    expect(pruneWeatherForecasts(db, 3000)).toBe(1);
    expect(db.prepare('SELECT fetched_at FROM weather_forecast').all()).toEqual([
      { fetched_at: 5000 },
    ]);
  });

  it('selects the latest forecast already available at issue time and never future fetches', () => {
    const db = dbWithAirports();
    const validAt = Date.UTC(2026, 11, 15, 14, 0) / 1000;
    const base = {
      airport: 'ABV',
      validAt,
      showersMm: 0,
      windKt: 5,
      gustKt: 8,
      visibilityM: 9000,
      weatherCode: 1,
    };
    applyWeatherForecasts(db, [
      { ...base, fetchedAt: 500, precipitationMm: 0.5 },
      { ...base, fetchedAt: 1000, precipitationMm: 2.5 },
      { ...base, fetchedAt: 2000, precipitationMm: 9.9 },
    ]);
    expect(readWeatherFeature(db, 'ABV', validAt + 600, 700)?.precipitationMm).toBe(0.5);
    expect(readWeatherFeature(db, 'ABV', validAt + 600, 1500)?.precipitationMm).toBe(2.5);
    const pair = readWeatherPair(db, 'ABV', 'LOS', validAt + 600, 1500);
    expect(pair.origin?.precipitationMm).toBe(2.5);
    expect(pair.dest).toBeNull();
  });
});
