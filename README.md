# cogp — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

| Package | Language | Role |
|---|---|---|
| `packages/write` | Python | Builds artifacts from GeoParquet: LOD assignment, Parquet + GPQM3 manifest |
| `packages/render` | TypeScript | Reads artifacts: GPQM3 manifest decode, viewport query planning, deck.gl layer integration |

Both packages are usable today. `packages/render` is a real TypeScript package (strict
mode, 40 tests) — a manifest decoder, a viewport-to-byte-range query planner, and a
GeoArrow/deck.gl layer integration, ported from the frozen `viewer/gpq.js` reference. Its
deck.gl layer API is under active development and is documented in the package itself
(`packages/render/src/layers.ts`) rather than here.

The manifest format is the contract between them. It is specified in
`docs/FORMAT.md` and enforced by the fixtures in `conformance/`, which both suites assert
against.

## What a first paint costs

Statewide LOD level 0 — everything a reader fetches before it can draw the whole extent —
on three artifacts published to S3, read through `@cogp/render` with no Parquet footer
read at all (manifest layout 0.2). Requests and bytes are exact; times are the median of
four cold runs over the public internet.

| artifact | rows in file | open (`ready`) | first row group drawn | whole L0 |
|---|---|---|---|---|
| `ca-fabric` — points | 10,064,611 | 179 ms · 0 req · 0 B | 378 ms · 1 req · 97.1 KB | 756 ms · 13 req · 1.16 MB |
| `ca-buildings` — polygons | 16,145,036 | 88 ms · 0 req · 0 B | 181 ms · 1 req · 218.3 KB | 321 ms · 8 req · 1.70 MB |
| `ca-segments` — lines | 5,219,738 | 104 ms · 0 req · 0 B | 173 ms · 1 req · 237.0 KB | 277 ms · 8 req · 1.87 MB |

Opening costs nothing but a one-byte range probe for the object's length and `ETag`: the
manifest carries every byte offset the decoder needs, so the 10.40 MB Parquet footer of
the 2.14 GB buildings artifact is never fetched. First pixels land on the first row group,
not the last — each row group is drawn as it arrives.

Every number quoted in this repo, and the harness that produced it, is in
`docs/MEASUREMENTS.md`.

## Install (write)

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/python -m pytest packages/write

## Install (render)

    cd packages/render
    npm install
    npm run build     # tsc -p tsconfig.json -> dist/
    npm test           # node --test dist/test/*.test.js

## Usage

```python
import cogp
cogp.build("cities.parquet", "cities.cogp.parquet")   # -> cities.cogp.parquet + cities.cogp.gpqm
```

### Streaming builds

The in-memory path above holds the whole input, plus a sorted copy, in RAM — for large
line/polygon inputs (buildings, roads) that gets expensive fast: measured at ~2,667
bytes/feature marginal cost, which extrapolates to ~43 GB for California's 16.1M
buildings. Pass `streaming=True` (`--streaming` on the CLI) to route the build through
disk/DuckDB instead:

```python
cogp.build("buildings.parquet", "buildings.cogp.parquet", streaming=True)
```

**Streaming and in-memory produce byte-identical artifacts** — this is verified by the
test suite (`packages/write/tests/test_stream_geoarrow_geoparquet.py`,
`test_vertex_streaming_byte_identity.py`) and was re-confirmed for this documentation
task by running both paths on the same input and comparing the output Parquet files
byte-for-byte. `streaming=True` changes *how* the artifact is built, not what it is.

Measured marginal cost falls as input grows — 1,461 -> 870 -> 638 bytes/feature at
100k -> 400k -> 800k features — where the in-memory path stays flat around 2,667
bytes/feature regardless of size. The crossover is around 150k-200k features: below
that, streaming's fixed DuckDB connection/extension overhead makes its *peak* RSS
slightly higher than the in-memory path, so streaming is not the right default for
small files. Spilling itself is real, not theoretical: verified on the full
2,957,071-row LA buildings file, spilling 300-660 MB of temp files under a 600 MB-1 GB
`memory_limit`.

Those RSS figures are build-side measurements of the two pipelines, taken in the
`geoparquet-tiling` research repo and unaffected by anything in the artifact layout; they
are listed with their provenance under "Older measurements" in `docs/MEASUREMENTS.md`.
Streaming is what every artifact on S3 is built with today: the six of them (682k to 125M
rows) build in 4.4 s to 664.9 s, with the 16.1M-row California buildings file taking
87.6 s — see `docs/MEASUREMENTS.md` §1.

See `docs/FORMAT.md` for how the two pipelines (points vs. lines/polygons) implement
streaming differently.

Input must already be GeoParquet in lon/lat degrees (OGC:CRS84 / EPSG:4326) — `cogp`
validates the declared CRS and rejects anything else (e.g. a projected CRS like
EPSG:3857) with an error telling you to reproject. Converting from another format, or
from lon/lat columns, is the caller's job. From DuckDB, with the `spatial` extension
loaded:

```sql
-- from lon/lat columns to a GeoParquet file cogp can read:
COPY (SELECT *, ST_Point(lon, lat) AS geometry FROM 'cities.csv')
  TO 'cities.parquet' (FORMAT parquet);

-- reprojecting an existing GeoParquet file to lon/lat:
COPY (SELECT * REPLACE (ST_Transform(geometry, 'EPSG:3857', 'EPSG:4326') AS geometry)
      FROM 'cities_3857.parquet')
  TO 'cities.parquet' (FORMAT parquet);
```

### Point input and line/polygon input both produce valid GeoParquet

`cogp.build` picks one of two pipelines based on the input geometry's nesting depth. Both
now write **one row per feature** and both produce **valid GeoParquet** — a `geometry`
column plus GeoParquet 1.1 `geo` file metadata, readable by DuckDB, GDAL and geopandas
like any other GeoParquet file:

- **Points** (`FeaturePipeline`) — `geometry: struct<x: double, y: double>` (GeoArrow
  encoding) or `geometry: binary` (WKB), by `encoding=`.
- **Lines and polygons** (`VertexPipeline`) — a nested GeoArrow geometry column matching
  whatever family the input actually is (e.g. `list<struct<x, y>>` for a line,
  `list<list<struct<x, y>>>` for a polygon), or its WKB conversion, by the same
  `encoding=`.

Plus your own columns, carried through unchanged. **cogp adds no column of its own.** The
LOD level a row was assigned lives in the manifest — its layer index *is* the level, since
a row group never straddles one — so the artifact needs no `lod_level` column and no cogp
reader reads one. Pass `lod_column=True` (`--lod-column`) if you want it written anyway,
for LOD filtering in a plain GeoParquet reader:

```python
cogp.build("cities.parquet", "cities.cogp.parquet", lod_column=True)
# then, in any GeoParquet reader:  SELECT * FROM 'cities.cogp.parquet' WHERE lod_level <= 1
```

The column costs ~0.16% of a point artifact's bytes (measured on the 5M-point
`viewer/data/tx.parquet`: 47,483,050 B without it, 47,558,256 B with) and changes nothing
else — same rows, same order, same row groups, same manifest but for the byte offsets the
extra column chunk shifts, plus a `lod_column: true` header key recording that it is there.

All four grain x encoding combinations produce valid GeoParquet, and streaming produces
byte-identical output to the equivalent in-memory build (see "Streaming builds" above).
This was verified for this documentation task by building both point and polygon fixtures
through every combination and inspecting the resulting `geo` file metadata directly.

Confirmed by reading the code, not by this document alone: `packages/write/src/cogp/build/vertex.py`'s
module docstring records this as a deliberate change — lines and polygons "cannot be
chunked across rows the way vertex.py used to and stay valid GeoParquet"; per-vertex-level
decimation (an earlier design) is gone in favor of writing each feature's full geometry
whole. Feature-level LOD still selects which features render at a given zoom; only
vertex-level decimation is gone. `core/simplify.py` and `lod/vertex.py` (the vertex-chunking machinery)
remain in the tree as tested modules for possible future per-level simplification, but are
not used by either pipeline today.

The manifest's `kind: "geometry"` header key still distinguishes a line/polygon-grain
artifact from a point-grain one — its row groups are byte-bounded, and its manifest layers
carry a `max_extent` array that a reader MUST dilate its query box by (see
`docs/FORMAT.md`) — but that distinction is no longer "GeoParquet vs. not GeoParquet".

See `docs/FORMAT.md` for the full schema of both outputs.

## Command line

Installing `packages/write` also installs a `cogp` command (`cogp build`, `cogp inspect`).
See `docs/FORMAT.md`'s "Command line" section for the full interface and a worked example
with real output.

Design and provenance: `docs/DESIGN.md`.
