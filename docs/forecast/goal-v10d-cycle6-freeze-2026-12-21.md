# Cycle-6 prospective freeze — v10d

Two prior prospective windows were invalidated before any score:

- **Cycle-4:** host suspended from 01:03 to 11:40 WAT on 2026-12-21; poller logged no observations and no snapshots were captured before 11:41.
- **Cycle-5:** host powered off at 12:07 WAT and rebooted at 21:03 WAT (new boot ID); only 51 snapshot rows existed before the power-off.

A user-level systemd inhibitor cannot survive a full power-off or shutdown. Cycle-6 therefore requires the host to stay powered and connected through the window.

## Freeze

- **Freeze time T:** `2026-12-21T20:07:10Z` (2026-12-21 21:07:10 WAT)
- **Window:** `(T, T+24h]`, ending `2026-12-22T20:07:10Z` (2026-12-22 21:07:10 WAT)
- **Model:** `live-v10-2026-12-21`
- **Boards:** `board-2026-12-21-locked-v10d.md` (453 legs) and `board-2026-12-22-locked-v10d.md` (451 legs)
- **Preflight live locks (21:07:02–21:07:05 WAT):**
  - Dec 21: 190 candidates
  - Dec 22: 181 candidates
- **Capture services:** `fly-lucid-snapshot-21.service` and `fly-lucid-snapshot-22.service` active, writing fresh `live-snapshots-2026-12-21.csv` and `live-snapshots-2026-12-22.csv`.
- **Awake guard:** persistent `fly-lucid-awake.service` active (`systemd-inhibit --what=handle-lid-switch:sleep:idle --mode=block`).
- **Score timers:** `fly-lucid-score-22.timer` at 2026-12-23 07:00 WAT and `fly-lucid-goal-window-v10d.timer` at 07:10 WAT.

## Verification command at close

```bash
node server/scripts/score-goal-window.mjs \
  --day 2026-12-21,2026-12-22 \
  --start 2026-12-21T20:07:10Z \
  --horizon both --include-lock --lock-label v10d-preflight
```

If the host powers off or loses connectivity long enough to create capture/actual gaps, mark the cycle compromised rather than treating the score as clean prospective evidence.
