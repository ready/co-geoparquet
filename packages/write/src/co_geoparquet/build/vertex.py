"""Write a GeoParquet geometry artifact: one row per feature, plus its manifest.

Lines and polygons cannot be chunked across rows the way vertex.py used to and stay
valid GeoParquet — the format has no way to say "these rows are one polygon at
increasing detail." So each feature is written whole, as a real GeoArrow geometry
column (`list<rings: list<vertices: struct<x, y>>>` for a polygon, `list<vertices:
struct<x, y>>` for a line), matching whatever geometry family the input actually
contains. Feature-level LOD is retained — `lod_level` still selects which features
render at a given zoom — only the *vertex*-level decimation is gone.

Sorted by (lod_level, hilbert(centroid)) and row-grouped uniformly per level, exactly
as build/feature.py does for points: same manifest, same `column_spans`/`make_layer`
machinery (Parquet flattens the nested geometry to leaf columns still named `x` and
`y`, reached by their full dotted path — `geometry.list.element.x` and deeper — via
`io/footer.py`'s `geometry_leaf_paths`), same null/unrenderable-row handling — a
feature is never dropped, only pushed to a NULL_LEVEL tail with no manifest layer,
one row per input feature either way.

`core/simplify.py` is used only by the opt-in `vertex_err` column (off by default,
`vertex_err=True`), which records each vertex's Douglas-Peucker importance beside
the geometry instead of acting on it — no vertex is ever dropped here. `lod/vertex.py`
(vertex-level chunking) is not used at all; it remains a tested, documented module
for possible future per-level simplification. BYTE_STREAM_SPLIT is not applied to the
geometry columns: measured
byte-identical with and without on nested geometry (RESULTS.md in the
geoparquet-tiling research repo), so it buys nothing here unlike for points.
"""
import json
import os

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..build.rowgroup import DEFAULT_TARGET_BYTES, plan_byte_bounded_row_groups
from ..core.hilbert import ORDER, xy_to_hilbert
from ..core.quantize import lonlat_to_xy
from ..core.simplify import VERR_INFINITE, quantize_errors, vertex_errors_ranges
from ..io.footer import geometry_leaf_paths
from ..io.writer import (LOD_COLUMN, NULL_LEVEL, VERTEX_ERR_COLUMN,
                          VERTEX_ERR_HEADER, check_lod_column_free,
                          check_vertex_err_free, column_span_single, column_spans,
                          attribute_schema, attribute_span,
                          eligible_attribute_columns, footer_free_header,
                          geo_metadata, make_layer, resolve_leaf_index, verr_length)
from ..lod.feature import DEFAULT_LEVEL_RATIO
from ..manifest.format import (_DILATED_FIELDS_02, _DILATED_FIELDS_02_VERR,
                                Manifest, attr_field_names, write_manifest)

WRITE_OPTS = dict(compression="zstd", use_dictionary=False, data_page_version="2.0")

_VALID_ENCODINGS = ("geoarrow", "wkb")

# GeoArrow extension name -> (GeoParquet geometry_types entry, covering encoding name).
_GEOM_TYPES = {
    "geoarrow.point": "Point",
    "geoarrow.linestring": "LineString",
    "geoarrow.polygon": "Polygon",
    "geoarrow.multipoint": "MultiPoint",
    "geoarrow.multilinestring": "MultiLineString",
    "geoarrow.multipolygon": "MultiPolygon",
}

# GeoParquet type name -> the geoarrow-pyarrow constructor that re-attaches the
# matching extension type to a bare nested storage array, so it can be handed to
# `ga.as_wkb`. Inverse of `_GEOM_TYPES`.
_GEOM_CTORS = {
    "Point": ga.point,
    "LineString": ga.linestring,
    "Polygon": ga.polygon,
    "MultiPoint": ga.multipoint,
    "MultiLineString": ga.multilinestring,
    "MultiPolygon": ga.multipolygon,
}


def _wkb_storage(nested_storage, geom_type):
    """Convert a nested GeoArrow storage array (as `_geoarrow_geometry`/
    `vertex_stream._decode_geometry_batch` return it, extension type already
    stripped) back into a flat binary WKB `geometry` leaf.

    Same conversion `build/feature.py` does for points
    (`ga.point().wrap_array(...)` then `ga.as_wkb(...)`), generalised to
    whichever of the six GeoParquet geometry families `geom_type` names -
    including depth-3 MultiPolygon, which real building footprints are.
    """
    if geom_type not in _GEOM_CTORS:
        raise ValueError(f"unsupported geometry type {geom_type!r} for WKB output")
    native = _GEOM_CTORS[geom_type]().wrap_array(nested_storage)
    wkb_arr = ga.as_wkb(native)
    return wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr


def _geoarrow_geometry(wkb):
    """Decode WKB to its native nested GeoArrow array, plus its GeoParquet type name.

    Unlike `io/prepare.py`'s `_coords_and_counts`, this keeps the full ring/part
    nesting intact — it IS the column we write, not an input to further flattening.
    """
    arr = pa.array(np.asarray(wkb, dtype=object), type=pa.large_binary())
    if isinstance(arr, pa.ChunkedArray):
        arr = arr.combine_chunks()
    wkb_type = ga.large_wkb() if pa.types.is_large_binary(arr.type) else ga.wkb()
    nat = ga.as_geoarrow(wkb_type.wrap_array(arr))
    ext_name = nat.type.extension_name
    if ext_name not in _GEOM_TYPES:
        raise ValueError(f"unsupported geometry type {ext_name!r}")
    storage = nat.storage if hasattr(nat, "storage") else nat
    return storage, _GEOM_TYPES[ext_name]


def _flatten_with_counts(cur):
    """Walk down list nesting, composing the per-feature vertex count as we go.

    Same cumulative-sum-lookup composition as `io.prepare._coords_from_array` —
    not `np.add.reduceat`: reduceat's documented behaviour for adjacent equal
    indices returns the single element at that index rather than an empty sum,
    which silently invents a feature's worth of vertices out of the FOLLOWING
    feature whenever a ring, part, or whole geometry is empty or null.
    """
    counts = None
    while pa.types.is_list(cur.type) or pa.types.is_large_list(cur.type):
        child = np.diff(np.asarray(cur.offsets)).astype(np.int64)
        if counts is None:
            counts = child
        else:
            csum = np.concatenate([[0], np.cumsum(child)]).astype(np.int64)
            starts = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
            counts = np.diff(csum[starts])
        cur = cur.flatten()
    if counts is None:
        counts = np.ones(len(cur), dtype=np.int64)
    return cur, counts


def _ring_bounds(geometry):
    """(leaf vertex struct array, ring/part boundaries in leaf-vertex index space).

    The same descent as `_flatten_with_counts`, stopped one level earlier: the
    INNERMOST list level's own lengths are exactly the ring boundaries a
    Douglas-Peucker pass needs, for every family the vertex path writes - a
    LineString's single part, a MultiLineString's parts, a Polygon's exterior and
    holes, a MultiPolygon's rings across all its parts. Because the descent is
    the same, the leaf indices these offsets address are the same leaf indices
    `_flatten_with_counts` composes its per-feature counts over, which is what
    makes a flat per-vertex array alignable with the geometry column without any
    extra structure.

    Lengths, not raw offset values: a sliced list array's `offsets` are absolute
    into an unsliced child buffer while `.flatten()` returns only the used window,
    so anything but a diff would be off by the slice. Same reason
    `_flatten_with_counts` diffs.
    """
    cur = geometry
    innermost = None
    while pa.types.is_list(cur.type) or pa.types.is_large_list(cur.type):
        innermost = cur
        cur = cur.flatten()
    if innermost is None:
        raise ValueError(
            "vertex_err needs a geometry with at least one list level (a line or "
            "polygon family); a point has no ring to measure a deviation across")
    counts = np.diff(np.asarray(innermost.offsets)).astype(np.int64)
    offsets = np.zeros(len(counts) + 1, dtype=np.int64)
    np.cumsum(counts, out=offsets[1:])
    return cur, offsets


#: The `vertex_err` list's child field. Named and non-nullable explicitly rather
#: than left to pyarrow's default `item: uint8 nullable`, because the name lands
#: in the Parquet schema as the leaf's `path_in_schema` (`vertex_err.list.element`)
#: and both build paths have to produce the same one to stay byte-identical.
#: "element" matches what the geometry column's own list levels are called.
_VERR_FIELD = pa.field("element", pa.uint8(), nullable=False)


#: Geometry families `vertex_err` refuses. A MultiPoint has the same Arrow shape as
#: a LineString (`list<struct<x, y>>`), so nothing about the array says which it is -
#: and running Douglas-Peucker down a bag of unordered points would produce a
#: perfectly deterministic column of nonsense. Refused explicitly instead, on the
#: geometry TYPE, which both build paths know before they write anything. Plain
#: Point never reaches here at all (FeaturePipeline handles depth 0, and warns).
_VERR_UNSUPPORTED = ("Point", "MultiPoint")


def vertex_err_array(geometry, geom_type=None):
    """The `vertex_err` column for `geometry`: `list<element: uint8>`, one list
    per feature, one value per leaf vertex, in leaf-vertex order.

    Errors are Douglas-Peucker deviations computed per RING (not per feature) on
    the QUANTIZED order-31 grid (`core/quantize.lonlat_to_xy`), then log-quantised
    to a byte by `core.simplify.quantize_errors`. Grid units, not degrees, so one
    tolerance means the same distance at every latitude - a degree of longitude is
    ~111 km at the equator and ~50 km in Anchorage, so a degree-space error would
    make a reader's single tolerance mean different things in different places.

    A ring with any non-finite source coordinate gets 255 throughout: the grid
    value for a NaN is meaningless, so is any deviation computed from it, and 255
    means "keep" - over-keeping a feature that is already excluded from every
    manifest layer (`_feature_stats` marks it unrenderable) is the harmless
    direction. Deterministic, so both build paths agree on it.

    `geom_type` is the GeoParquet family name, checked against
    `_VERR_UNSUPPORTED` when given.
    """
    if geom_type in _VERR_UNSUPPORTED:
        raise ValueError(
            f"vertex_err is not defined for {geom_type!r}: a point carries no "
            "Douglas-Peucker deviation, since there is no chord it is measured "
            "against. Build without vertex_err (the default).")
    leaf, ring_offsets = _ring_bounds(geometry)
    lon = np.asarray(leaf.field(0))
    lat = np.asarray(leaf.field(1))
    x, y = lonlat_to_xy(lon, lat)
    values = quantize_errors(vertex_errors_ranges(
        x.astype(np.float64), y.astype(np.float64), ring_offsets))

    finite = np.isfinite(lon) & np.isfinite(lat)
    if not finite.all():
        # Per-ring "contains a non-finite vertex", by cumulative count over the
        # ring boundaries - no Python loop, and correct for empty rings (whose
        # boundaries coincide, giving a zero difference) unlike reduceat.
        csum = np.zeros(len(finite) + 1, dtype=np.int64)
        np.cumsum(~finite, out=csum[1:])
        ring_bad = np.diff(csum[ring_offsets]) > 0
        values[np.repeat(ring_bad, np.diff(ring_offsets))] = VERR_INFINITE

    _leaf, counts = _flatten_with_counts(geometry)
    offsets = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
    if offsets[-1] > np.iinfo(np.int32).max:
        raise ValueError(
            f"{offsets[-1]} vertices exceeds what a 32-bit list offset can "
            "address; the geometry column has the same limit")
    assert int(offsets[-1]) == len(values), (
        f"vertex_err has {len(values)} values for {int(offsets[-1])} leaf "
        "vertices - the ring walk and the feature walk disagree")
    return pa.ListArray.from_arrays(
        pa.array(offsets.astype(np.int32), type=pa.int32()),
        pa.array(values, type=pa.uint8()),
        type=pa.list_(_VERR_FIELD))


def _feature_stats(geometry, min_vertices=2):
    """Per-feature centroid, extent and renderability, batched Hilbert index.

    A feature with fewer than `min_vertices` coordinates or a non-finite one is
    unrenderable (mirrors build/feature.py's `good` mask for points) — kept as a
    row, never dropped, just excluded from every manifest layer.
    """
    n_feat = len(geometry)
    leaf, counts = _flatten_with_counts(geometry)
    lon = np.asarray(leaf.field(0))
    lat = np.asarray(leaf.field(1))

    x_all, y_all = lonlat_to_xy(lon, lat)
    finite = np.isfinite(lon) & np.isfinite(lat)

    offs = np.zeros(n_feat + 1, dtype=np.int64)
    np.cumsum(counts, out=offs[1:])

    cx = np.zeros(n_feat, dtype=np.int64)
    cy = np.zeros(n_feat, dtype=np.int64)
    ext = np.zeros(n_feat, dtype=np.int64)
    keep = np.zeros(n_feat, dtype=bool)
    for i in range(n_feat):
        lo, hi = int(offs[i]), int(offs[i + 1])
        if hi - lo < min_vertices or not finite[lo:hi].all():
            continue
        xs, ys = x_all[lo:hi], y_all[lo:hi]
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        cx[i], cy[i] = (x0 + x1) // 2, (y0 + y1) // 2
        ext[i] = max(x1 - x0, y1 - y0)
        keep[i] = True

    h = np.full(n_feat, -1, dtype=np.int64)
    if keep.any():
        h[keep] = xy_to_hilbert(cx[keep], cy[keep])
    return h, ext, keep, lon, lat, finite


def build_geometry(source, levels, out_parquet, out_manifest,
                    row_group_size=10_000, oversize_span=2**31 // 64,
                    target_bytes=DEFAULT_TARGET_BYTES, encoding="geoarrow",
                    level_bytes=None, level_ratio=DEFAULT_LEVEL_RATIO,
                    lod_column=False, vertex_err=False, attribute_offsets=None):
    """Writes GeoParquet: a `geometry` column (whatever line or polygon family
    the input actually is, GeoArrow-native by default or WKB when
    `encoding="wkb"`) plus `geo` file metadata, plus any passthrough attribute
    columns - and a `lod_level` column only with `lod_column=True`, which is off
    by default because the manifest's layer index already IS the level (see
    `pipeline.BuildConfig`). One row per feature.

    `levels` is the feature-level LOD, one entry per row of `source.table` (from
    `lod.feature.levels_by_area_bytes`/`levels_by_class_bytes`, or their count-ladder
    counterparts `levels_by_area`/`levels_by_class`), in file row order.

    `target_bytes` bounds each row group's accumulated geometry bytes, in
    addition to `row_group_size` bounding its row count - see
    `_write_geometry_artifact`/`build.rowgroup` for why: geometry rows are not
    fixed-width the way point rows are, so a row-count-only plan produces
    wildly uneven row groups, and the row group is the atomic fetch unit.

    `level_bytes`/`level_ratio` describe how the caller cut `levels` (see
    `lod.feature.levels_by_bytes`) and are recorded in the manifest header;
    nothing here re-derives a level from them. `None` means the caller used the
    count ladder.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")

    table = source.table
    col = source.geometry_column
    wkb = np.asarray(table.column(col).to_pylist(), dtype=object)
    n_feat = len(wkb)
    if n_feat != len(levels):
        raise ValueError(f"{n_feat} features but {len(levels)} lod levels")

    geometry, geom_type = _geoarrow_geometry(wkb)
    attrs = table.drop_columns([col])
    return _write_geometry_artifact(attrs, geometry, geom_type, levels, n_feat,
                                     out_parquet, out_manifest, row_group_size,
                                     oversize_span, target_bytes, encoding=encoding,
                                     level_bytes=level_bytes, level_ratio=level_ratio,
                                     lod_column=lod_column, vertex_err=vertex_err,
                                     attribute_offsets=attribute_offsets)


# GeoArrow extension name -> extra list-nesting levels below the per-feature vertex
# list that `build_geometry_from_arrays` can rebuild from a flat per-feature vertex
# count alone: 0 for a line (one ring, i.e. no separate ring level), 1 for a polygon
# whose every feature is a single ring with no holes. MultiPoint/MultiLineString/
# MultiPolygon and any polygon with a hole need a part- or ring-level offset array a
# flat per-feature count cannot carry, and are out of scope for this entry point --
# `build_geometry` (the table/WKB path) remains the only way to write those.
_SIMPLE_NESTING = {"LineString": 0, "Polygon": 1}


def _reconstruct_simple_geometry(x, y, counts, geom_type):
    """Rebuild the nested GeoArrow array `_geoarrow_geometry` would have decoded,
    from flat per-vertex `x`/`y` (as `io.prepare._coords_and_counts` returns them)
    plus a per-feature vertex count -- without ever building a WKB column or a
    per-feature Python object. Only valid for `geom_type` in `_SIMPLE_NESTING`
    (see its docstring for why).
    """
    if geom_type not in _SIMPLE_NESTING:
        raise ValueError(
            f"build_geometry_from_arrays does not support geom_type={geom_type!r}; "
            f"expected one of {tuple(_SIMPLE_NESTING)} (a Multi* type or a polygon "
            "with holes needs a part/ring offset array a flat per-feature vertex "
            "count cannot carry -- use build_geometry instead)")
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    counts = np.asarray(counts, dtype=np.int64)

    vertex_struct = pa.StructArray.from_arrays(
        [pa.array(x), pa.array(y)],
        fields=[pa.field("x", pa.float64(), nullable=False),
                pa.field("y", pa.float64(), nullable=False)])
    vertex_field = pa.field("vertices", vertex_struct.type, nullable=False)
    vertex_offsets = np.concatenate([[0], np.cumsum(counts)]).astype(np.int32)
    cur = pa.ListArray.from_arrays(pa.array(vertex_offsets, type=pa.int32()),
                                    vertex_struct, type=pa.list_(vertex_field))

    for _ in range(_SIMPLE_NESTING[geom_type]):
        # One ring (or part) per feature: offsets are just 0..n_feat, each list
        # element holding exactly the one child list built at the level below.
        ring_field = pa.field("rings", cur.type, nullable=False)
        outer_offsets = np.arange(len(counts) + 1, dtype=np.int32)
        cur = pa.ListArray.from_arrays(pa.array(outer_offsets, type=pa.int32()),
                                        cur, type=pa.list_(ring_field))
    return cur


def build_geometry_from_arrays(x, y, counts, levels, ids, geom_type, out_parquet, out_manifest,
                                row_group_size=10_000, oversize_span=2**31 // 64,
                                target_bytes=DEFAULT_TARGET_BYTES, encoding="geoarrow",
                                level_bytes=None, level_ratio=DEFAULT_LEVEL_RATIO,
                                lod_column=False, vertex_err=False,
                                attribute_offsets=None):
    """Array-based entry point: same output as `build_geometry`, without ever
    materialising `io.prepare.features_from_wkb`'s list of per-feature dicts.

    `x`, `y`: flat per-vertex coordinate arrays, in feature order (lon/lat --
        full precision, not the quantized grid `core.quantize.lonlat_to_xy`
        produces; those are computed internally, exactly as `build_geometry` does).
    `counts`: per-feature vertex count, same length as `levels`/`ids`. Together
        with `x`/`y` this is exactly what `io.prepare._coords_and_counts` returns.
    `levels`: per-feature LOD level, one entry per feature (as `build_geometry`
        takes for `source.table`'s rows).
    `ids`: per-feature identity, one entry per feature. Not written to the output
        today -- `build_geometry` has no id column either -- carried so a
        streaming caller can track which output row came from which input batch.
    `geom_type`: the GeoParquet geometry type name to reconstruct; see
        `_SIMPLE_NESTING` for what is supported.
    `target_bytes`: see `build_geometry`.

    A plain function over arrays, not a batch API: a later streaming task decides
    how batches are assembled and flushed.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")

    counts = np.asarray(counts, dtype=np.int64)
    n_feat = len(counts)
    if len(levels) != n_feat:
        raise ValueError(f"{n_feat} features but {len(levels)} lod levels")
    if len(ids) != n_feat:
        raise ValueError(f"{n_feat} features but {len(ids)} ids")

    geometry = _reconstruct_simple_geometry(x, y, counts, geom_type)
    attrs = pa.table({})
    return _write_geometry_artifact(attrs, geometry, geom_type, levels, n_feat,
                                     out_parquet, out_manifest, row_group_size,
                                     oversize_span, target_bytes, encoding=encoding,
                                     level_bytes=level_bytes, level_ratio=level_ratio,
                                     lod_column=lod_column, vertex_err=vertex_err,
                                     attribute_offsets=attribute_offsets)


def _write_geometry_artifact(attrs, geometry, geom_type, levels, n_feat,
                              out_parquet, out_manifest, row_group_size, oversize_span,
                              target_bytes=DEFAULT_TARGET_BYTES, encoding="geoarrow",
                              level_bytes=None, level_ratio=DEFAULT_LEVEL_RATIO,
                              lod_column=False, vertex_err=False,
                              attribute_offsets=None):
    """Shared tail of `build_geometry` and `build_geometry_from_arrays`: sort,
    row-group, write Parquet + manifest. `attrs` is any passthrough attribute
    table (zero columns is fine); `geometry` is the full-fidelity nested GeoArrow
    array to write, already decoded (from WKB, or reconstructed from arrays).

    Row groups are planned by `build.rowgroup.plan_byte_bounded_row_groups` --
    the SAME closing rule `build/vertex_stream.py`'s streaming path uses (close
    on EITHER `row_group_size` rows or `target_bytes` accumulated geometry
    bytes, whichever comes first, never straddling an LOD level) -- not the
    point path's row-count-only `build/feature.py::_row_group_plan_a`. Real LA
    buildings measured up to 7.1x `target_bytes` per row group under a
    row-count-only plan (1.85 MB against a 256 KB budget); the row group is
    the atomic fetch unit, so that leaked exactly the bandwidth this format
    exists to save.

    `level_bytes`/`level_ratio` are header metadata only - see `build_geometry`.

    `vertex_err=True` writes the per-vertex Douglas-Peucker importance column
    (`vertex_err_array`) as the column IMMEDIATELY BEFORE `geometry`, so its chunk
    is contiguous with the geometry span and the manifest needs only a length for
    it (`byte_length_verr`), not an offset. Errors are computed from the SORTED
    nested geometry, so the column is aligned with the rows as written.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")
    check_lod_column_free(attrs.column_names, lod_column)
    check_vertex_err_free(attrs.column_names, vertex_err)

    h, ext, keep, lon, lat, finite = _feature_stats(geometry)

    level = np.asarray(levels, dtype=np.uint8).copy()
    level[~keep] = NULL_LEVEL
    level[keep & (ext > oversize_span)] = 0

    order = np.lexsort((h, level))
    order = np.concatenate([order[level[order] != NULL_LEVEL],
                            order[level[order] == NULL_LEVEL]])

    h_sorted = h[order]
    level_sorted = level[order]
    ext_sorted = ext[order]
    n_good = int(keep.sum())
    n_layers = int(level_sorted[:n_good].max()) + 1 if n_good else 0

    order_arr = pa.array(order)
    geom_sorted = geometry.take(order_arr)

    # Per-row raw geometry byte volume - 16 B/vertex (two float64: x, y) -
    # the same unit `target_bytes` is compared against on the streaming path.
    # Computed from the NESTED storage regardless of output encoding: this is
    # what decides row-group boundaries, not what gets written to disk.
    _, counts_sorted = _flatten_with_counts(geom_sorted)
    byte_per_row = counts_sorted.astype(np.int64) * 16

    # The column actually written: the nested GeoArrow storage for
    # encoding="geoarrow", or its flat binary WKB conversion for
    # encoding="wkb" - see `_wkb_storage`. Only the WRITTEN column differs;
    # every stat above (h, ext, keep, byte_per_row) comes from the nested
    # array either way.
    geom_out = geom_sorted if encoding == "geoarrow" else _wkb_storage(geom_sorted, geom_type)

    # One plan over the WHOLE sorted array (real levels 0..n_layers-1 AND the
    # NULL_LEVEL tail together): NULL_LEVEL is just another "level" value to
    # the planner, so the tail is byte-bounded too, for free, with no separate
    # `_chunk_bounds` call - a NULL_LEVEL feature can still have many vertices
    # (e.g. a large polygon with one non-finite coordinate), so that matters.
    full_plan = plan_byte_bounded_row_groups(level_sorted, byte_per_row,
                                             row_group_size, target_bytes)
    plan = [entry for entry in full_plan if entry[0] != NULL_LEVEL]
    tail = [entry for entry in full_plan if entry[0] == NULL_LEVEL]
    # `lod_level`, when asked for, sits between the passthrough attributes and
    # `geometry` - where the streaming path's projection puts it too. The two must
    # agree on column ORDER, not just content, to stay byte-identical.
    # `vertex_err` goes between `lod_level` and `geometry` - adjacent to the
    # geometry chunk on purpose (see `io/writer.py`'s `verr_length`). Computed
    # from `geom_sorted`, the nested array, not from `geom_out`: with
    # encoding="wkb" `geom_out` is opaque bytes by then, and decoding it again to
    # find the rings would be a second full decode of the same data.
    verr_out = vertex_err_array(geom_sorted, geom_type) if vertex_err else None
    if attrs.num_columns:
        # A zero-column pyarrow Table has no row count of its own to `.take()` from
        # (drop_columns([col]) on a geometry-only table leaves nothing to carry N
        # rows), so only reorder attrs when there is at least one to reorder.
        write_table = attrs.take(order_arr)
        if lod_column:
            write_table = write_table.append_column(LOD_COLUMN, pa.array(level_sorted))
        if verr_out is not None:
            write_table = write_table.append_column(VERTEX_ERR_COLUMN, verr_out)
        write_table = write_table.append_column("geometry", geom_out)
    else:
        cols = {}
        if lod_column:
            cols[LOD_COLUMN] = pa.array(level_sorted)
        if verr_out is not None:
            cols[VERTEX_ERR_COLUMN] = verr_out
        cols["geometry"] = geom_out
        write_table = pa.table(cols)

    good_lonlat = finite
    if good_lonlat.any():
        bbox = [float(lon[good_lonlat].min()), float(lat[good_lonlat].min()),
                float(lon[good_lonlat].max()), float(lat[good_lonlat].max())]
    else:
        bbox = [0.0, 0.0, 0.0, 0.0]
    geo_encoding = "WKB" if encoding == "wkb" else geom_type.lower()
    write_table = write_table.replace_schema_metadata(
        {"geo": json.dumps(geo_metadata(
            bbox, encoding=geo_encoding, geometry_types=[geom_type]))})

    with pq.ParquetWriter(out_parquet, write_table.schema, **WRITE_OPTS) as writer:
        for _, lo, hi in plan + tail:
            writer.write_table(write_table.slice(lo, hi - lo), row_group_size=hi - lo)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(plan) + len(tail), (
        f"writer emitted {md.num_row_groups} row groups, plan had {len(plan) + len(tail)}")
    # Resolved by full dotted leaf path, not `md.schema.names.index("x")`: that
    # list drops every parent name, so a nested geometry's `x` leaf appears in it
    # simply as "x" - indistinguishable from a passthrough attribute column also
    # called "x", which is written FIRST and would therefore silently win. This
    # path carries passthrough attributes, so that collision is reachable here;
    # see io/writer.py's `resolve_leaf_index`. `geometry_leaf_paths` supplies the
    # real paths, which for a nested family are as deep as the nesting
    # (e.g. "geometry.list.element.list.element.x" for a polygon).
    if encoding == "geoarrow":
        xpath, ypath = geometry_leaf_paths(out_parquet)
        xi = resolve_leaf_index(md, xpath)
        yi = resolve_leaf_index(md, ypath)
    else:
        gi = resolve_leaf_index(md, "geometry")
    # One leaf under `vertex_err`, whose dotted path depends on how pyarrow names
    # a LIST group's child - read off the written file rather than spelled out, the
    # same way the geometry leaves are.
    if vertex_err:
        (vpath,) = geometry_leaf_paths(out_parquet, column=VERTEX_ERR_COLUMN)
        vi = resolve_leaf_index(md, vpath)

    # Addressed attribute columns, resolved once from the WRITTEN file: its schema is what
    # the artifact actually carries, and the column indices are what `attribute_span`
    # addresses per row group. A flat top-level column's index in `md.schema.names` is its
    # leaf index, which is why this needs no dotted-path resolution the way geometry does.
    schema_arrow = pq.ParquetFile(out_parquet).schema_arrow
    attr_names = eligible_attribute_columns(
        schema_arrow, geometry_column="geometry",
        requested=None if attribute_offsets is None else list(attribute_offsets))
    attr_indices = [resolve_leaf_index(md, n) for n in attr_names]

    per_layer = {L: [] for L in range(n_layers)}
    for rg_idx, (L, lo, hi) in enumerate(plan):
        per_layer[L].append((rg_idx, lo, hi))

    layers = []
    for L in range(n_layers):
        entries = per_layer[L]
        if not entries:
            continue
        starts, rs, spans, rc, mx, vl = [], [], [], [], [], []
        attr_spans = [[] for _ in attr_indices]
        for rg_idx, lo, hi in entries:
            starts.append(int(h_sorted[lo]))
            rs.append(lo)
            if encoding == "geoarrow":
                spans.append(column_spans(md, rg_idx, xi, yi))
            else:
                spans.append(column_span_single(md, rg_idx, gi))
            if vertex_err:
                vl.append(verr_length(md, rg_idx, vi, spans[-1]))
            for k, ci in enumerate(attr_indices):
                attr_spans[k].append(attribute_span(md, rg_idx, ci))
            rc.append(hi - lo)
            mx.append(int(ext_sorted[lo:hi].max()))
        starts.append(int(h_sorted[entries[-1][2] - 1]) + 1)
        layers.append(make_layer(starts, rs, spans=spans, row_counts=rc, max_extent=mx,
                                  byte_length_verr=vl if vertex_err else None,
                                  attribute_spans=attr_spans))

    header = {
        "kind": "geometry", "version": "0.2", "order": ORDER,
        "row_group_size": row_group_size, "target_bytes": target_bytes,
        # How the caller cut `levels` - the geometry pipeline's counterpart of the
        # point pipeline's `alpha`/`targets`, so `co-geoparquet inspect` and a reader can see
        # why L0 holds what it holds. `level_bytes: null` means the count ladder.
        "level_bytes": level_bytes, "level_ratio": level_ratio,
        "rows": n_feat, "features": n_feat,
        "renderable_features": n_good,
        "parquet": os.path.basename(out_parquet), "encoding": encoding,
        # Present only when the column is; see build/feature.py.
        **({"lod_column": True} if lod_column else {}),
        # Ditto, and it carries the quantisation a reader needs rather than a
        # bare flag - see io/writer.py's VERTEX_ERR_HEADER and docs/FORMAT.md.
        **({VERTEX_ERR_COLUMN: VERTEX_ERR_HEADER} if vertex_err else {}),
        # Absent when nothing is addressed, the same convention `vertex_err` and
        # `lod_column` follow -- never a `false` or an empty list. Each entry carries the
        # column's schema subtree so a reader can decode it without the footer.
        **({"attributes": [{"name": n, "parquet_schema": attribute_schema(out_parquet, n)}
                           for n in attr_names]} if attr_names else {}),
        # `geometry_types` was already written here; it now arrives with `bbox`,
        # `codec` and `parquet_schema` from the one helper both pipelines use.
        **footer_free_header(out_parquet, bbox, [geom_type],
                             WRITE_OPTS["compression"]),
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
        "rows": n_feat, "features": n_feat, "renderable_features": n_good,
        "layers": len(layers), "row_groups": md.num_row_groups,
        "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": manifest_bytes,
        "geom_bytes_per_feature": geom_bytes / max(1, n_feat),
    }
