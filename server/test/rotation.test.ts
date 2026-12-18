import { describe, expect, it } from 'vitest';

import { openDb, type Db } from '../src/db/db.js';
import {
  estimateEventRotation,
  type EventRotationParams,
} from '../src/model/rotation.js';

const HOUR = 3600;
const MIN = 60;
/** WAT midnight at the start of 2026-11-10. */
const DAY_START = Date.UTC(2026, 10, 10) / 1000 - 3600;
const DATE_WAT = '2026-11-10';
/** 15:00 WAT on 2026-11-10. */
const NOW = DAY_START + 15 * HOUR;
const SAMPLES = [DAY_START + 16 * HOUR, DAY_START + 17 * HOUR + 30 * MIN];

let hexSeq = 0;

interface SeedEvent {
  reg: string | null;
  flt?: string | null;
  airline?: string | null;
  kind: 'DEP' | 'ARR';
  airport: string;
  dest?: string | null;
  ts: number;
}

function seedEvent(db: Db, event: SeedEvent): void {
  hexSeq += 1;
  db.prepare(
    `INSERT INTO events (hex, reg, flt, airline, kind, airport, dest, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `HEX${hexSeq}`,
    event.reg,
    event.flt ?? null,
    event.airline ?? null,
    event.kind,
    event.airport,
    event.dest ?? null,
    event.ts,
  );
}

function seedPair(
  db: Db,
  spec: {
    reg: string;
    flt: string | null;
    from: string;
    to: string;
    depTs: number;
    blockMin: number;
  },
): void {
  seedEvent(db, {
    reg: spec.reg,
    flt: spec.flt,
    kind: 'DEP',
    airport: spec.from,
    dest: spec.to,
    ts: spec.depTs,
  });
  seedEvent(db, {
    reg: spec.reg,
    flt: spec.flt,
    kind: 'ARR',
    airport: spec.to,
    dest: null,
    ts: spec.depTs + spec.blockMin * MIN,
  });
}

function baseParams(
  overrides: Partial<EventRotationParams> = {},
): EventRotationParams {
  return {
    origin: 'LOS',
    dest: 'ABV',
    dateWat: DATE_WAT,
    nowSec: NOW,
    flightNo: 'P47123',
    priorReg: '5N-TST',
    airline: 'Air Peace',
    samples: SAMPLES,
    ...overrides,
  };
}

describe('estimateEventRotation', () => {
  it('estimates an airborne inbound shift and floor from event history', () => {
    const db = openDb(':memory:');
    const reg = '5N-INB';
    const flt = 'P47123';
    const departureTs = DAY_START + 10 * HOUR; // 10:00 WAT

    // Five prior ABV→LOS legs: 120-minute block and a 09:50 WAT median slot.
    for (let day = 1; day <= 5; day += 1) {
      seedPair(db, {
        reg,
        flt,
        from: 'ABV',
        to: 'LOS',
        depTs: DAY_START - day * 24 * HOUR + 9 * HOUR + 50 * MIN,
        blockMin: 120,
      });
    }

    // Latest event: inbound departure from ABV to LOS at 10:00 WAT.
    seedEvent(db, {
      reg,
      flt,
      kind: 'DEP',
      airport: 'ABV',
      dest: 'LOS',
      ts: departureTs,
    });

    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: reg, flightNo: flt }),
    );

    expect(result).toEqual({
      evidence: {
        reg,
        status: 'event_inbound',
        adjusted: true,
        confidence: 0.75,
        inboundFlt: flt,
        inboundTs: departureTs,
      },
      timestamps: SAMPLES.map((ts) => ts + 5 * MIN),
      readyFloorMin: 12 * 60 + 45, // 120m block + 45m default turnaround
      delayShiftMin: 5,
    });
  });

  it('computes turnaround, floor, and lateness for a landed inbound', () => {
    const db = openDb(':memory:');
    const reg = '5N-LND';
    const flt = 'P47100';
    const arrivalTs = DAY_START + 10 * HOUR; // 10:00 WAT

    // Three historical LOS turnarounds of 30, 40, and 50 minutes.
    const turnGaps = [30, 40, 50];
    for (const [i, gap] of turnGaps.entries()) {
      const day = 20 - i;
      const arrTs = DAY_START - day * 24 * HOUR + 8 * HOUR;
      seedEvent(db, {
        reg,
        flt: 'HIST-TURN',
        kind: 'ARR',
        airport: 'LOS',
        dest: null,
        ts: arrTs,
      });
      seedEvent(db, {
        reg,
        flt: 'HIST-TURN',
        kind: 'DEP',
        airport: 'LOS',
        dest: 'ABV',
        ts: arrTs + gap * MIN,
      });
    }

    // Five prior P47100 arrivals at LOS with a 09:40 WAT median.
    for (let day = 6; day <= 10; day += 1) {
      seedEvent(db, {
        reg,
        flt,
        kind: 'ARR',
        airport: 'LOS',
        dest: null,
        ts: DAY_START - day * 24 * HOUR + 9 * HOUR + 40 * MIN,
      });
    }

    // Latest event: today's arrival at LOS with no later departure.
    seedEvent(db, {
      reg,
      flt,
      kind: 'ARR',
      airport: 'LOS',
      dest: null,
      ts: arrivalTs,
    });

    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: reg, flightNo: flt }),
    );

    expect(result).toEqual({
      evidence: {
        reg,
        status: 'event_landed',
        adjusted: true,
        confidence: 0.75,
        inboundFlt: flt,
        inboundTs: arrivalTs,
      },
      timestamps: SAMPLES.map((ts) => ts + 10 * MIN),
      readyFloorMin: 10 * 60 + 40, // 40-minute median turnaround
      delayShiftMin: 10,
    });
  });

  it('returns unknown unchanged when the ready time falls on another WAT date', () => {
    const db = openDb(':memory:');
    const reg = '5N-NEXT';
    const nowSec = DAY_START + 23 * HOUR + 50 * MIN; // 23:50 WAT
    const arrivalTs = DAY_START + 23 * HOUR + 30 * MIN; // 23:30 WAT

    seedEvent(db, {
      reg,
      flt: 'P47200',
      kind: 'ARR',
      airport: 'LOS',
      dest: null,
      ts: arrivalTs,
    });

    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: reg, nowSec }),
    );

    // The default 45-minute turnaround pushes readiness to the next WAT day.
    expect(result).toEqual({
      evidence: {
        reg,
        status: 'unknown',
        adjusted: false,
        confidence: 0,
        inboundFlt: null,
        inboundTs: null,
      },
      timestamps: SAMPLES,
      readyFloorMin: null,
      delayShiftMin: 0,
    });
  });

  it('ignores events at or after nowSec in lookups', () => {
    const db = openDb(':memory:');
    const reg = '5N-PIT';
    const flt = 'P47210';
    const departureTs = DAY_START + 10 * HOUR; // today's inbound dep, 10:00 WAT

    // Three past pairs establish the 120-minute block time.
    for (let day = 1; day <= 3; day += 1) {
      seedPair(db, {
        reg,
        flt,
        from: 'ABV',
        to: 'LOS',
        depTs: DAY_START - day * 24 * HOUR + 10 * HOUR,
        blockMin: 120,
      });
    }

    // Today's inbound departure ABV→LOS.
    seedEvent(db, {
      reg,
      flt,
      kind: 'DEP',
      airport: 'ABV',
      dest: 'LOS',
      ts: departureTs,
    });

    // Future arrival at the origin exactly at nowSec must not close the leg.
    seedEvent(db, {
      reg,
      flt,
      kind: 'ARR',
      airport: 'LOS',
      dest: null,
      ts: NOW,
    });

    // Future paired legs after nowSec must not alter the block median.
    for (let i = 0; i < 4; i += 1) {
      seedPair(db, {
        reg,
        flt,
        from: 'ABV',
        to: 'LOS',
        depTs: NOW + (i + 1) * HOUR,
        blockMin: 240,
      });
    }

    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: reg, flightNo: flt }),
    );

    expect(result).toEqual({
      evidence: {
        reg,
        status: 'event_inbound',
        adjusted: true,
        confidence: 0.75,
        inboundFlt: flt,
        inboundTs: departureTs,
      },
      timestamps: SAMPLES, // fewer than 5 prior departures: no shift
      readyFloorMin: 12 * 60 + 45, // 120m block + 45m default turnaround
      delayShiftMin: 0,
    });
  });

  it('returns unchanged timestamps when priorReg is null', () => {
    const db = openDb(':memory:');
    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: null }),
    );

    expect(result).toEqual({
      evidence: {
        reg: null,
        status: 'unknown',
        adjusted: false,
        confidence: 0,
        inboundFlt: null,
        inboundTs: null,
      },
      timestamps: SAMPLES,
      readyFloorMin: null,
      delayShiftMin: 0,
    });
  });

  it('returns unknown unchanged when both shift and floor are disabled', () => {
    const db = openDb(':memory:');
    const reg = '5N-OFF';
    seedEvent(db, {
      reg,
      flt: 'P47220',
      kind: 'ARR',
      airport: 'LOS',
      dest: null,
      ts: DAY_START + 10 * HOUR,
    });

    const result = estimateEventRotation(
      db,
      baseParams({ priorReg: reg }),
      { enableShift: false, enableFloor: false },
    );

    expect(result.evidence).toEqual({
      reg,
      status: 'unknown',
      adjusted: false,
      confidence: 0,
      inboundFlt: null,
      inboundTs: null,
    });
    expect(result.timestamps).toBe(SAMPLES);
    expect(result.readyFloorMin).toBeNull();
    expect(result.delayShiftMin).toBe(0);
  });
});
