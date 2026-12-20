import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../src/api/app.js';
import { AIRLINES } from '../src/data/airlines.js';
import { openDb, type Db } from '../src/db/db.js';

// 2026-05-13T12:00:00Z == 13:00 WAT, so "today WAT" is 2026-05-13 for every test.
const NOW_SEC = Date.UTC(2026, 4, 13, 12, 0, 0) / 1000;
const NO_WEB_DIST = path.join(os.tmpdir(), 'fly-lucid-api-test-missing-web-dist');

const LOS = { iata: 'LOS', icao: 'DNMM', name: 'Murtala Muhammed International Airport', lat: 6.5774, lon: 3.3212 };
const ABV = { iata: 'ABV', icao: 'DNAA', name: 'Nnamdi Azikiwe International Airport', lat: 9.00679, lon: 7.26317 };

function watTs(dateWat: string, minutesOfDay: number): number {
  const [year, month, day] = dateWat.split('-').map(Number);
  // Midnight WAT is 23:00 UTC on the previous calendar day.
  return Date.UTC(year!, month! - 1, day!) / 1000 - 3600 + minutesOfDay * 60;
}

function seedDb(): Db {
  const db = openDb(':memory:');
  const insertAirport = db.prepare(
    'INSERT INTO airports (iata, icao, name, lat, lon) VALUES (?, ?, ?, ?, ?)',
  );
  insertAirport.run(LOS.iata, LOS.icao, LOS.name, LOS.lat, LOS.lon);
  insertAirport.run(ABV.iata, ABV.icao, ABV.name, ABV.lat, ABV.lon);

  db.prepare('INSERT INTO poll_log (ts, ok, aircraft, error) VALUES (?, 1, ?, NULL)').run(
    NOW_SEC - 20,
    37,
  );

  const insertState = db.prepare(
    `INSERT INTO aircraft_state
       (hex, reg, type, flt, airline, lat, lon, alt_ft, gs_kt, hdg,
        on_ground, orig, dest, ts, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertState.run(
    'ABC123', '5N-FRESH', 'B738', 'P47123', 'APO', 9.2, 7.4, 30000, 420, 30,
    0, 'ABV', 'LOS', NOW_SEC - 15, NOW_SEC - 15,
  );
  // Older than the 120 s live window: must not appear in /api/live.
  insertState.run(
    'DEF456', '5N-STALE', 'AT72', null, 'APO', 6.6, 3.4, 0, 0, null,
    1, 'LOS', 'ABV', NOW_SEC - 600, NOW_SEC - 600,
  );

  return db;
}

const DEP_DATES = ['2026-05-12', '2026-05-11', '2026-05-08', '2026-05-07', '2026-05-06'];

/** 5 weekday departures for P47443 plus a starved flight P47001 with 2 samples. */
function seedDepartures(db: Db): void {
  const insertEvent = db.prepare(
    `INSERT INTO events (hex, reg, flt, airline, kind, airport, dest, ts)
     VALUES (?, ?, ?, ?, 'DEP', ?, ?, ?)`,
  );
  DEP_DATES.forEach((dateWat, index) => {
    insertEvent.run(
      `AA${index}`, index === 0 ? '5N-LATEST' : `5N-PAST${index}`, 'P47443', 'APO',
      'LOS', 'ABV', watTs(dateWat, 14 * 60 + 40),
    );
  });
  insertEvent.run('BB0', '5N-TWO0', 'P47001', 'APO', 'LOS', 'ABV', watTs('2026-05-12', 13 * 60));
  insertEvent.run('BB1', '5N-TWO1', 'P47001', 'APO', 'LOS', 'ABV', watTs('2026-05-09', 13 * 60));
}

function makeApp(db: Db) {
  return buildApp(db, { now: () => NOW_SEC, webDist: NO_WEB_DIST });
}

describe('GET /api/health', () => {
  it('reports the last poll, freshness and the live aircraft count', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      lastPollTs: NOW_SEC - 20,
      lastPollOk: true,
      lastPollOkTs: NOW_SEC - 20,
      feedStale: false,
      aircraftNow: 1,
    });
    await app.close();
  });

  it('reports feedStale when the last successful poll is older than 180 s', async () => {
    const db = seedDb();
    db.prepare('DELETE FROM poll_log').run();
    db.prepare('INSERT INTO poll_log (ts, ok, aircraft, error) VALUES (?, 1, ?, NULL)').run(
      NOW_SEC - 300,
      12,
    );

    const app = makeApp(db);
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.json()).toMatchObject({
      ok: false,
      lastPollTs: NOW_SEC - 300,
      lastPollOk: true,
      lastPollOkTs: NOW_SEC - 300,
      feedStale: true,
    });
    await app.close();
  });

  it('marks the health response as no-store', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('GET /api/live', () => {
  it('returns only fresh aircraft with boolean onGround', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/live' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>[];
    expect(body).toHaveLength(1);
    expect(body[0]).toEqual({
      hex: 'ABC123',
      reg: '5N-FRESH',
      type: 'B738',
      flt: 'P47123',
      airline: 'APO',
      lat: 9.2,
      lon: 7.4,
      altFt: 30000,
      gsKt: 420,
      hdg: 30,
      onGround: false,
      orig: 'ABV',
      dest: 'LOS',
      ts: NOW_SEC - 15,
    });
    await app.close();
  });

  it('excludes rows whose observation is stale even when written recently', async () => {
    const db = seedDb();
    db.prepare(
      `INSERT INTO aircraft_state
         (hex, reg, type, flt, airline, lat, lon, alt_ft, gs_kt, hdg,
          on_ground, orig, dest, ts, updated_at)
       VALUES ('GHI789', '5N-OLD', 'B738', NULL, 'APO', 9.1, 7.3, 30000, 400, 90,
               0, 'ABV', 'LOS', ?, ?)`,
    ).run(NOW_SEC - 300, NOW_SEC - 5);

    const app = makeApp(db);
    const response = await app.inject({ method: 'GET', url: '/api/live' });
    const body = response.json() as { hex: string }[];

    expect(body.map((aircraft) => aircraft.hex)).toEqual(['ABC123']);

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.json()).toMatchObject({ aircraftNow: 1 });
    await app.close();
  });

  it('marks the live response as no-store', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/live' });

    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('GET /api/airports', () => {
  it('lists airports sorted by IATA code', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/airports' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      { iata: 'ABV', name: 'Nnamdi Azikiwe International Airport' },
      { iata: 'LOS', name: 'Murtala Muhammed International Airport' },
    ]);
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    await app.close();
  });
});

describe('GET /api/search validation', () => {
  const invalid: [string, unknown][] = [
    [
      '/api/search?origin=XXX&dest=ABV&date=2026-05-14&at=14:00',
      { error: 'invalid_airport', field: 'origin' },
    ],
    [
      '/api/search?origin=LOS&dest=LOS&date=2026-05-14&at=14:00',
      { error: 'invalid_airport', field: 'dest' },
    ],
    [
      '/api/search?origin=LOS&dest=ABV&date=2026-05-12&at=14:00',
      { error: 'invalid_date' },
    ],
    [
      '/api/search?origin=LOS&dest=ABV&date=2026-07-13&at=14:00',
      { error: 'invalid_date' },
    ],
    [
      '/api/search?origin=LOS&dest=ABV&date=2026-05-14&at=25:00',
      { error: 'invalid_time' },
    ],
  ];

  for (const [url, expected] of invalid) {
    it(`rejects ${url}`, async () => {
      const app = makeApp(seedDb());
      const response = await app.inject({ method: 'GET', url });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual(expected);
      await app.close();
    });
  }
});

describe('GET /api/search', () => {
  it('ranks a flight from its observed departures', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);
    const response = await app.inject({
      method: 'GET',
      url: '/api/search?origin=LOS&dest=ABV&date=2026-05-14&at=14:00',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      candidates: Record<string, unknown>[];
      insufficient: unknown;
    };
    expect(body).toMatchObject({
      origin: 'LOS',
      dest: 'ABV',
      date: '2026-05-14',
      at: '14:00',
      generatedAt: new Date(NOW_SEC * 1000).toISOString(),
      dataAsOf: new Date((NOW_SEC - 20) * 1000).toISOString(),
      feedStale: false,
      modelVersion: 'live-v10-2026-12-21',
    });
    expect(body.candidates).toEqual([
      {
        flightNo: 'P47443',
        airline: 'APO',
        airlineName: AIRLINES.APO?.name ?? null,
        bookingUrl: AIRLINES.APO?.bookingUrl ?? null,
        // All five samples are at 14:40, inside the [13:30, 15:00] window.
        score: 1,
        n: 5,
        p10: '13:20',
        p50: '14:40',
        p90: '16:40',
        safeBy: '12:20',
        tail: { reg: '5N-LATEST', status: 'unknown', adjusted: false },
      },
    ]);
    expect(body.insufficient).toEqual([{ flightNo: 'P47001', n: 2 }]);
    await app.close();
  });

  it('accepts the last supported day (today + 60)', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({
      method: 'GET',
      url: '/api/search?origin=LOS&dest=ABV&date=2026-07-12&at=14:00',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ date: '2026-07-12', at: '14:00' });
    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('GET /api/flights/:flt', () => {
  it('lists the newest departures first', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);
    const response = await app.inject({
      method: 'GET',
      url: '/api/flights/P47443?origin=LOS&dest=ABV',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      flt: 'P47443',
      origin: 'LOS',
      dest: 'ABV',
      dataAsOf: new Date((NOW_SEC - 20) * 1000).toISOString(),
      feedStale: false,
      samples: DEP_DATES.map((dateWat) => ({
        dateWat,
        timeWat: '14:40',
        weekday: true,
      })),
    });
    await app.close();
  });

  it('accepts a lowercase flight number and normalizes it', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);
    const response = await app.inject({
      method: 'GET',
      url: '/api/flights/p47443?origin=LOS&dest=ABV',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ flt: 'P47443', origin: 'LOS', dest: 'ABV' });
    await app.close();
  });

  it('rejects a malformed flight number', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/flights/TOOLONG' });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_flight' });
    await app.close();
  });

  it('rejects a flight number with invalid characters', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/flights/P%2047443' });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_flight' });
    await app.close();
  });

  it('rejects an unknown origin', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({
      method: 'GET',
      url: '/api/flights/P47443?origin=XXX&dest=ABV',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_airport', field: 'origin' });
    await app.close();
  });

  it('accepts a flight lookup without origin or destination', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);
    const response = await app.inject({
      method: 'GET',
      url: '/api/flights/P47443',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      flt: 'P47443',
      origin: null,
      dest: null,
      dataAsOf: new Date((NOW_SEC - 20) * 1000).toISOString(),
      feedStale: false,
      samples: DEP_DATES.map((dateWat) => ({
        dateWat,
        timeWat: '14:40',
        weekday: true,
      })),
    });
    await app.close();
  });

  it('marks the flight response as no-store', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/flights/P47443' });

    expect(response.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('static hosting', () => {
  it('serves the SPA shell and assets from web/dist', async () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-lucid-web-dist-'));
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><div id="root"></div>');
    fs.mkdirSync(path.join(dist, 'assets'));
    fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log("hi")');

    const app = buildApp(seedDb(), { now: () => NOW_SEC, webDist: dist });
    const shell = await app.inject({ method: 'GET', url: '/find' });
    expect(shell.statusCode).toBe(200);
    expect(shell.body).toContain('id="root"');

    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('console.log("hi")');

    await app.close();
    fs.rmSync(dist, { recursive: true, force: true });
  });

  it('answers JSON 404 for unknown API paths', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/api/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
    await app.close();
  });

  it('answers JSON 404 for web paths when web/dist is missing', async () => {
    const app = makeApp(seedDb());
    const response = await app.inject({ method: 'GET', url: '/find' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: 'not_found',
      message: 'web build not found',
    });
    await app.close();
  });
});

describe('GET /api/search forecast audit log', () => {
  const SEARCH_URL = '/api/search?origin=LOS&dest=ABV&date=2026-05-14&at=14:00';

  function forecastRows(db: Db): Record<string, unknown>[] {
    return db.prepare('SELECT * FROM forecast_log ORDER BY id').all() as Record<string, unknown>[];
  }

  it('appends one point-in-time row per returned candidate', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);

    const response = await app.inject({ method: 'GET', url: SEARCH_URL });
    expect(response.statusCode).toBe(200);

    const rows = forecastRows(db);
    // P47001 has only two samples, so it is insufficient and never logged.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      forecast_key: `${NOW_SEC}|LOS|ABV|2026-05-14|14:00|P47443|live-v10-2026-12-21`,
      issued_at: NOW_SEC,
      created_at: NOW_SEC,
      target_ts: watTs('2026-05-14', 14 * 60),
      target_date: '2026-05-14',
      horizon_min: 1500,
      flt: 'P47443',
      airline: 'APO',
      origin: 'LOS',
      dest: 'ABV',
      at_min: 14 * 60,
      p10: 13 * 60 + 20,
      p50: 14 * 60 + 40,
      p90: 16 * 60 + 40,
      safe_by: 12 * 60 + 20,
      n: 5,
      score: 1,
      tail_reg: '5N-LATEST',
      tail_status: 'unknown',
      tail_adjusted: 0,
      feed_stale: 0,
      event_max_id: 7,
      model_version: 'live-v10-2026-12-21',
    });
    await app.close();
  });

  it('keeps gated rotation status internal while exposing unknown publicly', async () => {
    const db = seedDb();
    seedDepartures(db);
    db.prepare(`
      INSERT INTO aircraft_state (
        hex, reg, flt, lat, lon, gs_kt, on_ground, dest, ts, updated_at
      ) VALUES (
        'ROTAPI', '5N-LATEST', 'P47800', 9.0068, 7.2632, 180, 0, 'LOS', ?, ?
      )
    `).run(NOW_SEC - 60, NOW_SEC - 30);
    const app = makeApp(db);

    const response = await app.inject({
      method: 'GET',
      url: '/api/search?origin=LOS&dest=ABV&date=2026-05-13&at=14:00',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().candidates[0].tail).toEqual({
      reg: '5N-LATEST',
      status: 'unknown',
      adjusted: false,
    });
    const rows = forecastRows(db);
    expect(rows[0]).toMatchObject({
      tail_status: 'rotation_inbound',
      tail_adjusted: 0,
    });
    await app.close();
  });

  it('logs point-in-time weather available at issue without using later fetches', async () => {
    const db = seedDb();
    seedDepartures(db);
    const targetTs = watTs('2026-05-14', 14 * 60);
    const insertWeather = db.prepare(`
      INSERT INTO weather_forecast (
        airport, fetched_at, valid_at, precipitation_mm, showers_mm,
        wind_kt, gust_kt, visibility_m, weather_code
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertWeather.run('LOS', NOW_SEC - 120, targetTs, 1.5, 0.5, 10, 20, 5000, 61);
    insertWeather.run('LOS', NOW_SEC + 60, targetTs, 9.9, 9.9, 99, 99, 100, 95);
    insertWeather.run('ABV', NOW_SEC + 60, targetTs, 8.8, 8.8, 88, 88, 100, 95);
    const app = makeApp(db);

    const response = await app.inject({ method: 'GET', url: SEARCH_URL });
    expect(response.statusCode).toBe(200);
    const rows = forecastRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      wx_origin_precip_mm: 1.5,
      wx_origin_wind_kt: 10,
      wx_origin_gust_kt: 20,
      wx_origin_visibility_m: 5000,
      wx_origin_code: 61,
      wx_origin_valid_at: targetTs,
      wx_origin_fetched_at: NOW_SEC - 120,
      wx_dest_precip_mm: null,
      wx_dest_fetched_at: null,
    });
    await app.close();
  });

  it('does not duplicate a repeated request issued in the same second', async () => {
    const db = seedDb();
    seedDepartures(db);
    const app = makeApp(db);

    await app.inject({ method: 'GET', url: SEARCH_URL });
    await app.inject({ method: 'GET', url: SEARCH_URL });

    expect(forecastRows(db)).toHaveLength(1);
    await app.close();
  });

  it('logs nothing when every flight is insufficient', async () => {
    const db = seedDb();
    db.prepare(
      `INSERT INTO events (hex, reg, flt, airline, kind, airport, dest, ts)
       VALUES ('CC0', '5N-ONE', 'P47002', 'APO', 'DEP', 'LOS', 'ABV', ?)`,
    ).run(watTs('2026-05-12', 9 * 60));
    const app = makeApp(db);

    const response = await app.inject({ method: 'GET', url: SEARCH_URL });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { candidates: unknown[] }).candidates).toEqual([]);
    expect(forecastRows(db)).toEqual([]);
    await app.close();
  });
});
