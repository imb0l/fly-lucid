import { describe, expect, it, vi } from 'vitest';

import { BOUNDS, FEED_URL } from '../src/feed/fr24.js';
import {
  OPEN_SKY_URL,
  OPEN_SKY_USER_AGENT,
  buildOpenSkyUrl,
  fetchOpenSkySnapshot,
  parseOpenSkySnapshot,
} from '../src/feed/opensky.js';
import { runPoller } from '../src/ingest/poller.js';
import { openDb } from '../src/db/db.js';
import { seedAirports } from '../src/db/seed-airports.js';

const BOUNDING = {
  minLat: BOUNDS.minLat,
  maxLat: BOUNDS.maxLat,
  minLon: BOUNDS.minLon,
  maxLon: BOUNDS.maxLon,
};

function response(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return new Response(init?.ok === false ? 'nope' : JSON.stringify(body), {
    status: init?.status ?? (init?.ok === false ? 503 : 200),
  });
}

describe('buildOpenSkyUrl', () => {
  it('adds lamin/lomin/lamax/lomax for the default FR24 bounds', () => {
    const url = new URL(buildOpenSkyUrl());
    expect(url.origin + url.pathname).toBe(OPEN_SKY_URL);
    expect(url.searchParams.get('lamin')).toBe(String(BOUNDS.minLat));
    expect(url.searchParams.get('lomin')).toBe(String(BOUNDS.minLon));
    expect(url.searchParams.get('lamax')).toBe(String(BOUNDS.maxLat));
    expect(url.searchParams.get('lomax')).toBe(String(BOUNDS.maxLon));
  });

  it('accepts custom bounds', () => {
    const url = new URL(buildOpenSkyUrl({ minLat: 1, maxLat: 2, minLon: 3, maxLon: 4 }));
    expect(url.searchParams.get('lamin')).toBe('1');
    expect(url.searchParams.get('lomin')).toBe('3');
    expect(url.searchParams.get('lamax')).toBe('2');
    expect(url.searchParams.get('lomax')).toBe('4');
  });
});

describe('parseOpenSkySnapshot', () => {
  const time = 1_700_000_000;

  function state(overrides: Record<number, unknown> = {}): unknown[] {
    return [
      'ABC123',
      'SKY123  ',
      'Origin country',
      null,
      time,
      6.5,
      8.5,
      10_668,
      false,
      250,
      92.5,
      null,
      null,
      10_810,
      null,
      null,
      null,
      null,
    ].map((v, i) => (i in overrides ? overrides[i] : v));
  }

  it('throws on a malformed payload', () => {
    expect(() => parseOpenSkySnapshot(null)).toThrow('invalid OpenSky payload');
    expect(() => parseOpenSkySnapshot('nope')).toThrow('invalid OpenSky payload');
    expect(() => parseOpenSkySnapshot({})).toThrow('invalid OpenSky payload');
    expect(() => parseOpenSkySnapshot({ time, states: 'x' })).toThrow('invalid OpenSky payload');
  });

  it('maps a well-formed state row to an Aircraft record', () => {
    const aircraft = parseOpenSkySnapshot({ time, states: [state()] });
    expect(aircraft).toHaveLength(1);
    expect(aircraft[0]).toEqual({
      hex: 'abc123',
      reg: null,
      type: null,
      flt: 'SKY123',
      airline: null,
      lat: 8.5,
      lon: 6.5,
      altFt: 35_000,
      gsKt: 486,
      hdg: 93,
      onGround: false,
      orig: null,
      dest: null,
      ts: time,
    });
  });

  it('skips empty hex, non-finite positions, and out-of-bounds aircraft', () => {
    const aircraft = parseOpenSkySnapshot({
      time,
      states: [
        state({ 0: '  ' }),
        state({ 5: null }),
        state({ 6: null }),
        state({ 6: BOUNDS.maxLat + 0.1 }),
        state({ 5: BOUNDS.minLon - 0.1 }),
        state(),
      ],
    });
    expect(aircraft).toHaveLength(1);
    expect(aircraft[0]?.hex).toBe('abc123');
  });

  it('falls back to geo_altitude and payload.time', () => {
    const aircraft = parseOpenSkySnapshot({
      time,
      states: [state({ 7: null, 4: null })],
    });
    expect(aircraft[0]?.altFt).toBe(35_466);
    expect(aircraft[0]?.ts).toBe(time);
  });

  it('treats numeric on_ground as truthy and null callsign as no flight', () => {
    const aircraft = parseOpenSkySnapshot({
      time,
      states: [state({ 8: 1, 1: null })],
    });
    expect(aircraft[0]?.onGround).toBe(true);
    expect(aircraft[0]?.flt).toBeNull();
  });

  it('skips states with no usable timestamp', () => {
    const aircraft = parseOpenSkySnapshot({ states: [state({ 4: null }), state({ 4: -5 })] });
    expect(aircraft).toHaveLength(0);
  });
});

describe('fetchOpenSkySnapshot', () => {
  it('sends the OpenSky URL, UA and Accept header, and parses the payload', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      response({ time: 123, states: [['abc123', null, null, null, 123, 5, 6, null, 0, null, null, null, null, null]] }),
    );
    const aircraft = await fetchOpenSkySnapshot({ fetchImpl });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(buildOpenSkyUrl(BOUNDING));
    expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).toEqual({
      'User-Agent': OPEN_SKY_USER_AGENT,
      Accept: 'application/json',
    });
    expect(aircraft).toHaveLength(1);
    expect(aircraft[0]?.ts).toBe(123);
  });

  it('throws on HTTP error and invalid JSON', async () => {
    await expect(
      fetchOpenSkySnapshot({ fetchImpl: (async () => response({}, { ok: false, status: 429 })) as typeof fetch }),
    ).rejects.toThrow('HTTP 429');
    await expect(
      fetchOpenSkySnapshot({ fetchImpl: (async () => new Response('<html>')) as typeof fetch }),
    ).rejects.toThrow('invalid JSON');
  });

  /** A fetch stub that honors the signal the adapter passes, like real fetch does. */
  function abortAwareFetch(signal: AbortSignal): typeof fetch {
    return (() => {
      signal.throwIfAborted();
      return Promise.reject(new Error('aborted before responding'));
    }) as unknown as typeof fetch;
  }

  it('rejects immediately when the caller signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchOpenSkySnapshot({ signal: controller.signal, fetchImpl: abortAwareFetch(controller.signal) }),
    ).rejects.toThrow('OpenSky request failed: This operation was aborted');
  });

  it('aborts the fetch when the caller signal fires while the fetch is pending', async () => {
    const { promise, reject } = Promise.withResolvers<Response>();
    const controller = new AbortController();
    // Like real fetch, the stub only rejects once the signal it was handed fires.
    const pending = fetchOpenSkySnapshot({
      signal: controller.signal,
      fetchImpl: ((_url: string, init?: { signal?: AbortSignal }) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')));
        return promise;
      }) as unknown as typeof fetch,
    });
    controller.abort();
    await expect(pending).rejects.toThrow('OpenSky request failed');
  });
});

describe('poller backup fallback', () => {
  it('applies the backup snapshot when the primary always fails, then exits on abort', async () => {
    const db = openDb(':memory:');
    seedAirports(db);

    const aircraft = {
      hex: 'deadbe',
      reg: null,
      type: null,
      flt: 'TEST1',
      airline: null,
      lat: 6.5,
      lon: 3.4,
      altFt: 10_000,
      gsKt: 300,
      hdg: 90,
      onGround: false,
      orig: null,
      dest: null,
      ts: 1_700_000_000,
    };

    const controller = new AbortController();
    const primary = vi.fn<(url: string, signal?: AbortSignal) => Promise<never>>(
      (url) => Promise.reject(new Error(`primary down for ${url}`)),
    );
    const backup = vi.fn<(signal?: AbortSignal) => Promise<unknown>>((_signal) => {
      controller.abort();
      return Promise.resolve([aircraft]);
    });

    await expect(
      runPoller({
        db,
        feedUrl: FEED_URL,
        pollMs: 100_000,
        signal: controller.signal,
        fetchPrimary: primary as never,
        fetchBackup: backup as never,
      }),
    ).resolves.toBeUndefined();

    expect(primary).toHaveBeenCalled();
    expect(backup).toHaveBeenCalledOnce();

    const states = db.prepare<[], { hex: string }>('SELECT hex FROM aircraft_state').all();
    expect(states.some((r) => r.hex === 'deadbe')).toBe(true);
    const ok = db.prepare<[], { n: number }>('SELECT count(*) AS n FROM poll_log WHERE ok = 1').get();
    expect(ok?.n ?? 0).toBeGreaterThanOrEqual(1);

    db.close();
  });

  it('logs a combined failure when the backup is unavailable', async () => {
    const db = openDb(':memory:');
    seedAirports(db);

    const controller = new AbortController();
    const pollMs = 1;
    let first = true;
    const primary: (url: string, signal?: AbortSignal) => Promise<never> = () => {
      if (first) {
        first = false;
      } else {
        // Abort during the second attempt: the failure of the first is already logged.
        controller.abort();
      }
      return Promise.reject(new Error('primary down'));
    };

    await expect(
      runPoller({
        db,
        pollMs,
        signal: controller.signal,
        fetchPrimary: primary as never,
      }),
    ).resolves.toBeUndefined();

    const fail = db
      .prepare<[], { n: number; error: string | null }>(
        'SELECT count(*) AS n, min(error) AS error FROM poll_log WHERE ok = 0',
      )
      .get();
    expect(fail?.n ?? 0).toBeGreaterThanOrEqual(1);
    expect(fail?.error).toContain('primary down');

    db.close();
  });
});
