# Streaming builds

`--streaming` (`streaming=True`) routes the sort and the write through disk and DuckDB
instead of holding the input plus a sorted copy in RAM.

```sh
.venv/bin/co-geoparquet build big.parquet out.parquet --streaming
```

## Both paths produce the same artifact

The flag changes **how** an artifact is built, not **what** it is. The two paths produce
**byte-identical** output, asserted by the test suite
(`test_stream_geoarrow_geoparquet.py`, `test_vertex_streaming_byte_identity.py`). So the
choice is purely about whether the build fits in memory.

## When to use it

The in-memory path holds the whole input plus a sorted copy in RAM, at a measured
~2,667 bytes/feature marginal cost — which extrapolates to ~43 GB for California's 16.1M
buildings. `--streaming`'s marginal cost *falls* with input size instead:
1,461 → 870 → 638 bytes/feature at 100k → 400k → 800k features.

**The crossover is around 150k–200k features.** Below that, streaming's fixed DuckDB
connection and extension overhead makes its peak RSS slightly *higher* than the in-memory
path, so it is not the right default for small files. Above it, streaming is the only path
that finishes.

Every artifact this repo publishes is built with it, from 682k to 125M rows, in 4.4 s to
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
The bytes-per-feature numbers above are older build-side measurements of the two
pipelines, listed with their provenance under "Older measurements" in
[Measurements](/MEASUREMENTS#older-measurements) — including the 403.63 s / 44.21 GB
in-memory versus 440.12 s / 36.38 GB streaming comparison on the 125M-row Overture build.
:::

## Tuning it

| CLI | Python | Default | Applies to |
|---|---|---|---|
| `--threads N` | `threads=` | `10` | DuckDB worker threads |
| `--memory-limit SIZE` | `memory_limit=` | `24GB` | DuckDB memory limit |
| `--batch-rows N` | `batch_rows=` | `200000` | points, `--streaming` |
| `--spill-dir DIR` | `spill_dir=` | system temp | points, `--streaming` |
| `--batch-size N` | `batch_size=` | `100000` | lines/polygons, `--streaming` |

`--memory-limit` is a DuckDB limit, not a process limit: DuckDB spills past it rather than
failing, so lowering it trades wall clock for RSS. `--spill-dir` matters when the system
temp directory is small or on a slow device — a 125M-row build moves a lot through it.

## Next

- [Creating artifacts](/guide/creating-artifacts) — the full option set.
- [Measurements](/MEASUREMENTS) — the harnesses that produced every figure above.
