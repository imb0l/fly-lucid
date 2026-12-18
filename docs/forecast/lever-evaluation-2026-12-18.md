# Lever evaluation — 2026-12-18

Walk-forward replay across observed departures from 2026-11-13 through 2026-12-17 using `server/scripts/evaluate-levers.mjs` and the seeded `scheduled_flights` history. All feature queries enforce strict point-in-time cutoffs. `base` disables all new levers; `rotation` enables event-chain rotation model; `schedule` enables scheduled-time anchor; `adaptive` enables adaptive origin-delay nowcast; `all` enables all three.

Commands:

```sh
node server/scripts/evaluate-levers.mjs --from 2026-11-13T00:00:00Z --to 2026-12-18T00:00:00Z --horizon 60 --at prior --modes base,rotation,schedule,adaptive,all
node server/scripts/evaluate-levers.mjs --from 2026-11-13T00:00:00Z --to 2026-12-18T00:00:00Z --horizon 60 --at sched --modes base,rotation,schedule,all
node server/scripts/evaluate-levers.mjs --from 2026-11-13T00:00:00Z --to 2026-12-18T00:00:00Z --horizon 60 --at actual --modes base,rotation,all
```

## Prior-minute anchor (3,560 targets; 2,166 scored)

| Mode | MAE | Median abs | Bias | Coverage | Mean width | safeBy-late | Over 60m | Over 120m |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| base (v8) | 52.4 | 25.0 | +16.1 | 88.6% | 223.2 | 2.0% | 25.7% | 12.3% |
| rotation | 42.5 | 18.0 | +5.6 | 90.8% | 222.7 | 2.0% | 19.3% | 9.4% |
| schedule | 51.8 | 26.0 | +15.5 | 89.0% | 223.1 | 2.0% | 25.8% | 11.6% |
| adaptive | 52.2 | 26.0 | +15.8 | 89.0% | 223.2 | 2.1% | 25.2% | 12.0% |
| all enabled | **42.1** | **18.0** | **+5.8** | **91.2%** | 222.7 | 2.1% | 19.6% | 9.0% |

KAN either end for all enabled: 259 scored, MAE 59.8 (base 77.0), coverage 92.3%, safeBy-late 2.7%.

## Scheduled-minute anchor (3,560 targets; 2,112 scored)

| Mode | MAE | Median abs | Coverage | Mean width | safeBy-late | Over 60m | Over 120m |
|---|---:|---:|---:|---:|---:|---:|---:|
| base (v8) | 43.2 | 22.0 | 92.1% | 223.7 | 0.7% | 20.8% | 7.9% |
| rotation | 34.9 | 17.0 | 94.0% | 223.2 | 0.7% | 15.4% | 5.6% |
| schedule | 42.9 | 23.0 | 92.3% | 223.6 | 0.7% | 20.8% | 7.4% |
| all enabled | **34.7** | **17.0** | **94.2%** | 223.2 | 0.8% | 15.7% | 5.3% |

## Actual-minute anchor (3,560 targets; 2,112 scored)

| Mode | MAE | Median abs | Coverage | Mean width | safeBy-late |
|---|---:|---:|---:|---:|---:|
| base (v8) | 41.3 | 22.0 | 93.1% | 223.5 | 0.8% |
| rotation | 34.0 | 16.0 | 94.4% | 223.1 | 0.8% |
| all enabled | **34.1** | 17.0 | **94.5%** | 223.0 | 0.9% |

## Decisions

- Enabled all three levers as defaults in model `live-v9-2026-12-18`; rotation delivers the dominant improvement and schedule/adaptive add small aggregate gains, while safeBy-late remains near 1-2%.
- Rotation shifts p50 but preserves the baseline interval width, keeping coverage at/above 90% instead of native interval recomputation dropping it to 78.8%.
- Candidate ranking uses pre-feature score/baseP50 so top-10 eligibility is invariant across modes.
- These are historical replay measurements, not a new prospective goal-window verdict. A fresh prospective window is still required for the under-30 prospective criterion.
