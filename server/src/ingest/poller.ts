import { setTimeout as delay } from 'node:timers/promises';

import type { Aircraft } from '../feed/types.js';
import type { Db } from '../db/db.js';
import { FEED_URL, FeedError, fetchSnapshot } from '../feed/fr24.js';
import { applySnapshot } from './legs.js';

export const DEFAULT_POLL_MS = 30_000;
export const MAX_BACKOFF_MS = 600_000;

export interface PollerOptions {
  db: Db;
  feedUrl?: string;
  pollMs?: number;
  signal?: AbortSignal;
  fetchPrimary?: (url: string, signal?: AbortSignal) => Promise<Aircraft[]>;
  fetchBackup?: (signal?: AbortSignal) => Promise<Aircraft[]>;
  backupCooldownMs?: number;
}

export const DEFAULT_BACKUP_COOLDOWN_MS = 300_000;

/**
 * Poll the feed forever until `signal` aborts. Successful polls are at least
 * `pollMs` apart; consecutive failures back off exponentially up to 10 minutes.
 */
export async function runPoller(options: PollerOptions): Promise<void> {
  const {
    db,
    feedUrl = FEED_URL,
    pollMs = DEFAULT_POLL_MS,
    signal,
    fetchPrimary = fetchSnapshot,
    fetchBackup,
    backupCooldownMs = DEFAULT_BACKUP_COOLDOWN_MS,
  } = options;
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`invalid POLL_MS: ${String(pollMs)}`);
  }
  const airports = db.prepare<[], { n: number }>('SELECT count(*) AS n FROM airports').get();
  if (airports?.n === 0) {
    throw new Error('airports table is empty: import the airport reference data before starting the poller');
  }

  const logPoll = db.prepare<[number, number, number | null, string | null]>(
    'INSERT INTO poll_log (ts, ok, aircraft, error) VALUES (?, ?, ?, ?)',
  );
  const isAborted = (): boolean => signal?.aborted === true;

  let failures = 0;
  let lastBackupAttempt = -Infinity;

  while (!isAborted()) {
    const startedAt = Date.now();
    const abortFetch = new AbortController();
    const forwardAbort = (): void => abortFetch.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });
    let delayMs = pollMs;

    let primaryError: unknown;

    try {
      const aircraft = await fetchPrimary(feedUrl, abortFetch.signal);
      const nowSec = Math.floor(Date.now() / 1000);
      applySnapshot(db, aircraft, nowSec);
      logPoll.run(nowSec, 1, aircraft.length, null);
      failures = 0;
    } catch (error) {
      primaryError = error;
      if (isAborted()) {
        break;
      }
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
    }

    if (primaryError !== undefined) {
      const backupSignal = new AbortController();
      const forwardBackupAbort = (): void => backupSignal.abort();
      signal?.addEventListener('abort', forwardBackupAbort, { once: true });

      let backupError: unknown;
      try {
        if (fetchBackup === undefined || Date.now() - lastBackupAttempt < backupCooldownMs) {
          backupError = new Error('backup feed not available');
        } else {
          lastBackupAttempt = Date.now();
          const aircraft = await fetchBackup(backupSignal.signal);
          const nowSec = Math.floor(Date.now() / 1000);
          applySnapshot(db, aircraft, nowSec);
          logPoll.run(nowSec, 1, aircraft.length, null);
          console.warn(`poller: primary feed failed, applied ${aircraft.length} aircraft from backup feed`);
          failures = 0;
        }
      } catch (error) {
        backupError = error;
      } finally {
        signal?.removeEventListener('abort', forwardBackupAbort);
      }

      if (backupError !== undefined) {
        if (isAborted()) {
          break;
        }
        failures += 1;
        const kind = primaryError instanceof FeedError ? primaryError.kind : 'error';
        const message = primaryError instanceof Error ? primaryError.message : String(primaryError);
        const backupMessage = backupError instanceof Error ? backupError.message : String(backupError);
        logPoll.run(
          Math.floor(Date.now() / 1000),
          0,
          null,
          `${kind}: ${message} (backup: ${backupMessage})`,
        );
        // The first failure retries after one interval, then the backoff doubles.
        delayMs = Math.min(pollMs * 2 ** (failures - 1), MAX_BACKOFF_MS);
      }
    }

    try {
      await delay(Math.max(delayMs - (Date.now() - startedAt), 0), undefined, { signal });
    } catch {
      // Aborted while sleeping: the while condition ends the loop.
    }
  }
}
