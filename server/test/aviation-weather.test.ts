import { describe, expect, it, vi } from 'vitest';

import { openDb, type Db } from '../src/db/db.js';
import {
  applyTafAdvisories,
  fetchTafAdvisories,
  parseTafPayload,
  parseTafText,
  pruneTafAdvisories,
  readTafFeature,
  runOpsPoller,
} from '../src/ingest/aviation-weather.js';

function dbWithAirports(): Db {
  const db = openDb(':memory:');
  const insert = db.prepare(
    'INSERT INTO airports (iata, icao, name, lat, lon) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('LOS', 'DNMM', 'Lagos', 6.5774, 3.3212);
  insert.run('ABV', 'DNAA', 'Abuja', 9.0068, 7.2632);
  return db;
}

function payloadFor(rawLos: string): unknown {
  return [
    {
      icaoId: 'DNMM',
      issueTime: '2026-12-15T06:00:00Z',
      validTimeFrom: 1765788000,
      validTimeTo: 1765879200,
      rawTAF: rawLos,
    },
    {
      icaoId: 'DNAA',
      issueTime: '2026-12-15T06:00:00Z',
      validTimeFrom: 1765788000,
      validTimeTo: 1765879200,
      rawTAF: 'DNAA 151200Z 1518/1624 07010KT 6000 NSC',
    },
  ];
}

describe('parseTafText heuristics', () => {
  it('parses a calm hazy TAF', () => {
    const parsed = parseTafText('DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC');
    expect(parsed).toEqual({
      minVisibilityM: 4000,
      maxGustKt: null,
      hasConvective: false,
      hasPrecip: false,
    });
  });

  it('parses a convective gusty TAF', () => {
    const parsed = parseTafText(
      'DNAA 151200Z 1518/1624 07015G35KT 3000 TSRA BKN020CB OVC040',
    );
    expect(parsed).toEqual({
      minVisibilityM: 3000,
      maxGustKt: 35,
      hasConvective: true,
      hasPrecip: true,
    });
  });

  it('treats CAVOK as 9999 m visibility and reports the strongest gust', () => {
    const parsed = parseTafText('DNMM 151200Z 1518/1624 20010G28KT CAVOK');
    expect(parsed.minVisibilityM).toBe(9999);
    expect(parsed.maxGustKt).toBe(28);
    expect(parsed.hasConvective).toBe(false);
  });

  it('ignores RVR slash groups and cloud digit runs', () => {
    const parsed = parseTafText('DNMM 151200Z 1518/1624 27010KT 8000 RA BKN020');
    // "8000" is the only standalone 4-digit group; BKN020 is attached to letters.
    expect(parsed.minVisibilityM).toBe(8000);
    expect(parsed.hasPrecip).toBe(true);
  });
});

describe('parseTafPayload matching and filtering', () => {
  it('matches known ICAOs and skips unknown or malformed rows', () => {
    const db = dbWithAirports();
    const airports = db
      .prepare<[], { iata: string; icao: string | null }>(
        'SELECT iata, icao FROM airports ORDER BY iata',
      )
      .all();
    const payload = [
      ...payloadFor('DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC'),
      { icaoId: 'KJFK', rawTAF: 'KJFK 151200Z VRB03KT 9999' }, // unknown airport
      { icaoId: 'DNMM' }, // no rawTAF
      'not-an-object',
    ];
    const rows = parseTafPayload(payload, airports, 1000);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      airport: 'LOS',
      icao: 'DNMM',
      fetchedAt: 1000,
      issuedAt: Date.UTC(2026, 11, 15, 6) / 1000,
      validFrom: 1765788000,
      validTo: 1765879200,
      minVisibilityM: 4000,
    });
    expect(rows[1]).toMatchObject({ airport: 'ABV', icao: 'DNAA' });
  });

  it('deduplicates the same airport/raw text/valid window', () => {
    const db = dbWithAirports();
    const airports = db
      .prepare<[], { iata: string; icao: string | null }>(
        'SELECT iata, icao FROM airports ORDER BY iata',
      )
      .all();
    const raw = 'DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC';
    const rows = parseTafPayload(
      [
        { icaoId: 'DNMM', rawTAF: raw, validTimeFrom: 100, validTimeTo: 200 },
        { icaoId: 'dnmm', rawTAF: raw, validTimeFrom: 100, validTimeTo: 200 },
      ],
      airports,
      1000,
    );
    expect(rows).toHaveLength(1);
  });
});

describe('apply, lookup and prune', () => {
  function seedRows(db: Db): void {
    const insert = db.prepare(`
      INSERT INTO aviation_advisories (
        airport, icao, source, fetched_at, issued_at, valid_from, valid_to,
        raw_text, min_visibility_m, max_gust_kt, has_convective, has_precip
      ) VALUES (?, ?, 'taf', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Older fetch, still valid.
    insert.run('LOS', 'DNMM', 1000, 900, 900, 3000, 'OLD TAF 9999', 9999, null, 0, 0);
    // Latest fetch, valid window covering 2000-4000.
    insert.run('LOS', 'DNMM', 2000, 1900, 2000, 4000, 'NEW TAF 3000 TSRA', 3000, 35, 1, 1);
    // Latest fetch but valid only later.
    insert.run('LOS', 'DNMM', 2000, 1900, 5000, 8000, 'LATER TAF 9999', 9999, null, 0, 0);
    // Other airport.
    insert.run('ABV', 'DNAA', 2000, 1900, 2000, 4000, 'ABV TAF 9999', 9999, null, 0, 0);
  }

  it('stores rows idempotently', () => {
    const db = dbWithAirports();
    const airports = db
      .prepare<[], { iata: string; icao: string | null }>(
        'SELECT iata, icao FROM airports ORDER BY iata',
      )
      .all();
    const rows = parseTafPayload(payloadFor('DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC'), airports, 1000);
    expect(applyTafAdvisories(db, rows)).toBe(2);
    expect(applyTafAdvisories(db, rows)).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM aviation_advisories').get()).toEqual({ n: 2 });
  });

  it('reads point-in-time: ignores future fetches and requires valid window', () => {
    const db = dbWithAirports();
    seedRows(db);
    // Future fetch ignored; only the older already-fetched covering row is returned.
    expect(readTafFeature(db, 'LOS', 2500, 1500)).toMatchObject({
      rawText: 'OLD TAF 9999',
      fetchedAt: 1000,
    });
    // Window containment: at ts 2500 with availability 2500 the latest covering row wins.
    expect(readTafFeature(db, 'LOS', 2500, 2500)).toMatchObject({
      rawText: 'NEW TAF 3000 TSRA',
      fetchedAt: 2000,
      hasConvective: true,
      maxGustKt: 35,
    });
    // Before the valid window opens, only the earlier fetch covers it.
    expect(readTafFeature(db, 'LOS', 1500, 2500)).toMatchObject({
      rawText: 'OLD TAF 9999',
      fetchedAt: 1000,
    });
    // Valid only later is never returned for an earlier ts.
    expect(readTafFeature(db, 'LOS', 100, 2500)).toBeNull();
    // Other airports untouched.
    expect(readTafFeature(db, 'ABV', 2500, 2500)).toMatchObject({ rawText: 'ABV TAF 9999' });
  });

  it('prunes rows fetched before the cutoff', () => {
    const db = dbWithAirports();
    seedRows(db);
    expect(pruneTafAdvisories(db, 1500)).toBe(1);
    expect(pruneTafAdvisories(db, 1500)).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM aviation_advisories').get()).toEqual({ n: 3 });
  });
});

describe('fetchTafAdvisories', () => {
  it('requests all ICAOs in one URL and parses the response', async () => {
    const db = dbWithAirports();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(payloadFor('DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC')), {
        status: 200,
      }),
    );
    const rows = await fetchTafAdvisories(db, { fetchImpl, nowSec: 1000 });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe('https://aviationweather.gov/api/data/taf');
    expect(url.searchParams.get('ids')).toBe('DNAA,DNMM');
    expect(url.searchParams.get('format')).toBe('json');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ airport: 'LOS', icao: 'DNMM', fetchedAt: 1000 });
  });

  it('filters out invalid ICAO codes from the ids query param', async () => {
    const db = dbWithAirports();
    const insert = db.prepare(
      'INSERT INTO airports (iata, icao, name, lat, lon) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('BNI', 'NG-0004', 'Benin', 6.3174, 5.6208);
    insert.run('KAD', 'DN57', 'Kaduna', 10.6985, 7.3667);
    const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }));
    await fetchTafAdvisories(db, { fetchImpl, nowSec: 1000 });
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.searchParams.get('ids')).toBe('DNAA,DNMM');
  });

  it('returns [] without fetching when no airport has a valid ICAO', async () => {
    const db = openDb(':memory:');
    const insert = db.prepare(
      'INSERT INTO airports (iata, icao, name, lat, lon) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('BNI', 'NG-0004', 'Benin', 6.3174, 5.6208);
    const fetchImpl = vi.fn();
    const rows = await fetchTafAdvisories(db, { fetchImpl, nowSec: 1000 });
    expect(rows).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws on HTTP failure', async () => {
    const db = dbWithAirports();
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 }));
    await expect(fetchTafAdvisories(db, { fetchImpl })).rejects.toThrow('HTTP 503');
  });
});

describe('runOpsPoller', () => {
  it('applies and prunes each cycle, then exits on abort', async () => {
    const db = dbWithAirports();
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(payloadFor('DNMM 151200Z 1518/1624 VRB02KT 4000 HZ NSC')), {
        status: 200,
      }),
    );
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    const logSpy = vi
      .spyOn(console, 'log')
      .mockImplementation((line?: unknown) => {
        if (String(line).includes('ops: fetched 2 rows')) {
          resolve();
        }
      });
    const run = runOpsPoller({
      db,
      intervalMs: 10,
      signal: controller.signal,
      fetchImpl,
    });
    // Deterministic: the poller's own success log marks the completed cycle.
    await promise;
    controller.abort();
    await run;
    expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(db.prepare('SELECT count(*) AS n FROM aviation_advisories').get()).toEqual({ n: 2 });
    logSpy.mockRestore();
  });
});
