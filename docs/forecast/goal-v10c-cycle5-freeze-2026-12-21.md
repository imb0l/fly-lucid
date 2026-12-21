# Cycle-5 prospective freeze — v10c

Cycle-4 was aborted before scoring: the host suspended from 01:03 to 11:40 WAT on 2026-12-21, so the poller recorded no observations and no snapshots were captured before 11:41. Only 88 successful polls and 12 DEP events existed by midday; scoring that window would repeat the cycle-3 capture-gap failure.

## Freeze

- **Freeze time T:** `2026-12-21T11:01:30Z` (2026-12-21 12:01:30 WAT)
- **Window:** `(T, T+24h]`, ending `2026-12-22T11:01:30Z` (12:01:30 WAT)
- **Model:** `live-v10-2026-12-21`
- **Schedule boards:**
  - `board-2026-12-21-locked-v10c.md` — 453 legs
  - `board-2026-12-22-locked-v10c.md` — 451 legs
- **Preflight live locks (at 12:01:20–12:01:28 WAT):**
  - Dec 21: 188 candidates
  - Dec 22: 179 candidates
- **Awake guard:** transient `fly-lucid-window-inhibit.service` runs `systemd-inhibit --what=handle-lid-switch:sleep:idle --mode=block` for 25 hours, through the end of the window.
- **Snapshot services:** `fly-lucid-snapshot-21.service` and `fly-lucid-snapshot-22.service` active; old cycle-4 Dec 21 snapshot rows moved to `live-snapshots-2026-12-21-cycle4-partial.csv`.
- **Score timers:** `fly-lucid-score-22.timer` at 2026-12-23 07:00 WAT and `fly-lucid-goal-window-v10c.timer` at 07:10 WAT.

## Verification command at close

```bash
node server/scripts/score-goal-window.mjs \
  --day 2026-12-21,2026-12-22 \
  --start 2026-12-21T11:01:30Z \
  --horizon both --include-lock --lock-label v10c-preflight
```

Primary verdict horizon remains T−60 (MAE <30m, coverage >=90%, safeBy-late <=5%). Poller is verifying live; if another suspend or outage leaves a gap longer than the capture window, the cycle must be reported as compromised rather than counted as a clean prospective test.
