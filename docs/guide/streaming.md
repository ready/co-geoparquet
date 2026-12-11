# How builds use memory

A build does not hold the input plus a sorted copy in RAM. It streams the input in batches,
and DuckDB does the LOD assignment (in SQL, over coordinates only) and the sort, under one
memory limit and spilling to disk past it. Every build runs this way; there is nothing to
enable.

```sh
.venv/bin/co-geoparquet build big.parquet out.parquet
```

## Tuning it

| CLI | Python | Default | Applies to |
|---|---|---|---|
| `--threads N` | `threads=` | `10` | DuckDB worker threads |
| `--memory-limit SIZE` | `memory_limit=` | `24GB` | DuckDB memory limit |
| `--spill-dir DIR` | `spill_dir=` | DuckDB's temp directory | where DuckDB spills |
| `--batch-rows N` | `batch_rows=` | `200000` | points: rows per read batch |
| `--batch-size N` | `batch_size=` | `100000` | lines/polygons: rows per read batch |

`--memory-limit` limits DuckDB, not the process. DuckDB spills past it rather than failing,
so lowering it trades build time for RSS. Set `--spill-dir` when the system temp directory
is small or slow: a large build writes a lot of data through it.

## Next

- [Creating artifacts](/guide/creating-artifacts): the full option set.
