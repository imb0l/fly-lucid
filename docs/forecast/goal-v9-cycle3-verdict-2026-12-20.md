# Cycle-3 prospective verdict — v9 (2026-12-18 → 2026-12-19)

- Model: `live-v9-2026-12-18`
- Freeze `T`: 2026-12-18 15:50 WAT (`2026-12-18T14:50:00Z`)
- Window: `(T, T+24h]` through 2026-12-19 15:50 WAT
- Scorer: `server/scripts/score-goal-window.mjs`
- Artifact: `docs/forecast/goal-window-v9-cycle3-2026-12-19.md`
- Exact command:

```bash
node server/scripts/score-goal-window.mjs \
  --day 2026-12-18,2026-12-19 \
  --start 2026-12-18T14:50:00Z \
  --horizon both --include-lock --lock-label v9-preflight \
  --out docs/forecast/goal-window-v9-cycle3-2026-12-19.md
```

The scheduled timer fired at 2026-12-20 13:35 WAT after the host woke (persistent timer), and wrote the report successfully.

## Verdict against success criteria

Primary horizon is T-60. T-120 and preflight rows are secondary.

| Criterion | Target | T-60 result | Pass? |
|---|---:|---:|---|
| `safeBy`-late rate | ≤5% | 3.4% (2/58) | Yes |
| `p10`–`p90` coverage | ≥90% | 75.9% | **No** |
| `p50` MAE | <30 min | 90.9 min | **No** |

Secondary horizon results:

| Horizon | n | MAE | Median abs err | Bias | Coverage | Mean width | safeBy-late |
|---|---:|---:|---:|---:|---:|---:|---:|
| Preflight | 7 | 37.9 | 20.3 | -16.8 | 85.7% | 208.1 | 0% |
| T-60 | 58 | 90.9 | 23.7 | +49.6 | 75.9% | 219.2 | 3.4% |
| T-120 | 52 | 100.7 | 29.7 | +63.0 | 78.8% | 218.5 | 3.8% |
| Mixed all | 117 | 92.1 | 40.2 | +51.6 | 77.8% | 218.2 | 3.4% (4) |

KAN either end: n=6, MAE 140.2, coverage 83.3%, safeBy-late 0%.

## Capture caveats

- 310 snapshot rows fell in the exact window; 117 scored with observed poller actuals.
- Poller gaps existed on both days (notably Dec 18 18:52–22:36 WAT and Dec 19 10:19–11:58, 13:50–14:38 WAT), so missing actuals reduce the scored set and bias it away from the outage periods.
- Dec 18/19 were severe delay days: nightly Dec 19 T-60 scored board had MAE 97.4 with schedule MAE 157.8 and bias +62.
- The v9 preceding-24h sanity replay was 69 scored, MAE 44.2, coverage 88.4%, safeBy-late 5.8%; it already missed two gates.

## Conclusion

Cycle-3 prospective validation **does not satisfy the goal**. `safeBy` conservatism passes, but p50 accuracy and interval coverage fail on the frozen window. No further tuning was done inside the window.
