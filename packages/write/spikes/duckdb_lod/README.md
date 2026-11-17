# Spike: line LOD in DuckDB, and a gestalt stroke cut

Question: can line-network LOD assignment move out of `lod/` into DuckDB SQL, and does
dropping a stroke's short pieces at coarse levels - leaving `____  ____ _____`, which the
eye closes into one road - beat drawing whole strokes or nothing?

```sh
.venv/bin/python spikes/duckdb_lod/compare.py SRC.parquet OUT/
uv run --no-project --with matplotlib --with shapely --with duckdb==2.0.0 --with numpy \
    python spikes/duckdb_lod/render.py SRC.parquet OUT/ --levels 0 1 --crop .35 .35 .6 .6
```

**Outcome.** The SQL path became the writer: `co_geoparquet/lod.py` replaced the `lod/`
package for every selector and for points, byte-identical. Class-first strokes and the
adaptive ladder shipped too (`--class-order` with the stroke selector; `--feature-levels`
now defaults to as many levels as the data needs), so the US artifact this spike built by
hand is now just

```sh
co-geoparquet build us_roads.parquet us-roads.parquet \
    --class-order motorway,trunk,primary,secondary,tertiary,unclassified,residential,...
```

What stays a spike is the gestalt cut below. `compare.py` now checks its whole-stroke
path against the shipped writer, and the spike uses the writer's own macros - the lindel
extension it started with is gone, because closing a connection that loaded it took
0.4-1 s, and an order-31 Hilbert `list_reduce` macro is exact.

## What is in SQL

| step | how |
|---|---|
| quantize + Hilbert key | the writer's `cogp_qx`/`cogp_qy`/`cogp_hilbert` macros (`co_geoparquet.lod`) |
| stroke pairs | self-join of line ends on the node, deflection <= 45 degrees |
| greedy matching | rounds of mutual-best pairs (`arg_min` per end); equals greedy best-first |
| strokes | connected components with onager's `onager_cmm_components` (a SQL label-propagation loop is kept as a fallback) |
| byte-budget cut | `sum(bytes) OVER (ORDER BY slen DESC ... 1 PRECEDING)` against `2 MiB * 4^L` |
| gestalt cut | per-segment pixel threshold + a gap cap over runs of dropped pieces |

## Parity with the current writer (LA segments, 682,066 rows)

All exact: renderable flag, Hilbert key, the stroke partition, and every whole-stroke
level (0 of 682,066 differ). Exact stroke parity needed the matching to break ties the
way `lod.build_strokes` does - overlapping duplicate segments give identical deflections,
and an end-id tie-break moved 23 strokes. The pair key `(defl, deg, node, i, j)`
reproduces its stable-sort order.

Time: SQL 2.0 s (0.6 s for the whole-stroke levels) against Python's 2.2 s. The first
version took 17 s, nearly all of it a SQL label-propagation loop for the components
(144 rounds over long strokes); onager does the same in 0.2 s.

## Gestalt cut

    level(segment) = max(stroke level, coarsest level where the segment is >= min_px long)

then, level by level, any run of consecutive dropped pieces of a drawn stroke longer than
`max_gap_px` gets its longest piece promoted until no gap is. Pixel size per level
assumes level 0 is the whole dataset on a 1024 px screen, halving per level.

`min_px = 3`, `max_gap_px = 6`, cumulative per level:

| L | whole: rows | MB | gestalt: rows | MB | strokes | length drawn | max gap |
|---|---|---|---|---|---|---|---|
| 0 | 14,161 | 2.00 | 5,795 | 1.46 | 209 | 82.9% | 6.0 px |
| 1 | 63,886 | 8.00 | 35,470 | 6.45 | 1,970 | 86.9% | 6.0 px |
| 2 | 249,768 | 32.00 | 197,728 | 29.66 | 49,153 | 97.2% | 6.0 px |
| 3 | 682,066 | 64.12 | 514,303 | 56.92 | 310,106 | 98.8% | 6.0 px |

Same strokes at L0-L2 for 27% / 19% / 7% fewer bytes, with every gap held at 6 px. The
gap cap promoted 2,284 / 7,827 / 1,243 / 485 pieces. At L3 the cut also hides 85k
strokes that are shorter than 3 px in total - right for a pixel rule, but it is a
change in what L3 means.

See `levels.png` / `crop.png` in the output directory: the dashes read as roads at the
level's own scale. The crop is 4x past L0's scale, so its gaps look 4x longer than a
reader would show (it would have loaded L1-L2 there).

## Contiguous US (Overture 2026-10-21, subtype = road, 63,043,423 segments, 7.8 GB)

Parity with the current writer is exact here too: 0 of 63M levels differ.

| path | LOD time | peak memory |
|---|---|---|
| current Python (`sidecar` + `StrokeSelector`) | 547 s | 40.5 GB |
| SQL, first version | 350 s | 32.6 GB |
| SQL, after the three fixes below | **149 s** | 31.9 GB |

1. `read_parquet(..., file_row_number = true)` instead of `row_number() OVER ()`: the
   window serialized the scan, so every spatial function ran on one thread
   (features 104 s -> 17 s).
2. Matching rounds shrink `avail` instead of re-filtering all 56M pairs (54 s -> 14 s).
3. Component ids folded with GROUP BY + join, not a window (54 s of overhead gone).

What is left is onager itself, 63 s for 25.8M stroke edges, single-threaded
(`onager_par_components` is no faster). DuckPGQ installs on DuckDB 2.0 but its
`CREATE PROPERTY GRAPH` does not parse, and its algorithms need a property graph.

### The ladder does not fit a continent

Class-blind, L0 is 36 strokes - long winding rural roads, not interstates - because
the longest geometric chains win and a few vertex-heavy ones fill 2 MiB. With
`--class-order motorway,trunk,primary,... --same-class-strokes` L0 is 62 motorway
strokes and L1 the interstate network: class has to lead the ranking on real road data.

Still, 2 MiB at L0 and four budgeted levels are sized for a state, not a country: L3
holds 128 MB and the remainder 8.4 GB. The ladder needs to keep adding rungs until the
dataset is covered, as `Ladder.point_targets` already does for points.

Gestalt at US scale: a level-0 pixel is ~5.6 km, so `min_px = 3` drops almost every
segment and only the gap cap keeps strokes alive (45% of length drawn at L0, which reads
as dots, not dashes). Pixel thresholds need to follow how long segments are, or gestalt
should start at a level where segments are a few pixels long.

## Not done

- **Refill.** Gestalt L0 spends 1.46 of its 2 MiB. Spending the saving on more strokes
  means cutting the stroke ranking against gestalt costs, not whole-stroke costs.
- **Gap placement.** The cap promotes the longest piece of a run, which can sit at the
  run's end. Promoting the piece nearest the middle needs each piece's position along
  its stroke (list ranking - again a graph-extension job).
- **Stroke ends.** A dropped run at a stroke's end is not a gap, just a shorter road, but
  is capped like one.
- **Pixel thresholds at continent scale.** With class-first strokes and the adaptive
  ladder shipped, gestalt still needs `min_px` to follow segment length before it is
  worth trying on the US again.
