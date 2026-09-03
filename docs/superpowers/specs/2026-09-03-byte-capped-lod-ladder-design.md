# Byte-capped LOD ladder for lines and polygons

Status: draft for review · Scope: `packages/write` (the vertex pipeline, both in-memory and
streaming paths), `docs/FORMAT.md`. No manifest wire-format change; no reader change.

## Problem

The reader always fetches all of level 0 for whatever is on screen — `planView` treats L0
as the floor and only budgets the levels above it. So L0's byte size *is* the first paint,
and it is chosen very differently for the two pipelines:

| artifact | how L0 is chosen | L0 features | L0 geometry bytes | first paint (Node, 8-wide) |
|---|---|---|---|---|
| ca-fabric (points) | fixed ladder, `targets[0]` = 125,000 | 125k | 1.3 MB | 0.5 s |
| ca-buildings | `levels_by_area`: n / 4⁴ = n/256 | 63k | 20.2 MB | 2.4 s |
| ca-segments | `levels_by_class`: motorway+trunk+primary+**secondary** | 332k | 31.5 MB | 3.9 s |

The polygon/line ladders are **count-based** (a fraction of the feature count, or whole
road classes), while what the reader pays for is **bytes**: a building averages 25 vertices
(≈400 B raw), a road segment 8 (≈125 B raw), so "the largest 1/256 of the features" is
15–25× the bytes of the point ladder's coarsest level. Nothing in the writer sees this; the
only byte budget it has (`target_bytes`) shapes row groups, not levels.

## Design

Replace count targets with **cumulative geometry-byte budgets** for the vertex pipeline.
Features are still ranked by the existing selector (area, or class order); the ladder is
cut where the cumulative *estimated geometry bytes* of the ranked features cross each
level's budget:

    budget(L) = level_bytes × ratio^L        cumulative, L = 0 .. n_feature_levels-1
    level(feature i) = smallest L with cumsum_bytes(rank ≤ i) ≤ budget(L), else n_feature_levels

Defaults: `level_bytes = 2 MiB`, `ratio = 4`, `n_feature_levels = 4` → cumulative budgets
2 / 8 / 32 / 128 MiB and a fifth remainder level, the same five-layer shape the count
ladder produces today (`area_targets` also uses ratio 4).

**Byte estimate**: `vertices × 16` (two float64 per vertex) — the unit `target_bytes` and
`build/rowgroup.py` already use. It is the *raw* size; measured on-disk (zstd +
BYTE_STREAM_SPLIT) is 0.76–0.79× raw for both CA artifacts, so a 2 MiB budget lands at
≈1.6 MB fetched. Attribute bytes are not counted — the reader does not fetch them today, and
when it does (opt-in columns) they are a per-feature constant that does not change the
ranking.

What this does to the two datasets (means from the real files): a 2 MiB L0 holds ≈5,200
buildings (from 63k) or ≈16,800 segments (from 332k). Statewide first paint drops from 20–31 MB
to ≈1.6 MB, in line with points. L1 (cumulative 8 MiB) is what a metro-area view gets.

### Ranking within the selector

- `selector="area"`: unchanged — area descending, stable.
- `selector="class"`: class rank first (as today), then **length descending** within a
  class. This is new: the byte cap can now split a class across two levels, and when it
  does, the segments dropped from the coarser level should be the short ones (sub-pixel at
  the zoom where that level is the finest thing on screen), not an arbitrary subset. The
  `levels_by_class` docstring's argument — dropping a whole class degrades a network
  uniformly, dropping individual segments punctures it — still holds; the cap trades some
  puncturing for a bounded first paint, and the length tie-break is what keeps the
  puncturing to the least visible segments. Anyone who needs unpunctured classes sets
  `level_bytes=None` and gets the old behaviour.

### Interactions kept exactly as they are

- `oversize_span` still forces any feature wider than 2³¹/64 grid units to L0 *after* the
  ladder, so L0 can exceed its budget by those features. Unchanged, documented.
- Unrenderable features still go to `NULL_LEVEL`; they carry no bytes into any budget.
- `target_bytes` row-group planning is downstream and unchanged.
- Points (`FeaturePipeline`) are untouched; their ladder is already a fixed count that is
  cheap in bytes.

### Streaming / in-memory byte identity

Both paths must produce the identical ladder from identical inputs, or the byte-identity
guarantee breaks. Both need, per feature, `(selector key, vertex count)`:

- In-memory: `io/sources.py` `areas_from_wkb` / `areas_from_wkb_array` gain `ST_NPoints`
  (and `ST_Length` for the class selector) as extra columns in the same DuckDB scan — one
  query, no second pass. `VertexPipeline.levels` / `_levels_from_source` pass them to the
  ladder.
- Streaming: `io/sidecar.py` `feature_metadata` already evaluates `ST_NPoints` (inside
  `renderable`) and `ST_Length` (inside the finiteness check); expose them as `npoints`
  and, for the class selector, `length` columns. `build/vertex_stream.py` `assign_levels`
  passes them to the ladder.
- `ST_NPoints` counts ring-closing vertices, as does the GeoArrow storage
  `_flatten_with_counts` walks — the two counts must be asserted equal in a test, not
  assumed (a mismatch would make the two paths cut the ladder at different features).

### Configuration and surface

- `VertexConfig`: `level_bytes: int | None = 2 * 2**20`, `level_ratio: int = 4`.
  `level_bytes=None` restores the count ladder. `n_feature_levels` keeps its meaning
  (number of budgeted levels; one remainder level follows).
- CLI: `--level-bytes N` (`0` or `none` → count ladder), `--level-ratio N`.
- Manifest header (geometry-kind only): `level_bytes`, `level_ratio` — the geometry
  pipeline's counterpart of the point pipeline's `alpha`/`targets`, so `cogp inspect` and a
  reader can see how the ladder was cut. Additive header keys; readers ignore unknown keys.
  Add both to `docs/FORMAT.md`'s header table ("geometry only").
- `lod/feature.py`: new `levels_by_bytes(rank_order, byte_per_feature, level_bytes, n_levels,
  ratio)` doing the cut; `levels_by_area` / `levels_by_class` become the two ways to
  produce `rank_order`. Existing count-target functions stay for `level_bytes=None`.

## Tests

- `lod/feature.py` unit: every level's cumulative raw bytes ≤ its budget plus at most one
  feature; levels monotone in rank; determinism; `n_levels` budgeted levels + remainder;
  degenerate inputs (all features larger than `level_bytes`; zero vertices) never crash and
  never produce an empty L0 when any renderable feature exists.
- Class selector: within one class, longer segments land at the coarser level when the
  class is split.
- Pipeline: synthetic polygons with a known vertex distribution → the manifest's L0
  `byte_length_x + byte_length_y` sum is ≤ `level_bytes` (compressed is ≤ raw) and the
  L0 feature count matches the ladder's own cut.
- Byte identity: the existing streaming-vs-in-memory tests
  (`test_vertex_streaming_byte_identity.py`, `test_vertex_array_entry.py`) must still pass
  with the byte ladder as default — that is the assertion that the sidecar's `npoints`
  equals the in-memory vertex count, plus one direct equality test on a MultiPolygon with
  holes.
- Conformance: regenerate `conformance/fixtures/polygon_geoarrow.gpqm` (its `expected`
  header gains `level_bytes`/`level_ratio` and the layer cut changes) and review the
  `expected/*.json` diff.

## Out of scope (follow-ups)

- **Overview companions** (COG-style simplified L0/L1 in a separate Parquet, referenced from
  the manifest) — the real fix for scale independence (a statewide view should not draw 25
  vertices per warehouse). This spec makes the coarsest level cheap; it does not make it
  simpler.
- Making the reader's `budget` byte-aware (it is in rows today). Once L0 is 2 MiB, the
  row budget's job of stopping the climb is the same as before.
- Footer shrinking (fewer, larger row groups; no statistics on attribute columns) — separate,
  also first-paint, also writer-side.
