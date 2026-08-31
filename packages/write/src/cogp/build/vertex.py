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
`y`, so `md.schema.names.index("x")` resolves exactly as it does for points), same
null/unrenderable-row handling — a feature is never dropped, only pushed to a
NULL_LEVEL tail with no manifest layer, one row per input feature either way.

`core/simplify.py` and `lod/vertex.py` (vertex-level chunking) are no longer used
here; they remain as tested, documented modules for possible future per-level
simplification. BYTE_STREAM_SPLIT is not applied to the geometry columns: measured
byte-identical with and without on nested geometry (RESULTS.md in the
geoparquet-tiling research repo), so it buys nothing here unlike for points.
"""
import json
import os

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..build.feature import _chunk_bounds, _row_group_plan_a
from ..core.hilbert import ORDER, xy_to_hilbert
from ..core.quantize import lonlat_to_xy
from ..io.writer import NULL_LEVEL, column_spans, geo_metadata, make_layer
from ..manifest.format import _DILATED_FIELDS, Manifest, write_manifest

WRITE_OPTS = dict(compression="zstd", use_dictionary=False, data_page_version="2.0")

# GeoArrow extension name -> (GeoParquet geometry_types entry, covering encoding name).
_GEOM_TYPES = {
    "geoarrow.point": "Point",
    "geoarrow.linestring": "LineString",
    "geoarrow.polygon": "Polygon",
    "geoarrow.multipoint": "MultiPoint",
    "geoarrow.multilinestring": "MultiLineString",
    "geoarrow.multipolygon": "MultiPolygon",
}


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
                    row_group_size=10_000, oversize_span=2**31 // 64):
    """Writes GeoParquet: a GeoArrow-encoded `geometry` column (whatever line or
    polygon family the input actually is) plus `geo` file metadata, plus a
    `lod_level` column and any passthrough attribute columns. One row per feature.

    `levels` is the feature-level LOD, one entry per row of `source.table` (from
    `lod.feature.levels_by_area`/`levels_by_class`), in file row order.
    """
    table = source.table
    col = source.geometry_column
    wkb = np.asarray(table.column(col).to_pylist(), dtype=object)
    n_feat = len(wkb)
    if n_feat != len(levels):
        raise ValueError(f"{n_feat} features but {len(levels)} lod levels")

    geometry, geom_type = _geoarrow_geometry(wkb)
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

    plan, n_layers = _row_group_plan_a(level_sorted, n_good, row_group_size)
    tail = [(NULL_LEVEL, lo, hi)
            for lo, hi in _chunk_bounds(n_good, len(h_sorted), row_group_size)]

    order_arr = pa.array(order)
    attrs = table.drop_columns([col])
    geom_sorted = geometry.take(order_arr)
    if attrs.num_columns:
        # A zero-column pyarrow Table has no row count of its own to `.take()` from
        # (drop_columns([col]) on a geometry-only table leaves nothing to carry N
        # rows), so only reorder attrs when there is at least one to reorder.
        write_table = (attrs.take(order_arr)
                       .append_column("lod_level", pa.array(level_sorted))
                       .append_column("geometry", geom_sorted))
    else:
        write_table = pa.table({"lod_level": pa.array(level_sorted), "geometry": geom_sorted})

    good_lonlat = finite
    if good_lonlat.any():
        bbox = [float(lon[good_lonlat].min()), float(lat[good_lonlat].min()),
                float(lon[good_lonlat].max()), float(lat[good_lonlat].max())]
    else:
        bbox = [0.0, 0.0, 0.0, 0.0]
    write_table = write_table.replace_schema_metadata(
        {"geo": json.dumps(geo_metadata(
            bbox, encoding=geom_type.lower(), geometry_types=[geom_type]))})

    with pq.ParquetWriter(out_parquet, write_table.schema, **WRITE_OPTS) as writer:
        for _, lo, hi in plan + tail:
            writer.write_table(write_table.slice(lo, hi - lo), row_group_size=hi - lo)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(plan) + len(tail), (
        f"writer emitted {md.num_row_groups} row groups, plan had {len(plan) + len(tail)}")
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")

    per_layer = {L: [] for L in range(n_layers)}
    for rg_idx, (L, lo, hi) in enumerate(plan):
        per_layer[L].append((rg_idx, lo, hi))

    layers = []
    for L in range(n_layers):
        entries = per_layer[L]
        if not entries:
            continue
        starts, rs, spans, rc, mx = [], [], [], [], []
        for rg_idx, lo, hi in entries:
            starts.append(int(h_sorted[lo]))
            rs.append(lo)
            spans.append(column_spans(md, rg_idx, xi, yi))
            rc.append(hi - lo)
            mx.append(int(ext_sorted[lo:hi].max()))
        starts.append(int(h_sorted[entries[-1][2] - 1]) + 1)
        layers.append(make_layer(starts, rs, spans, rc, max_extent=mx))

    header = {
        "kind": "geometry", "version": "0.1", "order": ORDER,
        "row_group_size": row_group_size, "rows": n_feat, "features": n_feat,
        "renderable_features": n_good, "geometry_types": [geom_type],
        "parquet": os.path.basename(out_parquet), "encoding": "geoarrow",
    }
    manifest_bytes = write_manifest(Manifest(header=header, layers=layers),
                                    out_manifest, fields=_DILATED_FIELDS)

    geom_bytes = sum(md.row_group(i).column(c).total_compressed_size
                     for i in range(md.num_row_groups) for c in (xi, yi))
    return {
        "rows": n_feat, "features": n_feat, "renderable_features": n_good,
        "layers": len(layers), "row_groups": md.num_row_groups,
        "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": manifest_bytes,
        "geom_bytes_per_feature": geom_bytes / max(1, n_feat),
    }
