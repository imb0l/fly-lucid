import { BOUNDS } from './fr24.js';
import type { Aircraft } from './types.js';

export const OPEN_SKY_URL = 'https://opensky-network.org/api/states/all';
export const OPEN_SKY_TIMEOUT_MS = 15_000;
export const OPEN_SKY_USER_AGENT = 'fly-lucid-opensky/1.0';

/** Build an OpenSky states/all URL scoped to the FR24 Nigeria bounding box. */
export function buildOpenSkyUrl(bounds: typeof BOUNDS = BOUNDS): string {
  const params = new URLSearchParams({
    lamin: String(bounds.minLat),
    lomin: String(bounds.minLon),
    lamax: String(bounds.maxLat),
    lomax: String(bounds.maxLon),
  });
  return `${OPEN_SKY_URL}?${params.toString()}`;
}

interface OpenSkyTime {
  time?: unknown;
}

interface OpenSkyPayload extends OpenSkyTime {
  states?: unknown;
}

const FT_PER_M = 3.28084;
const KT_PER_MS = 1.94384;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Parse an OpenSky /states/all payload. Throws on a malformed top-level
 * payload; individual unusable state rows are skipped.
 *
 * Index map (OpenSky Network API):
 * 0 icao24, 1 callsign, 4 last_contact, 5 longitude, 6 latitude,
 * 7 baro_altitude (m), 8 on_ground, 9 velocity (m/s), 10 true_track (deg),
 * 13 geo_altitude (m).
 */
export function parseOpenSkySnapshot(payload: unknown, bounds: typeof BOUNDS = BOUNDS): Aircraft[] {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('invalid OpenSky payload');
  }
  const record = payload as OpenSkyPayload;
  // `states: null` is valid empty coverage (happens when the API has no data).
  if (record.states === null) {
    return [];
  }
  if (!Array.isArray(record.states)) {
    throw new Error('invalid OpenSky payload');
  }

  const payloadTime = isFiniteNumber(record.time) ? record.time : null;

  const aircraft: Aircraft[] = [];

  for (const value of record.states) {
    if (!Array.isArray(value)) {
      continue;
    }
    const hexRaw: unknown = value[0];
    if (typeof hexRaw !== 'string' || hexRaw.trim().length === 0) {
      continue;
    }
    const hex = hexRaw.trim().toLowerCase();

    const lat: unknown = value[6];
    const lon: unknown = value[5];
    if (!isFiniteNumber(lat) || !isFiniteNumber(lon)) {
      continue;
    }
    if (lat < bounds.minLat || lat > bounds.maxLat || lon < bounds.minLon || lon > bounds.maxLon) {
      continue;
    }

    const baroAlt = isFiniteNumber(value[7]) ? value[7] : null;
    const geoAlt = isFiniteNumber(value[13]) ? value[13] : null;
    const altM = baroAlt ?? geoAlt;
    const altFt = altM !== null ? Math.round(altM * FT_PER_M) : null;

    const velocity = isFiniteNumber(value[9]) ? value[9] : null;
    const gsKt = velocity !== null ? Math.round(velocity * KT_PER_MS) : null;

    const track = isFiniteNumber(value[10]) ? value[10] : null;
    const hdg = track !== null ? Math.round(track) : null;

    let ts = 0;
    const lastContact = value[4];
    if (isFiniteNumber(lastContact) && lastContact > 0) {
      ts = Math.trunc(lastContact);
    } else if (payloadTime !== null && payloadTime > 0) {
      ts = Math.trunc(payloadTime);
    }
    if (ts <= 0) {
      continue;
    }

    const callsign = value[1];
    const flt =
      typeof callsign === 'string' && callsign.trim().length > 0 ? callsign.trim().toUpperCase() : null;

    aircraft.push({
      hex,
      reg: null,
      type: null,
      flt,
      airline: null,
      lat,
      lon,
      altFt,
      gsKt,
      hdg,
      onGround: Boolean(value[8]),
      orig: null,
      dest: null,
      ts,
    });
  }

  return aircraft;
}

/** Fetch the current OpenSky snapshot scoped to the FR24 Nigeria bounding box. */
export async function fetchOpenSkySnapshot(
  options: {
    signal?: AbortSignal;
    url?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<Aircraft[]> {
  const { signal, url = buildOpenSkyUrl(), fetchImpl = fetch } = options;
  const timeout = AbortSignal.timeout(OPEN_SKY_TIMEOUT_MS);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      signal: combined,
      headers: { 'User-Agent': OPEN_SKY_USER_AGENT, Accept: 'application/json' },
    });
  } catch (error) {
    throw new Error(`OpenSky request failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }

  if (!response.ok) {
    throw new Error(`OpenSky returned HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch (error) {
    throw new Error('OpenSky returned invalid JSON', { cause: error });
  }

  return parseOpenSkySnapshot(payload);
}
