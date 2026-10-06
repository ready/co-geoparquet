"""Stages 2-3 of the streaming vertex build path: assign LOD levels and Hilbert
order over `io/reader.py`'s cheap Stage 1 metadata, then join that assignment
back to the source and stream it out sorted by `(lod_level, hilbert)` via
DuckDB's spilling external sort.

Stage 1 (already built, `io/reader.py`'s `feature_metadata`) produces one small
row per feature - `feature_index`, `lod_input`, `cx`, `cy`, `ext`, `renderable`,
`npoints` (and `length` for the class selector) - without
decoding geometry. `cx`/`cy` are ALREADY the quantized bounding-box center (see
that module's docstring for why it must be bbox center, not a true centroid,
and why the arithmetic order matters for bit-exact agreement with
`io/geometry.py`'s `GeoArrowGeometry.feature_stats`) and `ext` is already the
quantized bbox extent this module's own `oversize_span` rule (below) needs -
both come from the same one DuckDB bbox-corner scan, so this module runs no
DuckDB pass of its own.

Stage 2 (`assign_levels`) Hilbert-indexes `cx`/`cy` directly (no further
quantization - Stage 1 already did that) and ranks `lod_input` into levels via a
`lod.FeatureSelector` - the byte-capped ladder, cutting at cumulative
`npoints * 16` against `level_bytes * ratio**L`, or the selector's count ladder
when `level_bytes=None` - then applies `oversize_span`
(the rule that forces a pathologically large feature to level 0 regardless of
its byte rank) from Stage 1's `ext` column - all over those small arrays, never
geometry. The ladder inputs are the reason Stage 1 carries `npoints`/`length`
at all.

Stage 3 (`stream_sorted`) registers Stage 2's level/hilbert lookup as a small
Arrow table (`con.register`), joins it to the source on `feature_index` (same
`row_number() OVER () - 1` derivation Stage 1 uses, so both sides agree), and
streams `ORDER BY (lod_level, hilbert)` out via `to_arrow_reader(batch_size)` -
never `fetch_record_batch`, deprecated in duckdb 1.5.5. Sort order is monotone
across batch boundaries (verified on 300,000 real LA buildings, 6 batches): a
consumer can rely on level blocks never being interleaved between batches.

This module never decodes WKB and does not replace the geoarrow decode path a
later stage uses for the actual coordinates (geoarrow measured 3.5x faster than
DuckDB for that - see `io/geometry.py`'s benchmark table) - DuckDB's job here is
scanning and its spilling sort, not decoding.
"""
import json
import os
import warnings

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..io.geometry import GeoArrowGeometry
from ..build.rowgroup import DEFAULT_TARGET_BYTES, find_take as _find_take
from ..core.hilbert import ORDER, xy_to_hilbert
from ..io.duckdb import connect
from ..io.reader import GeoParquetReader
from ..io.writer import (LEVEL_COLUMN, LOD_COLUMN, NULL_LEVEL, VALID_ENCODINGS,
                          VERTEX_ERR_COLUMN, WKB_WRITE_OPTS,
                          VERTEX_ERR_HEADER, check_lod_column_free,
                          check_vertex_err_free, ArtifactSpans, geo_metadata, make_layer)
from ..lod import FeatureSelector, FeatureStats, Ladder
from ..lod.feature_selector import default_selector, level_codes
from .builder import ArtifactBuilder
from ..manifest.format import FieldSet, Manifest

#: Same default as `VertexConfig.oversize_span`.
DEFAULT_OVERSIZE_SPAN = 2**31 // 64

#: The sort's level column, hidden from the output alongside `_h`/`_ext`/`_bytes`
#: (see `_prepare_batch`). Deliberately NOT called `lod_level`: with
#: `lod_column=False` a source column of that name is a legal passthrough
#: attribute, and aliasing the LUT's level to the same name would leave the join's
#: projection with two `lod_level` columns.

def _warn_if_area_is_all_zero(area, sidecar):
    """Warn when `selector="area"` meets lines: `ST_Area` of a LineString is 0, so every
    key ties and the ladder cuts in source row order. Checked on renderable rows only,
    since an unrenderable polygon can have zero area too."""
    renderable = np.asarray(sidecar.column("renderable").to_pylist(), dtype=bool)
    measured = area[renderable]
    if len(measured) and not np.any(measured > 0):
        warnings.warn(
            "selector='area' on an input with no area (lines?): every feature ranks the "
            "same, so levels are cut in source row order. Use selector='stroke' or 'class' "
            "for lines.",
            UserWarning, stacklevel=3)


#: The sort's per-feature stroke code, hidden from the output like `_lv`: `_prepare_batch`
#: caps `vertex_err` with it and drops it.
STROKE_CODE_COLUMN = "_sc"


def _level_codes_of(lut):
    """The stroke selector's per-level code ranges, if `lut` carries them."""
    md = lut.schema.metadata or {}
    return json.loads(md[b"level_codes"]) if b"level_codes" in md else None


def assign_levels(src=None, *, selector=None, geometry_column=None, class_column=None,
                   sidecar=None, n_levels=4, ratio=4, targets=None, class_order=None,
                   level_bytes=Ladder.DEFAULT_LEVEL_BYTES, level_ratio=Ladder.DEFAULT_LEVEL_RATIO,
                   oversize_span=DEFAULT_OVERSIZE_SPAN, threads=10, memory_limit="24GB"):
    """Stage 2: one row per feature - `feature_index`, `lod_level` (uint8),
    `hilbert` (int64) - assigned entirely from Stage 1's small sidecar arrays.

    `sidecar` lets a caller reuse an already-computed `feature_metadata` table
    (e.g. to avoid scanning the source twice); by default this opens a
    `GeoParquetReader` over `src` and calls its `sidecar()` itself - which
    means the default path also validates `src`'s CRS and raises `ValueError`
    on anything but lon/lat degrees (`GeoParquetReader.__init__`), the same
    check `pipeline.build()` applies. Passing `sidecar` explicitly skips this
    function's own CRS check entirely; the caller that computed the sidecar is
    responsible for having validated it. `src` and `geometry_column` are then
    unused - they only matter for opening the fallback reader above - so a
    caller that always supplies `sidecar` (`FeatureBuilder` does)
    passes neither.

    `level_bytes` (default 2 MiB) cuts the ladder at cumulative geometry-byte
    budgets, over the sidecar's `npoints` (and `length`, for the class selector).
    Its default here matches `VertexConfig.level_bytes`, since `VertexPipeline.build`
    forwards the config's value straight through rather than deriving one
    independently.

    `level_bytes=None` restores the count ladder: `selector="area"` then cuts the
    sidecar's `lod_input` (ST_Area) at `targets`/`ratio`, `selector="class"`
    buckets whole classes. `class_order` is required either way (there is no
    default taxonomy, matching `VertexConfig.class_order`).

    `oversize_span` is the rule described in the module docstring: any feature
    whose quantized bounding-box extent exceeds it is forced to level 0,
    regardless of its byte/area/class rank.

    `selector=None` picks by the source's geometry family (`lod.default_selector`):
    `"stroke"` for lines, `"area"` for polygons. It needs the source to find out, so a
    caller that passes `sidecar` must also name the selector the sidecar was built for.
    """
    if selector is None:
        if sidecar is not None:
            raise ValueError("assign_levels: pass the selector the sidecar was built for")
        with GeoParquetReader(src, geometry_column=geometry_column,
                             threads=threads, memory_limit=memory_limit) as reader:
            selector = default_selector(reader.geom_type)
    lod_selector = FeatureSelector.for_name(
        selector, class_order=class_order,
        ladder=Ladder(level_bytes=level_bytes, n_levels=n_levels,
                      ratio=level_ratio if level_bytes else ratio, targets=targets))

    if sidecar is None:
        # No caller-supplied sidecar: open a reader over `src` just for this one
        # scan. `FeatureBuilder` (the production path) never reaches
        # this branch - it always passes a reader-backed sidecar, sharing that
        # reader's connection with the rest of the build. This branch is what
        # `spilling_sort`'s convenience entry point and a direct call with a
        # bare path fall back on.
        with GeoParquetReader(src, geometry_column=geometry_column,
                             threads=threads, memory_limit=memory_limit) as reader:
            sidecar = reader.sidecar(selector=selector, class_column=class_column)

    feature_index = np.asarray(sidecar.column("feature_index").to_pylist(), dtype=np.int64)
    # cx/cy are ALREADY the quantized bbox-center ints feature_metadata computes
    # (see its docstring) - no lonlat_to_xy call here, unlike before, when the
    # sidecar carried a true lon/lat centroid that still needed quantizing.
    x = np.asarray(sidecar.column("cx").to_pylist(), dtype=np.int64)
    y = np.asarray(sidecar.column("cy").to_pylist(), dtype=np.int64)
    hilbert = xy_to_hilbert(x, y)

    # The byte ladder needs two more of Stage 1's columns and nothing else: the
    # vertex count it charges the budget against, and renderability (an
    # unrenderable feature is forced to NULL_LEVEL below, so its geometry must
    # not consume any level's budget on the way there).
    stats = FeatureStats()
    if level_bytes:
        stats.npoints = np.asarray(sidecar.column("npoints").to_pylist(), dtype=np.int64)
        stats.renderable = np.asarray(
            sidecar.column("renderable").to_pylist(), dtype=bool)

    if selector == "area":
        stats.area = np.asarray(sidecar.column("lod_input").to_pylist(),
                                dtype=np.float64)
        _warn_if_area_is_all_zero(stats.area, sidecar)
    elif selector == "stroke":
        stats.length = np.asarray(sidecar.column("lod_input").to_pylist(),
                                  dtype=np.float64)
        stats.ends = np.column_stack(
            [np.asarray(sidecar.column(f"end_{k}").to_pylist(), dtype=np.int64)
             for k in range(8)])
    else:
        stats.classes = sidecar.column("lod_input").to_pylist()
        if level_bytes:
            stats.length = np.asarray(sidecar.column("length").to_pylist(),
                                      dtype=np.float64)
    level = lod_selector.levels(stats)

    # ext is also already computed by feature_metadata, from the same bbox-corner
    # scan as cx/cy - no second DuckDB pass needed here.
    ext = np.asarray(sidecar.column("ext").to_pylist(), dtype=np.int64)
    level = np.asarray(level, dtype=np.uint8).copy()
    level[ext > oversize_span] = 0

    # `level[~renderable] = NULL_LEVEL` ALWAYS wins over the oversize_span
    # override (a degenerate feature is never force-promoted to level 0 just
    # because its dead bbox extent happens to look huge), so this must run
    # AFTER the oversize_span line above, not before. `renderable` comes
    # straight from the sidecar (io/reader.py's `feature_metadata`),
    # which reproduces `_feature_stats`'s unrenderable rule (< 2 vertices, or
    # any non-finite coordinate) in SQL - no geometry is decoded here to
    # recompute it.
    renderable = np.asarray(sidecar.column("renderable").to_pylist(), dtype=bool)
    level[~renderable] = NULL_LEVEL
    # `_feature_stats` leaves h=-1 for every unrenderable row (never computes a
    # real Hilbert index for one) - matched here so a NULL_LEVEL row never
    # carries a stale/garbage Hilbert value from cx/cy that may itself be
    # derived from a dead bbox (see feature_metadata's NaN-guard comment).
    # Sort order among NULL_LEVEL rows is decided by `stream_sorted`'s explicit
    # `feature_index` tie-break, not by this value.
    hilbert = hilbert.copy()
    hilbert[~renderable] = -1

    columns = {
        "feature_index": pa.array(feature_index, type=pa.int64()),
        "lod_level": pa.array(level, type=pa.uint8()),
        "hilbert": pa.array(hilbert, type=pa.int64()),
    }
    if selector != "stroke":
        return pa.table(columns)
    # The stroke selector also hands the writer each feature's stroke code (the cap on
    # its `vertex_err`) and each level's code range (the manifest's `level_codes`),
    # measured AFTER the oversize_span and NULL_LEVEL overrides above.
    codes = lod_selector.codes
    columns[STROKE_CODE_COLUMN] = pa.array(codes, type=pa.uint8())
    ranges = level_codes(level, codes, level != NULL_LEVEL)
    return pa.table(columns).replace_schema_metadata(
        {b"level_codes": json.dumps(ranges).encode()})


def stream_sorted(src, lut, *, geometry_column=None, batch_size=100_000,
                   threads=10, memory_limit="8GB", temp_directory=None):
    """Stage 3: the spilling external sort, streamed out as `pyarrow.RecordBatch`es.

    `lut` is Stage 2's output (`assign_levels`'s return value) - `feature_index`,
    `lod_level`, `hilbert`. Registered as an Arrow table and joined back to `src`
    on `feature_index`, derived on the source side the same way Stage 1 does
    (`row_number() OVER () - 1`), so both sides agree on identity. The joined
    level arrives as `_lv`, not `lod_level`: see this module's `LEVEL_COLUMN` - a source
    column named `lod_level` is a passthrough attribute and must not be shadowed.

    Rows are streamed `ORDER BY (lod_level, hilbert, feature_index)` via
    `to_arrow_reader` - NOT `fetch_record_batch`, which is deprecated in duckdb
    1.5.5. Sort order is monotone across batch boundaries (verified on 300,000
    real LA buildings, 6 batches): level blocks are never interleaved between
    batches.

    The trailing `feature_index` key is a deterministic tie-break for rows that
    share the same `(lod_level, hilbert)` - plain SQL `ORDER BY` does not
    guarantee a stable order for ties, so without it two runs of the same input
    could legally emit tied rows in different orders. This matters most for
    every NULL_LEVEL row (Stage 2 sets `hilbert=-1` for all of them - see
    `assign_levels`): without this tie-break, DuckDB could interleave them
    differently from one run to the next, agreeing on content but not on bytes.

    `memory_limit`/`temp_directory` configure the connection the sort spills
    under - set them from the caller's build config so a sort larger than
    memory still completes.

    `geometry_column` is unused positionally (the join keeps every source
    column via `s.*`, geometry included, untouched); accepted for symmetry with
    `assign_levels` and future callers that want to validate/pass it through.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=False)
    if temp_directory is not None:
        temp_dir_str = str(temp_directory).replace("'", "''")
        con.execute(f"SET temp_directory='{temp_dir_str}';")

    con.register("lut", lut)
    src_str = str(src).replace("'", "''")
    stroke = (f", lut.{STROKE_CODE_COLUMN} AS {STROKE_CODE_COLUMN}"
              if STROKE_CODE_COLUMN in lut.column_names else "")
    query = f"""
        SELECT s.*, lut.lod_level AS _lv, lut.hilbert AS hilbert{stroke}
        FROM (SELECT row_number() OVER () - 1 AS feature_index, *
              FROM read_parquet('{src_str}')) AS s
        JOIN lut ON s.feature_index = lut.feature_index
        ORDER BY lut.lod_level, lut.hilbert, s.feature_index
    """
    reader = con.execute(query).to_arrow_reader(batch_size)
    for batch in reader:
        yield batch


def spilling_sort(src, *, selector=None, geometry_column=None, class_column=None,
                   n_levels=4, ratio=4, targets=None, class_order=None,
                   level_bytes=Ladder.DEFAULT_LEVEL_BYTES, level_ratio=Ladder.DEFAULT_LEVEL_RATIO,
                   oversize_span=DEFAULT_OVERSIZE_SPAN, threads=10,
                   sidecar_memory_limit="24GB", sort_memory_limit="8GB",
                   temp_directory=None, batch_size=100_000):
    """Stages 1-3 wired together: the cheap sidecar, level/hilbert assignment,
    then the spilling sort - streamed out as `pyarrow.RecordBatch`es ordered
    `(lod_level, hilbert)`. A convenience entry point over `assign_levels` and
    `stream_sorted`; either can be called directly (e.g. to reuse a sidecar
    across a retry, or to point the sort at a different `memory_limit`).
    """
    lut = assign_levels(src, selector=selector, geometry_column=geometry_column,
                        class_column=class_column, n_levels=n_levels, ratio=ratio,
                        targets=targets, class_order=class_order,
                        level_bytes=level_bytes, level_ratio=level_ratio,
                        oversize_span=oversize_span, threads=threads,
                        memory_limit=sidecar_memory_limit)
    yield from stream_sorted(src, lut, geometry_column=geometry_column,
                             batch_size=batch_size, threads=threads,
                             memory_limit=sort_memory_limit,
                             temp_directory=temp_directory)


# ---------------------------------------------------------------------------
# Stage 4: consume Stage 3's sorted batches and write the artifact.
#
# Point rows are fixed width, so N rows is predictable bytes. Geometry rows are
# not - LA buildings average 11.6 vertices but the largest has 679, and a road
# segment reaches 4,057. A fixed row count therefore produces wildly uneven row
# groups, and the row group is the atomic fetch unit: an outsized one forces a
# reader to download far more than the viewport needs. So a row group here
# closes when EITHER the row count reaches `row_group_size` OR accumulated
# geometry bytes reach `target_bytes`, whichever comes first - and a row group
# never straddles an LOD level; a level boundary always forces a close too.
#
# Geometry bytes means raw coordinate volume, 16 B/vertex (two float64 x/y),
# not compressed page size - compressed size isn't known until after a row
# group is written, too late to use as the closing decision, and 16 B/vertex
# is exactly `target_bytes`'s own unit (262144 = 16384 vertices).
# ---------------------------------------------------------------------------




def _geometry_summary(src, geom_col, threads, memory_limit):
    """One combined DuckDB pass over the whole file: the bbox (for `geo` file
    metadata - unknown until every batch is seen, so it must be precomputed
    rather than accumulated, since a `pq.ParquetWriter`'s schema, metadata
    included, is fixed at construction) and whether ANY feature is a
    Multi*/GeometryCollection type (see `_prepare_batch`'s `promote_multi`).

    Same cost class as Stage 1/2's own `ST_Area`/`ST_Centroid`/`ST_XMin` passes
    - scanning and simple per-row spatial functions, never a coordinate or
    Python-object materialisation.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    src_str = str(src).replace("'", "''")
    geom_expr = f'ST_GeomFromWKB("{geom_col}")'
    query = f"""
        SELECT min(ST_XMin({geom_expr})) AS lon_min, max(ST_XMax({geom_expr})) AS lon_max,
               min(ST_YMin({geom_expr})) AS lat_min, max(ST_YMax({geom_expr})) AS lat_max,
               bool_or(starts_with(ST_GeometryType({geom_expr})::VARCHAR, 'MULTI')
                       OR ST_GeometryType({geom_expr})::VARCHAR = 'GEOMETRYCOLLECTION') AS has_multi
        FROM read_parquet('{src_str}')
    """
    lon_min, lon_max, lat_min, lat_max, has_multi = con.execute(query).fetchone()
    if lon_min is None:
        bbox = [0.0, 0.0, 0.0, 0.0]
    else:
        bbox = [float(lon_min), float(lat_min), float(lon_max), float(lat_max)]
    return bbox, bool(has_multi)


def _prepare_batch(tb, geom_col, promote_multi, geom_type_box, vertex_err=False):
    """Decode one Stage-3 batch's geometry and attach the hidden per-row
    columns the row-group-boundary decision needs: `_bytes` (raw coordinate
    byte volume), `_ext` (quantized bbox extent, for the manifest's
    `max_extent` - matches `io/geometry.py`'s `GeoArrowGeometry.feature_stats`),
    and `_h` (hilbert, carried through only to seed each row group's manifest
    entry).

    Returns a table with the column set the writer expects (every source
    attribute except the raw geometry column, plus the decoded `geometry`)
    plus those three hidden columns and the sort's own `_lv` level, all four
    dropped again in `_write_geometry_stream.flush` right before
    `write_table` - where `_lv` is instead renamed to `lod_level`, in place, when
    the caller asked for the column.

    `vertex_err=True` additionally appends `vertex_err` BEFORE `geometry`, from
    THIS batch's already-decoded nested array (`GeoArrowGeometry.vertex_err`) -
    never by decoding the batch's WKB a second time, and never by re-deriving
    rings from the flat coordinates. Position matters as much as content: the
    manifest's `vertex_err` byte range assumes the column sits immediately
    before `geometry` (docs/FORMAT.md's "vertex_err" section), so this is where
    it must land.
    """
    wkb = np.asarray(tb.column(geom_col).to_pylist(), dtype=object)
    geom = GeoArrowGeometry.from_wkb(wkb, promote_multi)
    geom_type = geom.geom_type
    if geom_type_box.get("t") is None:
        geom_type_box["t"] = geom_type
    elif geom_type_box["t"] != geom_type:
        raise ValueError(
            f"batch decoded as geometry type {geom_type!r}, but an earlier batch in "
            f"the same stream decoded as {geom_type_box['t']!r}; a GeoParquet "
            "geometry column must be one consistent type end to end"
        )

    counts = geom.counts
    # extents() skips the Hilbert index feature_stats() computes: `_h` below comes
    # from the sidecar's precomputed `hilbert` column, so computing it again per
    # batch is work nothing reads.
    ext = geom.extents()

    attrs = tb.drop_columns([geom_col, "feature_index", "hilbert"])
    cap = None
    if STROKE_CODE_COLUMN in attrs.column_names:
        cap = attrs.column(STROKE_CODE_COLUMN).to_numpy(zero_copy_only=False)
        attrs = attrs.drop_columns([STROKE_CODE_COLUMN])
    if vertex_err:
        verr = geom.vertex_err()
        if cap is not None:
            verr = _cap_vertex_err(verr, cap)
        attrs = attrs.append_column(VERTEX_ERR_COLUMN, verr)
    return (attrs.append_column("geometry", geom.array)
                 .append_column("_bytes", pa.array(counts.astype(np.int64) * 16,
                                                    type=pa.int64()))
                 .append_column("_ext", pa.array(ext.astype(np.int64)))
                 .append_column("_h", tb.column("hilbert")))


def _cap_vertex_err(verr, cap):
    """`min(vertex_err, cap)` per feature: no vertex of a stroke is more important than the
    stroke itself, so one threshold that hides the stroke drops all of its vertices."""
    if isinstance(verr, pa.ChunkedArray):
        verr = verr.combine_chunks()
    offsets = verr.offsets.to_numpy()
    values = verr.values.to_numpy(zero_copy_only=False)
    per_vertex = np.repeat(np.asarray(cap, dtype=np.uint8), np.diff(offsets))
    capped = np.minimum(values[offsets[0]:offsets[-1]], per_vertex)
    # `type=` keeps the column's exact list type (non-null uint8 elements): rebuilt without
    # it, the Parquet leaf turns optional and no longer matches what readers expect.
    return type(verr).from_arrays(pa.array(offsets - offsets[0], type=verr.offsets.type),
                                  pa.array(capped, type=pa.uint8()), type=verr.type)


def _write_geometry_stream(batches, geom_col, out_parquet, out_manifest, *,
                           row_group_size, target_bytes, promote_multi, bbox, n_layers,
                           level_bytes=None, level_ratio=Ladder.DEFAULT_LEVEL_RATIO,
                           encoding="geoarrow", lod_column=False, vertex_err=False,
                           attribute_offsets=None, level_codes=None):
    """Stage 4 proper: consume Stage 3's `(lod_level, hilbert)`-sorted
    `RecordBatch`es and write the GeoParquet geometry artifact plus its
    manifest - byte-bounded row groups, never straddling an LOD level.

    Manifest assembly uses the same `column_spans`/`make_layer` machinery and
    `FieldSet.for_artifact(extent=True)` (for `max_extent`) as the point pipeline's
    writer, and the same pyarrow write options (`WKB_WRITE_OPTS`, no BYTE_STREAM_SPLIT -
    measured byte-identical with and without on nested geometry). What is specific
    to this streaming writer is entirely how row groups are decided, not what a row
    group looks like once decided.

    `encoding="wkb"` converts each flushed chunk's nested `geometry` column to
    flat binary WKB via `GeoArrowGeometry.wkb_storage` right before writing -
    everything upstream (row-group boundary decisions, stats) still runs over
    the nested storage.

    `level_bytes`/`level_ratio` are recorded in the header and nothing else -
    the ladder they describe was already cut in Stage 2.

    `vertex_err=True` carries the per-vertex error column through from
    `_prepare_batch` (which computes it per batch, from that batch's decoded
    geometry) and records each row group's chunk length as `byte_length_verr` -
    see `io/writer.py`'s `_verr_length` for why no offset is stored.

    `level_codes` comes from the stroke selector: each level's `[min, max]` stroke code.
    With `vertex_err` on, it is written to the header together with
    `vertex_err.feature_cap`, which tells a reader every feature's codes are capped at its
    stroke's importance (docs/FORMAT.md's "`vertex_err`").
    """
    writer = None
    groups = []       # (level, hilbert_first, hilbert_last, row_start, row_count, max_extent)
    written = 0
    geom_type_box = {}
    buf = []

    def flush(chunk):
        nonlocal written, writer
        lv = chunk.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
        hh = chunk.column("_h").to_numpy(zero_copy_only=False)
        ee = chunk.column("_ext").to_numpy(zero_copy_only=False)
        if lod_column:
            # Renamed in place rather than dropped and re-appended: `_lv` already
            # sits where `lod_level` belongs (after the passthrough attributes,
            # before `geometry`), so renaming keeps the column order fixed.
            out = chunk.rename_columns([LOD_COLUMN if n == LEVEL_COLUMN else n
                                        for n in chunk.column_names])
            out = out.drop_columns(["_bytes", "_ext", "_h"])
        else:
            out = chunk.drop_columns(["_bytes", "_ext", "_h", LEVEL_COLUMN])
        gt = geom_type_box["t"]
        if encoding == "wkb":
            geom_arr = out.column("geometry")
            if isinstance(geom_arr, pa.ChunkedArray):
                geom_arr = geom_arr.combine_chunks()
            wkb_storage = GeoArrowGeometry(geom_arr, gt).wkb_storage()
            out = out.drop_columns(["geometry"]).append_column("geometry", wkb_storage)
        geo_encoding = "WKB" if encoding == "wkb" else gt.lower()
        out = out.replace_schema_metadata(
            {"geo": json.dumps(geo_metadata(bbox, encoding=geo_encoding, geometry_types=[gt]))})
        if writer is None:
            writer = pq.ParquetWriter(out_parquet, out.schema, **WKB_WRITE_OPTS)
        writer.write_table(out, row_group_size=len(out))
        groups.append((int(lv[0]), int(hh[0]), int(hh[-1]), written, len(out), int(ee.max())))
        written += len(out)

    for batch in batches:
        tb = pa.Table.from_batches([batch])
        if tb.num_rows == 0:
            continue
        prepared = _prepare_batch(tb, geom_col, promote_multi, geom_type_box,
                                   vertex_err=vertex_err)
        buf.append(prepared)
        merged = pa.concat_tables(buf) if len(buf) > 1 else buf[0]
        while True:
            lv = merged.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
            byt = merged.column("_bytes").to_numpy(zero_copy_only=False)
            take = _find_take(lv, byt, row_group_size, target_bytes, final=False)
            if take is None:
                buf = [merged]
                break
            flush(merged.slice(0, take))
            merged = merged.slice(take)
            if merged.num_rows == 0:
                buf = []
                break
            buf = [merged]

    if buf:
        merged = pa.concat_tables(buf) if len(buf) > 1 else buf[0]
        while merged.num_rows:
            lv = merged.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
            byt = merged.column("_bytes").to_numpy(zero_copy_only=False)
            take = _find_take(lv, byt, row_group_size, target_bytes, final=True)
            flush(merged.slice(0, take))
            merged = merged.slice(take)

    if writer is None:
        raise ValueError("no rows to write: the input stream was empty")
    writer.close()
    geom_type = geom_type_box["t"]

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(groups), (
        f"writer emitted {md.num_row_groups} row groups, tracked {len(groups)}")
    sp = ArtifactSpans(out_parquet, md, encoding, attribute_offsets, vertex_err=vertex_err)

    layers = []
    for L in range(n_layers):
        idxs = [i for i, g in enumerate(groups) if g[0] == L]
        if not idxs:
            continue
        starts, rs, spans, rc, mx, vl = [], [], [], [], [], []
        attr_spans = [[] for _ in sp.attr_names]
        for i in idxs:
            _, h0, _h1, row_start, count, ext_max = groups[i]
            starts.append(h0)
            rs.append(row_start)
            spans.append(sp.span(i))
            if vertex_err:
                vl.append(sp.verr(i, spans[-1]))
            for k, one in enumerate(sp.attrs(i)):
                attr_spans[k].append(one)
            rc.append(count)
            mx.append(ext_max)
        starts.append(groups[idxs[-1]][2] + 1)
        layers.append(make_layer(starts, rs, spans=spans, row_counts=rc, max_extent=mx,
                                  byte_length_verr=vl if vertex_err else None,
                                  attribute_spans=attr_spans))

    # The count of rows actually covered by a manifest layer, i.e. every group
    # EXCEPT the NULL_LEVEL tail - not just `written` (every row, renderable or
    # not).
    n_good = sum(count for (lv, _h0, _h1, _row_start, count, _ext_max) in groups
                if lv != NULL_LEVEL)

    header = {
        "kind": "geometry", "version": "0.2", "order": ORDER,
        "row_group_size": row_group_size, "target_bytes": target_bytes,
        "level_bytes": level_bytes, "level_ratio": level_ratio,
        "rows": written, "features": written, "renderable_features": n_good,
        "parquet": os.path.basename(out_parquet),
        "encoding": encoding,
        # Present only when the column is.
        **({"lod_column": True} if lod_column else {}),
        **({VERTEX_ERR_COLUMN: VERTEX_ERR_HEADER} if vertex_err else {}),
        **({VERTEX_ERR_COLUMN: {**VERTEX_ERR_HEADER, "feature_cap": True},
            "level_codes": level_codes} if vertex_err and level_codes is not None else {}),
        **sp.attribute_header(),
        **sp.footer_free_header(bbox, [geom_type],
                             WKB_WRITE_OPTS["compression"]),
    }
    manifest_bytes = Manifest(header=header, layers=layers).write(
        out_manifest,
        fields=FieldSet.for_artifact(extent=True, vertex_err=vertex_err,
                                     attributes=len(sp.attr_names)))

    geom_bytes = sp.geometry_bytes()
    return {
        "rows": written, "features": written, "renderable_features": n_good,
        "layers": len(layers), "row_groups": md.num_row_groups,
        "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": manifest_bytes,
        "geom_bytes_per_feature": geom_bytes / max(1, written),
    }


class FeatureBuilder(ArtifactBuilder):
    """Stages 1-4 wired together: the cheap sidecar, level/hilbert assignment,
    the spilling sort, and finally the byte-bounded-row-group write - the
    build entry point for a line/polygon GeoParquet source.

    `src` may be a path or an already-open `GeoParquetReader`; a path is
    wrapped in a reader that is opened and closed here, and a passed-in
    reader is left open for the caller (`pipeline.VertexPipeline` shares one
    reader across the whole build this way - the footer, the geometry-column
    resolution, and the sidecar's connection are all read once, not once per
    stage).

    `threads`/`sidecar_memory_limit` do not always govern the SAME connection:
    they configure the reader's connection only when `src` is a path and this
    function builds the reader itself. When `src` is already a reader, its
    connection was built at CONSTRUCTION time with whatever `threads`/
    `memory_limit` its caller gave it then, and that wins for `reader.sidecar()`'s
    scan no matter what is passed here - `pipeline.VertexPipeline` always
    passes the two through consistently, but a caller that builds its own
    reader with one config and then calls this function with another would see
    the split. `threads`/`sidecar_memory_limit` DO always govern
    `_geometry_summary`'s own connection, which this function opens itself
    regardless of `src`'s type; `sort_memory_limit` likewise always governs
    `stream_sorted`'s own connection.

    `encoding="wkb"` writes a flat binary `geometry` leaf instead of the
    nested GeoArrow struct - see `_write_geometry_stream`.
    """

    def __init__(self, out_parquet, out_manifest, *, selector=None,
                 geometry_column=None, class_column=None, n_levels=4, ratio=4,
                 targets=None, class_order=None,
                 level_bytes=Ladder.DEFAULT_LEVEL_BYTES,
                 level_ratio=Ladder.DEFAULT_LEVEL_RATIO,
                 oversize_span=DEFAULT_OVERSIZE_SPAN, row_group_size=10_000,
                 target_bytes=DEFAULT_TARGET_BYTES, threads=10,
                 sidecar_memory_limit="24GB", sort_memory_limit="8GB",
                 temp_directory=None, batch_size=100_000, encoding="geoarrow",
                 lod_column=False, vertex_err=False, attribute_offsets=None):
        super().__init__(out_parquet, out_manifest, encoding=encoding,
                         row_group_size=row_group_size, lod_column=lod_column,
                         attribute_offsets=attribute_offsets, threads=threads)
        #: Which ranking `lod.FeatureSelector.for_name` builds - see
        #: `lod.feature_selector.SELECTOR_NAMES`. `None` picks by geometry family.
        self.selector = selector
        self.geometry_column = geometry_column
        self.class_column = class_column
        self.n_levels = n_levels
        self.ratio = ratio
        self.targets = targets
        self.class_order = class_order
        self.level_bytes = level_bytes
        self.level_ratio = level_ratio
        self.oversize_span = oversize_span
        self.target_bytes = target_bytes
        #: The two scans have separate budgets: the Stage-1 sidecar is one pass over
        #: every feature, the Stage-3 sort spills.
        self.sidecar_memory_limit = sidecar_memory_limit
        self.sort_memory_limit = sort_memory_limit
        self.temp_directory = temp_directory
        self.batch_size = batch_size
        #: Opt-in per-vertex Douglas-Peucker importance column.
        self.vertex_err = vertex_err

    def build(self, src):
        """Write the artifact from a GeoParquet source (path or `GeoParquetReader`)."""
        out_parquet, out_manifest = self.out_parquet, self.out_manifest
        selector, geometry_column = self.selector, self.geometry_column
        class_column, n_levels, ratio = self.class_column, self.n_levels, self.ratio
        targets, class_order = self.targets, self.class_order
        level_bytes, level_ratio = self.level_bytes, self.level_ratio
        oversize_span, row_group_size = self.oversize_span, self.row_group_size
        target_bytes, threads = self.target_bytes, self.threads
        sidecar_memory_limit = self.sidecar_memory_limit
        sort_memory_limit, temp_directory = self.sort_memory_limit, self.temp_directory
        batch_size, encoding = self.batch_size, self.encoding
        lod_column, vertex_err = self.lod_column, self.vertex_err
        attribute_offsets = self.attribute_offsets

        if encoding not in VALID_ENCODINGS:
            raise ValueError(f"encoding must be one of {VALID_ENCODINGS!r}, got {encoding!r}")

        reader = src if isinstance(src, GeoParquetReader) else GeoParquetReader(
            src, geometry_column=geometry_column, threads=threads,
            memory_limit=sidecar_memory_limit)
        try:
            src_names = reader.schema.names
            check_lod_column_free(src_names, lod_column)
            check_vertex_err_free(src_names, vertex_err)
            if selector is None:
                selector = default_selector(reader.geom_type)

            lut = assign_levels(selector=selector,
                                class_column=class_column, n_levels=n_levels, ratio=ratio,
                                targets=targets, class_order=class_order,
                                level_bytes=level_bytes, level_ratio=level_ratio,
                                oversize_span=oversize_span, threads=threads,
                                memory_limit=sidecar_memory_limit,
                                sidecar=reader.sidecar(selector=selector, class_column=class_column))
            # NULL_LEVEL (255) rows are excluded from this max: taking it over ALL
            # rows would otherwise read n_layers as 256 the moment any feature is
            # unrenderable.
            lut_levels = np.asarray(lut.column("lod_level").to_pylist(), dtype=np.int64)
            real_levels = lut_levels[lut_levels != NULL_LEVEL]
            n_layers = int(real_levels.max()) + 1 if len(real_levels) else 0

            geom_col = reader.geometry_column
            bbox, has_multi = _geometry_summary(reader.path, geom_col, threads, sidecar_memory_limit)

            batches = stream_sorted(reader.path, lut, geometry_column=geometry_column,
                                    batch_size=batch_size, threads=threads,
                                    memory_limit=sort_memory_limit,
                                    temp_directory=temp_directory)

            return _write_geometry_stream(batches, geom_col, out_parquet, out_manifest,
                                          row_group_size=row_group_size, target_bytes=target_bytes,
                                          promote_multi=has_multi, bbox=bbox, n_layers=n_layers,
                                          level_bytes=level_bytes, level_ratio=level_ratio,
                                          encoding=encoding, lod_column=lod_column,
                                          vertex_err=vertex_err,
                                          attribute_offsets=attribute_offsets,
                                          level_codes=_level_codes_of(lut))
        finally:
            if reader is not src:
                reader.close()
