# Conformance fixtures

GPQM3 has two independent implementations: `packages/write` (Python) and
`packages/render` (JavaScript). These files are the shared ground truth that
keeps them from drifting.

- `fixtures/*.gpqm` — real manifests
- `expected/*.json` — the decoded header and per-layer arrays each must produce

Both suites enumerate the directory rather than naming fixtures, and compare
the arrays each fixture's own `header.fields` declares — adding a fixture here
extends both suites with no test change
(`packages/write/tests/test_conformance.py`,
`packages/render/test/conformance.test.ts`).

## Generated fixtures

`generate.py` builds one fixture per artifact kind `cogp` can write, with
`cogp` itself:

| Fixture | What it pins down |
|---|---|
| `points_geoarrow` | `FeaturePipeline`, in-memory, default encoding: manifest 0.2's one geometry span over the adjacent `x`/`y` leaves, `num_values == row_count` |
| `points_streaming` | the same input through `build/stream.py`: identical arrays, `streaming: true` in the header |
| `points_wkb` | `encoding="wkb"`: the **same** field set, its span covering the single binary `geometry` leaf |
| `points_geoarrow_lodcol` | the opt-in `lod_level` column (`lod_column=True`): `lod_column: true` in the header, a `parquet_schema` still declaring `geometry` alone, and geometry spans shifted by the extra column chunk |
| `polygon_geoarrow` | `VertexPipeline`: `kind: "geometry"` and the dilated field set, including `max_extent`; `num_values` counts vertices, not rows; and the byte-capped LOD ladder, as `level_bytes` + `level_ratio` in the header (320 B and 4 here, scaled down from the 2 MiB default so 300 small polygons still produce a multi-level ladder) |

All five are manifest 0.2 (`version: "0.2"`), which is the point of three of the
rows above: 0.1 declared two field sets — an x/y byte-range pair for
GeoArrow and a single geom pair for WKB — and 0.2 declares one for both, plus
`num_values` and the footer-free header keys (`bbox`, `geometry_types`, `codec`,
`parquet_schema`). `small_points` below is the 0.1 fixture that keeps both
readers honest about the layout they must still accept.

`points_geoarrow` and `points_geoarrow_lodcol` are the SAME 400 points built with
the `lod_level` column off (the default) and on. Reading them as a pair is the
point: the header differs by one key, the `parquet_schema` and the field set do
not differ at all (the column is outside both), and every `byte_offset_geom`
shifts by the size of the `lod_level` chunk now written ahead of each geometry
chunk. A reader that requires the column, or that derives offsets from the
schema, passes on exactly one of the two.

Regenerate them with the repo venv:

    .venv/bin/python conformance/generate.py            # all
    .venv/bin/python conformance/generate.py points_wkb # one

Inputs are numpy with fixed seeds and each build runs in a temp directory, so
the companion Parquet never lands in the repo and the output is reproducible
down to the compressed bytes: `write_manifest` gzips with `mtime=0` and no
FNAME, so regenerating with no code change leaves the working tree clean.
(Through 0.1 it did not — `gzip.open` stamped the current clock into the gzip
header, so every regeneration showed every fixture as modified.) A fixture that
does show as modified is a real content change; review the `expected/*.json`
diff to see what it is.

## The legacy fixture

`small_points.gpqm` is the suite's **manifest 0.1** fixture: it carries the
`byte_offset_x`/`byte_length_x`/`byte_offset_y`/`byte_length_y` field set that no
current producer writes, and both readers must still decode it (a 0.1 layer has
no `num_values` and no `parquet_schema`, so a reader derives its span as
`[byte_offset_x, byte_offset_y + byte_length_y)` and falls back to the Parquet
footer for everything else — see `docs/FORMAT.md`). It is kept as it is and
`generate.py` never touches it. It was
generated from the frozen `gpq` reference implementation in a separate, private
research repo (`geoparquet-tiling`), so it encodes verified behaviour rather
than either new implementation's opinion of it. Regenerating it requires that
research repo and its `scripts_conformance/generate.py`, which are not part of
this public repository. Its header carries pre-`cogp` keys (`layout`,
`cell_order`, and no `version`/`encoding`/`kind`) and it is still valid GPQM3 —
which is exactly what makes it worth keeping: it is the only fixture proving
both readers still accept an artifact no current producer writes.

Do not edit any of these files by hand.
