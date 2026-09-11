"""Stages 2-3 of the streaming vertex build path: assign LOD levels and Hilbert
order over `io/sidecar.py`'s cheap Stage 1 metadata, then join that assignment
back to the source and stream it out sorted by `(lod_level, hilbert)` via
DuckDB's spilling external sort.

Stage 1 (already built, `io/sidecar.py`'s `feature_metadata`) produces one small
row per feature - `feature_index`, `lod_input`, `cx`, `cy`, `ext`, `renderable`,
`npoints` (and `length` for the class selector) - without
decoding geometry. `cx`/`cy` are ALREADY the quantized bounding-box center (see
that module's docstring for why it must be bbox center, not a true centroid,
and why the arithmetic order matters for bit-exact agreement with
`build/vertex.py`'s in-memory path) and `ext` is already the quantized bbox
extent `build/vertex.py`'s `oversize_span` rule needs - both come from the same
one DuckDB bbox-corner scan, so this module runs no DuckDB pass of its own.

Stage 2 (`assign_levels`) Hilbert-indexes `cx`/`cy` directly (no further
quantization - Stage 1 already did that) and ranks `lod_input` into levels via
`lod.feature.levels_by_area_bytes`/`levels_by_class_bytes` - the byte-capped
ladder, cutting at cumulative `npoints * 16` against `level_bytes * ratio**L`
(`levels_by_area`/`levels_by_class` and their count targets when
`level_bytes=None`) - then applies `oversize_span`
(`build/vertex.py`'s rule that forces a pathologically large feature to level 0
regardless of its byte rank) from Stage 1's `ext` column - all over those small
arrays, never geometry. The ladder inputs are the reason Stage 1 carries
`npoints`/`length` at all.

Stage 3 (`stream_sorted`) registers Stage 2's level/hilbert lookup as a small
Arrow table (`con.register`), joins it to the source on `feature_index` (same
`row_number() OVER () - 1` derivation Stage 1 uses, so both sides agree), and
streams `ORDER BY (lod_level, hilbert)` out via `to_arrow_reader(batch_size)` -
never `fetch_record_batch`, deprecated in duckdb 1.5.5. Sort order is monotone
across batch boundaries (verified on 300,000 real LA buildings, 6 batches): a
consumer can rely on level blocks never being interleaved between batches.

This module never decodes WKB and does not replace the geoarrow decode path a
later stage uses for the actual coordinates (geoarrow measured 1.5x faster than
DuckDB for that - see `io/prepare.py`) - DuckDB's job here is scanning and its
spilling sort, not decoding.
"""
import json
import os

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..build.vertex import (WRITE_OPTS as _VERTEX_WRITE_OPTS, _GEOM_TYPES,
                            _VALID_ENCODINGS, _feature_stats, _flatten_with_counts,
                            _wkb_storage, vertex_err_array)
from ..build.rowgroup import DEFAULT_TARGET_BYTES, find_take as _find_take
from ..core.hilbert import ORDER, xy_to_hilbert
from ..io.sidecar import _detect_geometry_column, feature_metadata
from ..io.sources import connect
from ..io.footer import geometry_leaf_paths
from ..io.writer import (LOD_COLUMN, NULL_LEVEL, VERTEX_ERR_COLUMN,
                          VERTEX_ERR_HEADER, check_lod_column_free,
                          check_vertex_err_free, column_span_single, column_spans,
                          attribute_schema, attribute_span,
                          eligible_attribute_columns, footer_free_header,
                          geo_metadata, make_layer, resolve_leaf_index, verr_length)
from ..lod.feature import (DEFAULT_LEVEL_BYTES, DEFAULT_LEVEL_RATIO, levels_by_area,
                            levels_by_area_bytes, levels_by_class, levels_by_class_bytes)
from ..manifest.format import (_DILATED_FIELDS_02, _DILATED_FIELDS_02_VERR,
                                Manifest, attr_field_names, write_manifest)

#: Same default as `build/vertex.py`'s `build_geometry`/`VertexConfig.oversize_span`.
DEFAULT_OVERSIZE_SPAN = 2**31 // 64

#: The sort's level column, hidden from the output alongside `_h`/`_ext`/`_bytes`
#: (see `_prepare_batch`). Deliberately NOT called `lod_level`: with
#: `lod_column=False` a source column of that name is a legal passthrough
#: attribute, and aliasing the LUT's level to the same name would leave the join's
#: projection with two `lod_level` columns.
_LEVEL = "_lv"

def assign_levels(src, *, selector="area", geometry_column=None, class_column=None,
                   sidecar=None, n_levels=4, ratio=4, targets=None, class_order=None,
                   level_bytes=DEFAULT_LEVEL_BYTES, level_ratio=DEFAULT_LEVEL_RATIO,
                   oversize_span=DEFAULT_OVERSIZE_SPAN, threads=10, memory_limit="24GB"):
    """Stage 2: one row per feature - `feature_index`, `lod_level` (uint8),
    `hilbert` (int64) - assigned entirely from Stage 1's small sidecar arrays.

    `sidecar` lets a caller reuse an already-computed `feature_metadata` table
    (e.g. to avoid scanning the source twice); by default this calls it itself.

    `level_bytes` (default 2 MiB) cuts the ladder at cumulative geometry-byte
    budgets - `lod.feature.levels_by_area_bytes`/`levels_by_class_bytes` over the
    sidecar's `npoints` (and `length`, for the class selector) - and MUST match
    what `pipeline.VertexPipeline` passes the in-memory path: both paths cut the
    same ladder or the byte-identity guarantee breaks.

    `level_bytes=None` restores the count ladder: `selector="area"` then comes
    from `lod.feature.levels_by_area` over the sidecar's `lod_input` (ST_Area)
    against `targets`/`ratio`, `selector="class"` from
    `lod.feature.levels_by_class`. `class_order` is required either way (there is
    no default taxonomy, matching `VertexConfig.class_order`).

    `oversize_span` reproduces `build/vertex.py`'s rule exactly (see module
    docstring): any feature whose quantized bounding-box extent exceeds it is
    forced to level 0, regardless of its byte/area/class rank.
    """
    if selector not in ("area", "class"):
        raise ValueError(f"unknown selector {selector!r}; expected 'area' or 'class'")

    if sidecar is None:
        sidecar = feature_metadata(src, selector=selector, geometry_column=geometry_column,
                                    class_column=class_column, threads=threads,
                                    memory_limit=memory_limit)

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
    if level_bytes:
        npoints = np.asarray(sidecar.column("npoints").to_pylist(), dtype=np.int64)
        renderable_for_ladder = np.asarray(
            sidecar.column("renderable").to_pylist(), dtype=bool)

    if selector == "area":
        lod_input = np.asarray(sidecar.column("lod_input").to_pylist(), dtype=np.float64)
        if level_bytes:
            level = levels_by_area_bytes(lod_input, npoints, level_bytes=level_bytes,
                                          n_levels=n_levels, ratio=level_ratio,
                                          renderable=renderable_for_ladder)
        else:
            level = levels_by_area(lod_input, targets=targets, n_levels=n_levels,
                                    ratio=ratio)
    else:
        if class_order is None:
            raise ValueError(
                "selector='class' requires class_order: pass the class names in "
                "priority order, coarsest first. There is no default taxonomy."
            )
        classes = sidecar.column("lod_input").to_pylist()
        if level_bytes:
            lengths = np.asarray(sidecar.column("length").to_pylist(), dtype=np.float64)
            level = levels_by_class_bytes(classes, list(class_order), npoints,
                                           lengths=lengths, level_bytes=level_bytes,
                                           n_levels=n_levels, ratio=level_ratio,
                                           renderable=renderable_for_ladder)
        else:
            level = levels_by_class(classes, list(class_order), n_levels)

    # ext is also already computed by feature_metadata, from the same bbox-corner
    # scan as cx/cy - no second DuckDB pass needed here.
    ext = np.asarray(sidecar.column("ext").to_pylist(), dtype=np.int64)
    level = np.asarray(level, dtype=np.uint8).copy()
    level[ext > oversize_span] = 0

    # Mirrors build/vertex.py's `_write_geometry_artifact` exactly, and in the
    # same order: `level[~keep] = NULL_LEVEL` there ALWAYS wins over the
    # oversize_span override (a degenerate feature is never force-promoted to
    # level 0 just because its dead bbox extent happens to look huge), so this
    # must run AFTER the oversize_span line above, not before. `renderable`
    # comes straight from the sidecar (io/sidecar.py's `feature_metadata`),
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

    return pa.table({
        "feature_index": pa.array(feature_index, type=pa.int64()),
        "lod_level": pa.array(level, type=pa.uint8()),
        "hilbert": pa.array(hilbert, type=pa.int64()),
    })


def stream_sorted(src, lut, *, geometry_column=None, batch_size=100_000,
                   threads=10, memory_limit="8GB", temp_directory=None):
    """Stage 3: the spilling external sort, streamed out as `pyarrow.RecordBatch`es.

    `lut` is Stage 2's output (`assign_levels`'s return value) - `feature_index`,
    `lod_level`, `hilbert`. Registered as an Arrow table and joined back to `src`
    on `feature_index`, derived on the source side the same way Stage 1 does
    (`row_number() OVER () - 1`), so both sides agree on identity. The joined
    level arrives as `_lv`, not `lod_level`: see this module's `_LEVEL` - a source
    column named `lod_level` is a passthrough attribute and must not be shadowed.

    Rows are streamed `ORDER BY (lod_level, hilbert, feature_index)` via
    `to_arrow_reader` - NOT `fetch_record_batch`, which is deprecated in duckdb
    1.5.5. Sort order is monotone across batch boundaries (verified on 300,000
    real LA buildings, 6 batches): level blocks are never interleaved between
    batches.

    The trailing `feature_index` key is a deterministic tie-break for rows that
    share the same `(lod_level, hilbert)` - plain SQL `ORDER BY` does not
    guarantee a stable order for ties, but `build/vertex.py`'s in-memory path
    sorts via `np.lexsort((h, level))`, which IS stable, so ties there fall
    back to original file order. This matters most for every NULL_LEVEL row
    (Stage 2 sets `hilbert=-1` for all of them - see `assign_levels`): without
    this tie-break, DuckDB could interleave them in an order that agrees on
    content but not on BYTES with the in-memory path's output.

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
    query = f"""
        SELECT s.*, lut.lod_level AS _lv, lut.hilbert AS hilbert
        FROM (SELECT row_number() OVER () - 1 AS feature_index, *
              FROM read_parquet('{src_str}')) AS s
        JOIN lut ON s.feature_index = lut.feature_index
        ORDER BY lut.lod_level, lut.hilbert, s.feature_index
    """
    reader = con.execute(query).to_arrow_reader(batch_size)
    for batch in reader:
        yield batch


def spilling_sort(src, *, selector="area", geometry_column=None, class_column=None,
                   n_levels=4, ratio=4, targets=None, class_order=None,
                   level_bytes=DEFAULT_LEVEL_BYTES, level_ratio=DEFAULT_LEVEL_RATIO,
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
# geometry bytes reach `target_bytes`, whichever comes first - and, exactly as
# `build/vertex.py`'s in-memory path does, a row group never straddles an LOD
# level; a level boundary always forces a close too.
#
# Geometry bytes means raw coordinate volume, 16 B/vertex (two float64 x/y),
# not compressed page size - compressed size isn't known until after a row
# group is written, too late to use as the closing decision, and 16 B/vertex
# is exactly `target_bytes`'s own unit (262144 = 16384 vertices).
# ---------------------------------------------------------------------------


def _decode_geometry_batch(wkb, promote_multi):
    """Decode one batch's WKB to its native nested GeoArrow array, mirroring
    `build/vertex.py`'s `_geoarrow_geometry` - but with `promote_multi` forced
    consistently the same way for every batch of one file (see
    `_geometry_summary`), so a batch boundary can never split what should be
    one homogeneous decode into two different Parquet schemas: a batch that
    happens to contain only single-part features must still decode to the
    same GeoArrow type (e.g. MultiPolygon) as one that doesn't, whenever ANY
    feature anywhere in the file is a multi-part one - exactly what decoding
    the whole file as a single WKB array (`build/vertex.py`'s approach) would
    produce automatically by seeing every feature at once.
    """
    arr = pa.array(np.asarray(wkb, dtype=object), type=pa.large_binary())
    if isinstance(arr, pa.ChunkedArray):
        arr = arr.combine_chunks()
    wkb_type = ga.large_wkb() if pa.types.is_large_binary(arr.type) else ga.wkb()
    nat = ga.as_geoarrow(wkb_type.wrap_array(arr), promote_multi=promote_multi)
    ext_name = nat.type.extension_name
    if ext_name not in _GEOM_TYPES:
        raise ValueError(f"unsupported geometry type {ext_name!r}")
    storage = nat.storage if hasattr(nat, "storage") else nat
    return storage, _GEOM_TYPES[ext_name]


def _geometry_summary(src, geom_col, threads, memory_limit):
    """One combined DuckDB pass over the whole file: the bbox (for `geo` file
    metadata - unknown until every batch is seen, so it must be precomputed
    rather than accumulated, since a `pq.ParquetWriter`'s schema, metadata
    included, is fixed at construction) and whether ANY feature is a
    Multi*/GeometryCollection type (see `_decode_geometry_batch`).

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
    `max_extent` - matches `build/vertex.py`'s `_feature_stats`), and `_h`
    (hilbert, carried through only to seed each row group's manifest entry).

    Returns a table with the same column SET `build/vertex.py` writes (every
    source attribute except the raw geometry column, plus the decoded
    `geometry`) plus those three hidden columns and the sort's own `_lv` level,
    all four dropped again in `_write_geometry_stream.flush` right before
    `write_table` - where `_lv` is instead renamed to `lod_level`, in place, when
    the caller asked for the column.

    `vertex_err=True` additionally appends `vertex_err` BEFORE `geometry`, from
    THIS batch's already-decoded nested array (`build.vertex.vertex_err_array`) -
    never by decoding the batch's WKB a second time, and never by re-deriving
    rings from the flat coordinates. Position matters as much as content: the
    in-memory path appends the same column in the same place, and the two must
    agree on column order to write the same bytes.
    """
    wkb = np.asarray(tb.column(geom_col).to_pylist(), dtype=object)
    geometry, geom_type = _decode_geometry_batch(wkb, promote_multi)
    if geom_type_box.get("t") is None:
        geom_type_box["t"] = geom_type
    elif geom_type_box["t"] != geom_type:
        raise ValueError(
            f"batch decoded as geometry type {geom_type!r}, but an earlier batch in "
            f"the same stream decoded as {geom_type_box['t']!r}; a GeoParquet "
            "geometry column must be one consistent type end to end"
        )

    _, counts = _flatten_with_counts(geometry)
    _, ext, _keep, _lon, _lat, _finite = _feature_stats(geometry)

    attrs = tb.drop_columns([geom_col, "feature_index", "hilbert"])
    if vertex_err:
        attrs = attrs.append_column(
            VERTEX_ERR_COLUMN, vertex_err_array(geometry, geom_type))
    return (attrs.append_column("geometry", geometry)
                 .append_column("_bytes", pa.array(counts.astype(np.int64) * 16,
                                                    type=pa.int64()))
                 .append_column("_ext", pa.array(ext.astype(np.int64)))
                 .append_column("_h", tb.column("hilbert")))


def _write_geometry_stream(batches, geom_col, out_parquet, out_manifest, *,
                           row_group_size, target_bytes, promote_multi, bbox, n_layers,
                           level_bytes=None, level_ratio=DEFAULT_LEVEL_RATIO,
                           encoding="geoarrow", lod_column=False, vertex_err=False,
                           attribute_offsets=None):
    """Stage 4 proper: consume Stage 3's `(lod_level, hilbert)`-sorted
    `RecordBatch`es and write the GeoParquet geometry artifact plus its
    manifest - byte-bounded row groups, never straddling an LOD level.

    Mirrors `build/vertex.py`'s `_write_geometry_artifact` for the manifest
    assembly (`column_spans`/`make_layer`, `_DILATED_FIELDS_02` for `max_extent`)
    and pyarrow write options (`WRITE_OPTS`, no BYTE_STREAM_SPLIT - measured
    byte-identical with and without on nested geometry) - the difference is
    entirely in how row groups are decided, not in what a row group looks
    like once decided.

    `encoding="wkb"` converts each flushed chunk's nested `geometry` column to
    flat binary WKB via `build.vertex._wkb_storage` right before writing -
    everything upstream (row-group boundary decisions, stats) still runs over
    the nested storage, exactly as `_write_geometry_artifact` does.

    `level_bytes`/`level_ratio` are recorded in the header and nothing else -
    the ladder they describe was already cut in Stage 2. Same as
    `_write_geometry_artifact`.

    `vertex_err=True` carries the per-vertex error column through from
    `_prepare_batch` (which computes it per batch, from that batch's decoded
    geometry) and records each row group's chunk length as `byte_length_verr` -
    see `io/writer.py`'s `verr_length` for why no offset is stored.
    """
    writer = None
    groups = []       # (level, hilbert_first, hilbert_last, row_start, row_count, max_extent)
    written = 0
    geom_type_box = {}
    buf = []

    def flush(chunk):
        nonlocal written, writer
        lv = chunk.column(_LEVEL).to_numpy(zero_copy_only=False)
        hh = chunk.column("_h").to_numpy(zero_copy_only=False)
        ee = chunk.column("_ext").to_numpy(zero_copy_only=False)
        if lod_column:
            # Renamed in place rather than dropped and re-appended: `_lv` already
            # sits where `build/vertex.py` appends `lod_level` (after the
            # passthrough attributes, before `geometry`), and the two paths must
            # agree on column order to write the same bytes.
            out = chunk.rename_columns([LOD_COLUMN if n == _LEVEL else n
                                        for n in chunk.column_names])
            out = out.drop_columns(["_bytes", "_ext", "_h"])
        else:
            out = chunk.drop_columns(["_bytes", "_ext", "_h", _LEVEL])
        gt = geom_type_box["t"]
        if encoding == "wkb":
            geom_arr = out.column("geometry")
            if isinstance(geom_arr, pa.ChunkedArray):
                geom_arr = geom_arr.combine_chunks()
            wkb_storage = _wkb_storage(geom_arr, gt)
            out = out.drop_columns(["geometry"]).append_column("geometry", wkb_storage)
        geo_encoding = "WKB" if encoding == "wkb" else gt.lower()
        out = out.replace_schema_metadata(
            {"geo": json.dumps(geo_metadata(bbox, encoding=geo_encoding, geometry_types=[gt]))})
        if writer is None:
            writer = pq.ParquetWriter(out_parquet, out.schema, **_VERTEX_WRITE_OPTS)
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
            lv = merged.column(_LEVEL).to_numpy(zero_copy_only=False)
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
            lv = merged.column(_LEVEL).to_numpy(zero_copy_only=False)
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
    # Full dotted leaf paths, not `md.schema.names.index("x")` - see
    # `build/vertex.py`'s counterpart for why that would prefer a passthrough
    # attribute column also named "x" over the real coordinate leaf.
    if encoding == "geoarrow":
        xpath, ypath = geometry_leaf_paths(out_parquet)
        xi = resolve_leaf_index(md, xpath)
        yi = resolve_leaf_index(md, ypath)
    else:
        gi = resolve_leaf_index(md, "geometry")
    if vertex_err:
        (vpath,) = geometry_leaf_paths(out_parquet, column=VERTEX_ERR_COLUMN)
        vi = resolve_leaf_index(md, vpath)

    # Addressed attribute columns, resolved from the WRITTEN file -- same rule as the
    # in-memory path in build/vertex.py.
    attr_names = eligible_attribute_columns(
        pq.ParquetFile(out_parquet).schema_arrow, geometry_column="geometry",
        requested=None if attribute_offsets is None else list(attribute_offsets))
    attr_indices = [resolve_leaf_index(md, n) for n in attr_names]

    layers = []
    for L in range(n_layers):
        idxs = [i for i, g in enumerate(groups) if g[0] == L]
        if not idxs:
            continue
        starts, rs, spans, rc, mx, vl = [], [], [], [], [], []
        attr_spans = [[] for _ in attr_indices]
        for i in idxs:
            _, h0, _h1, row_start, count, ext_max = groups[i]
            starts.append(h0)
            rs.append(row_start)
            if encoding == "geoarrow":
                spans.append(column_spans(md, i, xi, yi))
            else:
                spans.append(column_span_single(md, i, gi))
            if vertex_err:
                vl.append(verr_length(md, i, vi, spans[-1]))
            for k, ci in enumerate(attr_indices):
                attr_spans[k].append(attribute_span(md, i, ci))
            rc.append(count)
            mx.append(ext_max)
        starts.append(groups[idxs[-1]][2] + 1)
        layers.append(make_layer(starts, rs, spans=spans, row_counts=rc, max_extent=mx,
                                  byte_length_verr=vl if vertex_err else None,
                                  attribute_spans=attr_spans))

    # Matches build/vertex.py's n_good exactly: the count of rows actually
    # covered by a manifest layer, i.e. every group EXCEPT the NULL_LEVEL tail
    # - not just `written` (every row, renderable or not).
    n_good = sum(count for (lv, _h0, _h1, _row_start, count, _ext_max) in groups
                if lv != NULL_LEVEL)

    header = {
        "kind": "geometry", "version": "0.2", "order": ORDER,
        "row_group_size": row_group_size, "target_bytes": target_bytes,
        "level_bytes": level_bytes, "level_ratio": level_ratio,
        "rows": written, "features": written, "renderable_features": n_good,
        "parquet": os.path.basename(out_parquet),
        "encoding": encoding, "streaming": True,
        # Present only when the column is; see build/feature.py.
        **({"lod_column": True} if lod_column else {}),
        **({VERTEX_ERR_COLUMN: VERTEX_ERR_HEADER} if vertex_err else {}),
        **({"attributes": [{"name": n, "parquet_schema": attribute_schema(out_parquet, n)}
                           for n in attr_names]} if attr_names else {}),
        # Every key build/vertex.py writes plus `streaming: True`; the two paths
        # write byte-identical Parquet, so `parquet_schema` and `bbox` match too.
        **footer_free_header(out_parquet, bbox, [geom_type],
                             _VERTEX_WRITE_OPTS["compression"]),
    }
    manifest_bytes = write_manifest(
        Manifest(header=header, layers=layers), out_manifest,
        fields=((_DILATED_FIELDS_02_VERR if vertex_err else _DILATED_FIELDS_02)
                + attr_field_names(len(attr_names))))

    if encoding == "geoarrow":
        geom_bytes = sum(md.row_group(i).column(c).total_compressed_size
                         for i in range(md.num_row_groups) for c in (xi, yi))
    else:
        geom_bytes = sum(md.row_group(i).column(gi).total_compressed_size
                         for i in range(md.num_row_groups))
    return {
        "rows": written, "features": written, "renderable_features": n_good,
        "layers": len(layers), "row_groups": md.num_row_groups,
        "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": manifest_bytes,
        "geom_bytes_per_feature": geom_bytes / max(1, written),
    }


def build_geometry_streaming(src, out_parquet, out_manifest, *,
                             selector="area", geometry_column=None, class_column=None,
                             n_levels=4, ratio=4, targets=None, class_order=None,
                             level_bytes=DEFAULT_LEVEL_BYTES,
                             level_ratio=DEFAULT_LEVEL_RATIO,
                             oversize_span=DEFAULT_OVERSIZE_SPAN,
                             row_group_size=10_000, target_bytes=DEFAULT_TARGET_BYTES,
                             threads=10, sidecar_memory_limit="24GB",
                             sort_memory_limit="8GB", temp_directory=None,
                             batch_size=100_000, encoding="geoarrow", lod_column=False,
                             vertex_err=False, attribute_offsets=None):
    """Stages 1-4 wired together: the cheap sidecar, level/hilbert assignment,
    the spilling sort, and finally the byte-bounded-row-group write - the
    streaming counterpart to `build/vertex.py`'s `build_geometry`.

    `encoding="wkb"` writes a flat binary `geometry` leaf instead of the
    nested GeoArrow struct - see `_write_geometry_stream`.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")
    src_names = pq.ParquetFile(str(src)).schema_arrow.names
    check_lod_column_free(src_names, lod_column)
    check_vertex_err_free(src_names, vertex_err)

    lut = assign_levels(src, selector=selector, geometry_column=geometry_column,
                        class_column=class_column, n_levels=n_levels, ratio=ratio,
                        targets=targets, class_order=class_order,
                        level_bytes=level_bytes, level_ratio=level_ratio,
                        oversize_span=oversize_span, threads=threads,
                        memory_limit=sidecar_memory_limit)
    # NULL_LEVEL (255) rows are excluded here exactly as build/vertex.py's
    # `_write_geometry_artifact` excludes them from its own n_layers
    # computation (`level_sorted[:n_good].max()`) - taking the max over ALL
    # rows would otherwise read n_layers as 256 the moment any feature is
    # unrenderable.
    lut_levels = np.asarray(lut.column("lod_level").to_pylist(), dtype=np.int64)
    real_levels = lut_levels[lut_levels != NULL_LEVEL]
    n_layers = int(real_levels.max()) + 1 if len(real_levels) else 0

    geom_col = _detect_geometry_column(src, geometry_column)
    bbox, has_multi = _geometry_summary(src, geom_col, threads, sidecar_memory_limit)

    batches = stream_sorted(src, lut, geometry_column=geometry_column,
                            batch_size=batch_size, threads=threads,
                            memory_limit=sort_memory_limit,
                            temp_directory=temp_directory)

    return _write_geometry_stream(batches, geom_col, out_parquet, out_manifest,
                                  row_group_size=row_group_size, target_bytes=target_bytes,
                                  promote_multi=has_multi, bbox=bbox, n_layers=n_layers,
                                  level_bytes=level_bytes, level_ratio=level_ratio,
                                  encoding=encoding, lod_column=lod_column,
                                  vertex_err=vertex_err,
                                  attribute_offsets=attribute_offsets)
