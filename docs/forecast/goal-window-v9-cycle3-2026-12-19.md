# Goal-window score — 2026-12-18,2026-12-19 (WAT)

Window: (2026-12-18T14:50:00Z, +24h], scheduled departures only. Horizon: both.
Snapshot rows in window: 310; scored with observed actual: 117.

| Subset | n | MAE | Median abs err | Bias | Coverage | Mean width | safeBy-late |
|---|---:|---:|---:|---:|---:|---:|---:|
| all | 117 | 92.1 | 40.2 | 51.6 | 77.8% | 218.2 | 3.4% (4) |
| KAN either end | 6 | 140.2 | 93.5 | 128.7 | 83.3% | 360 | 0% (0) |

Primary verdict horizon: T-60 (criteria evaluated per horizon; T-120 secondary, preflight supplementary for the first 2h). The mixed overall row above blends horizons and is not the verdict.

## By horizon

| Horizon | n | MAE | Bias | Coverage | Mean width | safeBy-late |
|---|---:|---:|---:|---:|---:|---:|
| preflight | 7 | 37.9 | -16.8 | 85.7% | 208.1 | 0% (0) |
| 120 | 52 | 100.7 | 63 | 78.8% | 218.5 | 3.8% (2) |
| 60 | 58 | 90.9 | 49.6 | 75.9% | 219.2 | 3.4% (2) |

## By origin

| Origin | n | MAE | Bias | Coverage | safeBy-late |
|---|---:|---:|---:|---:|---:|
| ABB | 10 | 33.9 | 33.5 | 90% | 0% |
| ABV | 40 | 114.6 | 88.6 | 65% | 5% |
| CBQ | 3 | 19.5 | -19.5 | 100% | 0% |
| IBA | 2 | 38 | -38 | 100% | 0% |
| KAN | 4 | 91.9 | 74.6 | 100% | 0% |
| LOS | 58 | 92.2 | 34.4 | 81% | 3.4% |
