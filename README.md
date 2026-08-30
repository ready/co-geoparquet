# cogp — cloud-optimized GeoParquet

Store each vertex once, fetch only the bytes a viewport needs.

| Package | Language | Role |
|---|---|---|
| `packages/write` | Python | Builds artifacts from GeoParquet: LOD assignment, Parquet + GPQM3 manifest |
| `packages/render` | JavaScript | **Planned.** Will read artifacts: manifest decode, query planning, deck.gl layer |

Only `packages/write` is usable today; `packages/render` is currently just a
`package.json` with no source or tests.

The manifest format is the contract between them. It is specified in
`docs/FORMAT.md` and enforced by the fixtures in `conformance/`, which the
Python suite asserts against today and the JavaScript suite will once
`packages/render` lands.

## Install (write)

    python3.12 -m venv .venv
    .venv/bin/pip install -e "packages/write[dev]"
    .venv/bin/python -m pytest packages/write

## Usage

```python
import cogp
cogp.build("cities.parquet", "cities.cogp.parquet")   # -> cities.cogp.parquet + cities.cogp.gpqm
```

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

### Point input and line/polygon input do not produce the same kind of file

`cogp.build` picks one of two pipelines based on the input geometry's nesting depth, and
they are not interchangeable in what they produce:

- **Points** (`FeaturePipeline`) — one row per feature. The output is **valid GeoParquet**:
  a `geometry: struct<x: double, y: double>` column plus GeoParquet 1.1 `geo` file
  metadata, readable by DuckDB, GDAL and geopandas like any other GeoParquet file.
- **Lines and polygons** (`VertexPipeline`) — one row per `(feature, part, vertex level)`,
  with geometry carried in `seq`/`xs`/`ys` integer list columns. This output is **not
  GeoParquet** and has no `geo` metadata — the format has no way to say "these several
  rows are one polygon at increasing levels of detail".

This is a deliberate trade, not an oversight: chunking a line or polygon across rows by
vertex level is what lets each vertex be stored once and reused at every zoom level,
instead of being re-encoded per level of detail. See `docs/FORMAT.md` for the full
schema of both outputs.

Design and provenance: `docs/DESIGN.md`.
