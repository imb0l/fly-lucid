# Cycle-3 diagnosis and cycle-4 fix — 2026-12-21

## Why cycle 3 (v9) failed prospectively

Cycle-3 exact window scored 117 legs (T-60: 58; T-120: 52; preflight: 7):
T-60 MAE 90.9m, coverage 75.9%, safeBy-late 3.4%. The preceding
`lever-evaluation-2026-12-18.md` had reported much lower historical MAE.

Root causes found:

1. **Evaluation tool mode flags were inert after defaults turned on.**
   `evaluate-levers.mjs` used `base: {}` and only set `enable...: true` for
   other modes. After v9 defaults became true, every mode evaluated the same
   configuration. Fixed to pass explicit true/false for every lever.

2. **Evaluation issued forecasts at `actual departure - horizon`, not
   `scheduled departure - horizon`.**
   On delayed flights the old replay looked at data up to one hour before the
   actual departure (e.g. several hours after the scheduled snapshot time),
   leaking same-day cascades into the feature window. Fixed `evaluate-levers.mjs`
   to default `--issue sched`, exclude targets without a linked schedule or
   whose scheduled issue is after actual departure, and reserve `--issue actual`
   as an explicitly leaky diagnostic.

3. **Dec 18–19 schedules were never in `scheduled_flights` during the live
   window.** At capture, `scheduled_flights` ended Dec 15; `events.sched_ts` was
   null for Dec 17–19. The v9 schedule anchor therefore had no scheduled row for
   live cycle 3. `import-schedule.mjs` added the missing rows, and
   `backfill-sched-ts.mjs` linked 103/119 Dec 18 events and 92/113 Dec 19
   events.

4. **The live poller did not populate `events.sched_ts` for new departures.**
   Added a transaction-local, point-in-time link from recent DEP events to
   `scheduled_flights` (using `fetched_at <= event.ts`), so the schedule anchor
   can use same-day delay history in live v10. Added a regression test covering
   both the matched and late-fetched schedule cases.

5. **Capture gaps reduced the scored denominator and biased the window.**
   Poller outages: Dec 18 18:52–22:36 WAT; Dec 19 10:19–11:58 and 13:50–14:38
   WAT. Of 340 candidate snapshot rows, only 117 were scored in the exact
   window. Live rotation was rarely active (15/283 Dec 19 candidates had
   `tail_adjusted=true`, 12 `rotation_inbound`; 63 rows had `feed_stale=true`).

## Corrected clean scheduled-issue ablations

`evaluate-levers.mjs --horizon 60 --at sched --issue sched`, explicit modes:

| Period | n scored | Base MAE | Rotation | Schedule | Adaptive | All |
|---|---:|---:|---:|---:|---:|---:|
| Nov 13–Dec 20 (all clean) | 1,161 | 50.6 | 49.4 | 48.6 | 49.8 | **47.0** |
| Dec 18–19 only | 163 | 76.4 | 75.7 | 73.6 | 75.0 | **72.3** |

These supersede the leaky historical figures. Schedule anchor is now the
strongest single lever on the clean sample; the prior reported rotation gain
was mostly the actual-issue leak.

## Cycle-4 freeze

- Model: `live-v10-2026-12-21` (schedule-aware live poller, explicit evaluation
  flags, clean scheduled issue).
- `T`: 2026-12-20 22:59:01Z = 2026-12-20 23:59:01 WAT.
- Window: `(T, T+24h]` through 2026-12-21 23:59:01 WAT.
- Board: `docs/forecast/board-2026-12-21-locked-v10.md` (453 legs).
- Preflight lock: `docs/forecast/live-lock-2026-12-21-v10-preflight.csv`
  (189 candidate forecasts; all 453 rows stamped `live-v10-2026-12-21`).
- Schedule fetched and imported before freeze: 470 Dec 21 rows in
  `scheduled_flights`; poller restarted with schedule linking deployed.
- Snapshotter: `fly-lucid-snapshot-21.service` (T-120/T-60).
- Exact score timer: `fly-lucid-goal-window-v10.timer`, 2026-12-22 07:10 WAT.

Exact scoring command:

```bash
node server/scripts/score-goal-window.mjs \
  --day 2026-12-21 \
  --start 2026-12-20T22:59:01Z \
  --horizon both --include-lock --lock-label v10-preflight \
  --out docs/forecast/goal-window-v10-cycle4-2026-12-21.md
```
