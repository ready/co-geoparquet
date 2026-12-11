# Polygon L0 comparison

[Automatic selector experiment on additional layers](detection.md)

[Mississippi hazard hexagons](ms-l0.png) · [Los Angeles building footprints](la-l0.png)

The top row shows the complete first level. The bottom row magnifies that same level around Jackson or downtown Los Angeles. Gray gives source coverage in the overview and the actual source polygons in the detail window. The renderer benchmark uses a constant fill for every variant to isolate geometry costs.

## Automatic polygon selection

The writer now makes the decision during a normal polygon build. It calculates
each feature's measurements once and compares candidates within the same L0
budget. If the area candidate already covers the layer well, it skips the grid
candidate. It keeps the winning rows and builds the remaining levels once.
The [writer guide](../../docs/guide/creating-artifacts.md#lines-and-polygons)
lists the coverage and footprint thresholds.

| Dataset | Automatic choice | Auto build | Explicit build | L0 bbox / full bbox |
|---|---|---:|---:|---:|
| Mississippi hazard hexagons | area-grid | 0.714 s | 0.764 s | 99.97% |
| British National Grid, 1 km | area-grid | 1.511 s | 1.477 s | 99.54% |
| Johnston buildings | area | 0.246 s | 0.233 s | 99.77% |
| Los Angeles buildings | area | 7.020 s | 6.897 s | 95.69% |

Times are medians of three local end-to-end builds per setting with five
threads, a 4 GB DuckDB memory limit and the default 2 MiB L0 budget.
Each automatic build matched the explicit choice byte for byte across the
full Parquet file. All manifest row-group directories also matched.
The bbox ratio measures the rectangular extent of selected features. The
writer also compares the fraction of occupied source cells represented in L0,
so polygons at the corners alone cannot establish good interior coverage.

## Build the variants

Run with the local writer installed. The three selectors build complete, additive LOD files from original features.

```sh
co-geoparquet build --help
```

```python
from co_geoparquet import build

for selector in ("area", "area-grid", "area-density"):
    build(source, f"{dataset}-{selector}.parquet", selector=selector,
          threads=5, memory_limit="4GB")
```

Both experimental selectors assign features to cells by their bounding-box centers. On each level, the grid is sized for roughly four average-cost features per cell across the dataset's bounding square. Larger area bands have priority within a cell. A coordinate hash breaks ties within each 5% area band. Each occupied cell gets a first turn. Additional turns are uniform for `area-grid` and weighted by remaining cell population to the power 0.6 for `area-density`. Each selected feature spends its actual geometry budget. The existing oversize rule still applies.

The aggregate experiment creates a separate, single-level overview. It assigns each feature once by its bounding-box center to an approximately square cell on a grid with 64 divisions along the longer dimension. For Mississippi it averages the storm score. For Los Angeles it counts buildings. Switching between this overview and full detail would require explicit viewer support.

```sh
python examples/polygon-lod/aggregate.py hazards-wkb.parquet ms-overview.parquet --value storm_100yr
python examples/polygon-lod/aggregate.py buildings-wkb.parquet la-overview.parquet
```

## Local results

| Dataset | Approach | Build time | L0 rows | L0 geometry bytes¹ | L0 complete² | Default view complete³ |
|---|---|---:|---:|---:|---:|---:|
| Mississippi | Area | 0.72 s | 18,725 | 845,434 | 80 ms | 295 ms |
| Mississippi | Area within grid | 0.74 s | 18,725 | 1,560,895 | 78 ms | 304 ms |
| Mississippi | Density-weighted | 0.79 s | 18,725 | 1,562,531 | 81 ms | 310 ms |
| Mississippi | Aggregate | 0.27 s⁴ | 2,560 | 21,209 | 48 ms | 264 ms |
| LA | Area | 7.41 s | 3,254 | 1,620,072 | 89 ms | 548 ms |
| LA | Area within grid | 8.93 s | 2,767 | 1,641,342 | 90 ms | 553 ms |
| LA | Density-weighted | 8.64 s | 2,638 | 1,647,995 | 89 ms | 550 ms |
| LA | Aggregate | 0.50 s⁴ | 2,805 | 23,760 | 49 ms | 266 ms |

1. Sum of the manifest's compressed geometry spans for L0. The source-preserving runs used the writer's default 2 MiB starting raw-geometry budget and 4× growth. Build times are single local runs.
2. Local Chrome, GAME polygon layer, constant fill, outlines off, 1100 × 820, fresh reader per trial. Elapsed from attaching the layer after metadata preparation to the frame with every planned fill layer. The reader's row budget was 1 to isolate L0, with zero debounce. Median of eight trials after one warm-up per variant. Local file serving excludes production network latency.
3. Same camera, renderer and style, with the normal 60,000-row budget and 200 ms debounce. Median of four trials after one warm-up. The Mississippi source files drew L0. The LA source files drew L0 and L1.
4. Aggregate build time covers the overview only. A full-detail artifact is a separate cost.

All three feature selectors preserved the complete source row multiset, including attributes, IDs where present, and geometry after conversion back to WKB. The source had 234,566 Mississippi hexagons and 2,957,071 LA buildings. The aggregate cell counts summed to the full input population for both.

On a common 64 × 64 audit grid spanning each dataset's center bounds, Mississippi covered 360, 4,075 and 4,076 of 4,096 occupied cells for area, area-grid and area-density respectively. LA covered 988, 1,860 and 1,841 of 2,866 occupied cells. Across those same selectors, LA retained 1,000, 464 and 418 of its 1,000 largest source buildings at L0. The aggregate layer offers building counts only.
