# Conformance fixtures

GPQM3 has two implementations: `packages/write` (Python) and `packages/layers`
(TypeScript). These files are the shared ground truth that keeps them in step.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce. The optional `views` list pins the reader’s level for a viewport bbox and row budget.

Both suites (`packages/write/tests/test_conformance.py`,
`packages/layers/test/conformance.test.ts`) enumerate the directory and compare
the arrays each fixture's own `header.fields` declares, so adding a fixture here
extends both suites with no test change.

## Generated fixtures

`generate.py` builds one fixture per artifact kind `co-geoparquet` can write,
using `co-geoparquet` itself. All seven are manifest 0.2 (`version: "0.2"`).

| Fixture | What it pins down |
|---|---|
| `points_geoarrow` | `PointPipeline`, default encoding: one geometry span over the adjacent `x`/`y` leaves, `num_values == row_count` |
| `points_wkb` | `encoding="wkb"`: the same field set, its span covering the single binary `geometry` leaf |
| `points_geoarrow_lodcol` | the opt-in `lod_level` column (`lod_column=True`): `lod_column: true` in the header, a `parquet_schema` that still declares `geometry` alone, and geometry spans shifted by the extra column chunk |
| `polygon_geoarrow` | `GeometryPipeline`: `kind: "geometry"` and its field set, including `max_extent`; `num_values` counts vertices, not rows; the byte-capped LOD ladder as `level_bytes` + `level_ratio` in the header (320 B and 4, scaled down from the 2 MiB default so 300 small polygons still produce several levels) |
| `polygon_geoarrow_verr` | the opt-in `vertex_err` column (`vertex_err=True`): one more per-row-group array, `byte_length_verr`, after `max_extent`, and a `vertex_err` header key naming the `log2x8`/`grid` quantisation. `byte_offset_geom - byte_length_verr` addresses the `vertex_err` chunk |
| `polygon_attributes` | addressed attribute columns (`--attribute-offsets`, on by default): the header gains `attributes`, naming `class` and `height` with each one's `parquet_schema` subtree, and `header.fields` gains two arrays per column. The names are indexed by position in `header.attributes` (`byte_offset_attr0`, `byte_length_attr0`, `byte_offset_attr1`, …), never by column name |
| `line_adaptive` | Optional `line_lod` header, nullable `level_ratio`, per-level vertex grid, and expected plans for the full extent, dense and sparse regions, and a restrictive row budget. |

Two pairs are the same data built with an optional column off and on:

- `points_geoarrow` / `points_geoarrow_lodcol`: the header differs by one key;
  `parquet_schema` and the field set are identical; every `byte_offset_geom`
  shifts by the size of the `lod_level` chunk written before it. A reader that
  requires the column, or derives offsets from the schema, fails one of the two.
- `polygon_geoarrow` / `polygon_geoarrow_verr`: `header.fields` also changes
  (`byte_length_verr` after `max_extent`). It checks that a reader drives its
  per-layer decode off `header.fields`, as `docs/FORMAT.md` requires, rather than
  a hardcoded field set. Only the geometry offsets move, cumulatively by
  `byte_length_verr` per row group.

Regenerate them with the repo venv:

    .venv/bin/python conformance/generate.py            # all
    .venv/bin/python conformance/generate.py points_wkb # one

Inputs use fixed seeds, each build runs in a temp directory, and manifests are
gzipped with `mtime=0` and no FNAME, so regenerating with no code change leaves
the working tree clean. A fixture that shows as modified is a real content
change; the `expected/*.json` diff shows what it is.

Do not edit these files by hand.
