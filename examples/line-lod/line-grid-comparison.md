# Local line density and level selection

A 32 × 32 grid matched the level selected by an exact viewport vertex count in all 112 held-out views of Mississippi fiber and Los Angeles roads. The current planner matched 83. The two full-extent control views selected L2 with every method. The experiment used the existing ordered whole strokes, the same level boundaries, the same cumulative vertex ceiling and the same 60,000-row reader budget.

[Side-by-side maps for three cameras](line-grid-comparison.png)

## Accuracy

The accuracy reference counts every original vertex inside the projected viewport through each level. The reference level is the finest permitted by that count and the existing row cap, always admitting L0. The percentage error below is the sum of absolute count errors divided by the sum of exact counts across all held-out cameras and levels. This weights busy views more heavily. Each view counts once in the level-match columns.

| Estimate | Mississippi count error | Exact level, MS | LA count error | Exact level, LA |
|---|---:|---:|---:|---:|
| Current viewport-area estimate | 39.79% | 36/56 | 42.02% | 47/56 |
| 16 × 16 cells | 3.55% | 55/56 | 0.90% | 56/56 |
| 32 × 32 cells | 1.61% | 56/56 | 0.31% | 56/56 |
| 64 × 64 cells | 0.47% | 56/56 | 0.14% | 56/56 |

Of the 29 level changes with the 32 × 32 grid, four Mississippi views became coarser and 25 views became finer across the two layers. The full-extent targets were 230,950 vertices for Mississippi and 660,947 for LA.

| Camera | Current level | Grid level | Current vertices inside view | Grid vertices inside view |
|---|---:|---:|---:|---:|
| Hattiesburg, z8 | L6 | L4 | 279,747 | 200,872 |
| Gulfport, z8 | L6 | L9 | 133,339 | 224,116 |
| Angeles forest, z10 | L4 | L6 | 300,859 | 489,713 |

## Method and cost

The prototype counted vertices into equal Web Mercator cells over the dataset bounds while writing each level’s already-decoded row groups. A reader can sum counts for the cells within the viewport and weight boundary cells by their overlap. The experiment used the production reader for the baseline and row cap, then substituted this estimate for its area-based vertex calculation. Both 32 × 32 builds produced byte-identical Parquet files to their respective baseline builds. The extra data was stored in the compressed manifest.

| Dataset | Input rows | Baseline build | 32 × 32 build | Baseline manifest | 32 × 32 manifest |
|---|---:|---:|---:|---:|---:|
| Mississippi fiber | 164,610 | 0.785 s | 0.788 s | 14,820 B | 25,670 B |
| LA roads | 682,066 | 3.061 s | 3.361 s | 41,391 B | 54,911 B |

Times are local end-to-end medians of four runs per mode with five writer threads and a 4 GB DuckDB memory limit. Small timing differences are within run-to-run variation.

Each dataset contributed 24 cameras centered on six named places at four zooms and 32 cameras centered on a regular 4 × 4 grid at two zooms. The held-out cameras were independent of the writer’s coverage-sampling cameras. The test uses 1100 × 820 north-up views. It measures original vertices inside each viewport. A segment can cross a viewport with both vertices outside it. GPU thinning, fetched bytes, frame time and perceived map quality are separate measurements.

## Manby comparison

The figure renders current COGP, the grid prototype, Manby v0.2.16 with `--drop-densest-as-needed`, and the full input at the same three cameras. All panels use 2 px lines. The COGP panels draw original geometry through the chosen level. The Manby panels draw the clipped and simplified geometry decoded from its actual MVT tiles. Painted pixel counts measure visible line density at this style.

| Camera | Current COGP pixels | Grid COGP pixels | Manby pixels | Full input pixels |
|---|---:|---:|---:|---:|
| Hattiesburg, z8 | 101,563 | 86,603 | 101,942 | 109,387 |
| Gulfport, z8 | 49,938 | 54,289 | 50,920 | 54,289 |
| Angeles forest, z10 | 150,082 | 193,692 | 95,535 | 226,027 |

Manby used its default tile budgets, generated feature IDs and the original source attributes. Each tileset started at the comparison zoom and ended one level higher. Its byte budget and COGP’s vertex and row budgets measure different costs.

## Automatic selection in the writer

The writer now evaluates the candidates on its own calibration windows. Rectangles are aligned to the 64 × 64 grid, so summing its cells gives an exact in-window vertex count at every level. The writer selects the smallest grid whose vertex-budget decisions agree everywhere in this sample. The row budget is applied independently in the reader.

| Dataset | Calibration windows | Windows differing at 16 × 16 | Windows differing at 32 × 32 | Selected grid | Exact level on held-out cameras | Median baseline → automatic build |
|---|---:|---:|---:|---|---:|---:|
| Mississippi fiber | 76 | 6 | 7 | 64 × 64 | 56/56 | 0.854 → 0.870 s |
| LA roads | 80 | 1 | 0 | 32 × 32 | 56/56 | 3.092 → 3.203 s |

These are four interleaved runs per mode on the same data with five threads. Vertex errors can fall while a few estimates move across a level boundary, so the number of different level choices can increase between consecutive grid sizes. Both full-extent cameras chose L2. Output Parquet files were byte-identical to baseline, and the compressed manifests grew by 24,843 bytes for Mississippi and 13,534 bytes for LA.
