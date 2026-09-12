# How builds use memory

A build routes the sort and the write through disk and DuckDB rather than holding the
input plus a sorted copy in RAM. That is not a mode to opt into — it is how every build
runs.

```sh
.venv/bin/co-geoparquet build big.parquet out.parquet
```

## Marginal cost falls as input grows

LOD assignment runs in numpy over coordinates only (`build/density_builder.py`) — O(N), on a small
constant, not tied to the LOD ladder (`lod/ladder.py`), which governs which features
appear at which level, not how memory scales with input size.

Marginal memory cost per feature *falls* as input size grows: 1,461 → 870 → 638
bytes/feature at 100k → 400k → 800k features — measured on the streaming
`VertexPipeline` path (see [Measurements](/MEASUREMENTS#older-measurements)).

Every artifact this repo publishes is built this way, from 682k to 125M rows, in 4.4 s to
664.9 s ([Measurements §1](/MEASUREMENTS)):

| artifact | kind | rows | Parquet | manifest | build |
|---|---|---|---|---|---|
| `la-segments` | LineString | 682,066 | 68.40 MB | 5.6 KB | 4.4 s |
| `la-buildings` | MultiPolygon | 2,957,071 | 475.43 MB | 33.8 KB | 17.0 s |
| `ca-segments` | LineString | 5,219,738 | 785.86 MB | 59.6 KB | 29.7 s |
| `ca-fabric` | points | 10,064,611 | 85.25 MB | 10.9 KB | 24.7 s |
| `ca-buildings` | MultiPolygon | 16,145,036 | 2,137.94 MB | 139.7 KB | 87.6 s |
| `overture-us` | points | 125,449,230 | 2,926.53 MB | 128.4 KB | 664.9 s |

::: info Where those RSS figures come from
The bytes-per-feature numbers above are older measurements, listed with their provenance
under "Older measurements" in [Measurements](/MEASUREMENTS#older-measurements) —
including a 403.63 s / 44.21 GB vs 440.12 s / 36.38 GB comparison on the 125M-row Overture
build, from before the in-memory build path was removed.
:::

## Tuning it

| CLI | Python | Default | Applies to |
|---|---|---|---|
| `--threads N` | `threads=` | `10` | DuckDB worker threads |
| `--memory-limit SIZE` | `memory_limit=` | `24GB` | DuckDB memory limit |
| `--batch-rows N` | `batch_rows=` | `200000` | points |
| `--spill-dir DIR` | `spill_dir=` | system temp | points |
| `--batch-size N` | `batch_size=` | `100000` | lines/polygons |

`--memory-limit` is a DuckDB limit, not a process limit: DuckDB spills past it rather than
failing, so lowering it trades wall clock for RSS. `--spill-dir` matters when the system
temp directory is small or on a slow device — a 125M-row build moves a lot through it.

## Next

- [Creating artifacts](/guide/creating-artifacts) — the full option set.
- [Measurements](/MEASUREMENTS) — the harnesses that produced every figure above.
