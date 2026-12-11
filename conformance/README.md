# Conformance fixtures

GPQM3 has two independent implementations: `packages/write` (Python) and
`packages/layers` (JavaScript). These files are the shared ground truth that
keeps them from drifting.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce. The optional `views` list pins the reader’s level for a viewport bbox and row budget.

Both suites enumerate the directory rather than naming fixtures, and compare
the arrays each fixture's own `header.fields` declares — adding a fixture here
extends both suites with no test change
(`packages/write/tests/test_conformance.py`,
`packages/layers/test/conformance.test.ts`).

## Generated fixtures

`generate.py` builds one fixture per artifact kind `co-geoparquet` can write, with
`co-geoparquet` itself:

| Fixture | What it pins down |
|---|---|
| `points_geoarrow` | `PointPipeline`, default encoding: manifest 0.2's one geometry span over the adjacent `x`/`y` leaves, `num_values == row_count` |
| `points_wkb` | `encoding="wkb"`: the **same** field set, its span covering the single binary `geometry` leaf |
| `points_geoarrow_lodcol` | the opt-in `lod_level` column (`lod_column=True`): `lod_column: true` in the header, a `parquet_schema` still declaring `geometry` alone, and geometry spans shifted by the extra column chunk |
| `polygon_geoarrow` | `GeometryPipeline`: `kind: "geometry"` and the dilated field set, including `max_extent`; `num_values` counts vertices, not rows; and the byte-capped LOD ladder, as `level_bytes` + `level_ratio` in the header (320 B and 4 here, scaled down from the 2 MiB default so 300 small polygons still produce a multi-level ladder) |
| `polygon_geoarrow_verr` | the opt-in `vertex_err` column (`vertex_err=True`): ONE MORE per-row-group array, `byte_length_verr`, appended after `max_extent`, plus a `vertex_err` header key naming the `log2x8`/`grid` quantisation. `byte_offset_geom - byte_length_verr` addresses the `vertex_err` chunk |
| `polygon_attributes` | addressed attribute columns (`--attribute-offsets`, on by default): the header gains `attributes`, naming `class` and `height` and carrying each one's `parquet_schema` subtree, and `header.fields` gains TWO arrays per column. The field names are INDEXED (`byte_offset_attr0`, `byte_length_attr0`, `byte_offset_attr1`, …) by position in `header.attributes`, never by column name — a reader keying off the name decodes the right bytes here only by luck |
| `line_adaptive` | Optional `line_lod` header, nullable `level_ratio`, per-level vertex grid, and expected plans for the full extent, dense and sparse regions, and a restrictive row budget. |

All seven are manifest 0.2 (`version: "0.2"`): one field set for both encodings,
plus `num_values` and the footer-free header keys (`bbox`, `geometry_types`,
`codec`, `parquet_schema`).

`points_geoarrow` and `points_geoarrow_lodcol` are the SAME 400 points built with
the `lod_level` column off (the default) and on. Reading them as a pair is the
point: the header differs by one key, the `parquet_schema` and the field set do
not differ at all (the column is outside both), and every `byte_offset_geom`
shifts by the size of the `lod_level` chunk now written ahead of each geometry
chunk. A reader that requires the column, or that derives offsets from the
schema, passes on exactly one of the two.

`polygon_geoarrow` and `polygon_geoarrow_verr` are the same pair-reading exercise
for the `vertex_err` column, and one step harder: this one changes
`header.fields` as well as the header, adding `byte_length_verr` after
`max_extent`. It is the first optional field group added since `max_extent`, so
it is the fixture that shows whether a reader really drives its per-layer decode
off `header.fields` — as `docs/FORMAT.md` requires — or off a hardcoded 0.2 field
set that happens to have been right until now. `row_start`, `row_count`,
`num_values`, `byte_length_geom` and `max_extent` are identical across the pair;
only the geometry offsets move, and `byte_length_verr` is exactly what they move
by (cumulatively, one chunk per row group). `packages/layers` decodes
`byte_length_verr` as a declared int32 field (`manifest.ts`'s `KNOWN_FIELDS`), and
`vertexErrSpan` derives the chunk's offset from the geometry span it sits before.

The adaptive line fixture and its expected JSON are shared verbatim with the canonical writer branch. Regenerate that pair there with `python conformance/generate.py line_adaptive` and copy both files here. Regenerate the other fixtures with the repo venv:

    .venv/bin/python conformance/generate.py            # all
    .venv/bin/python conformance/generate.py points_wkb # one

Inputs are numpy with fixed seeds and each build runs in a temp directory, so
the companion Parquet never lands in the repo and the output is reproducible
down to the compressed bytes: `Manifest.write` gzips with `mtime=0` and no
FNAME, so regenerating with no code change leaves the working tree clean. A fixture that
does show as modified is a real content change; review the `expected/*.json`
diff to see what it is.

Do not edit any of these files by hand.
