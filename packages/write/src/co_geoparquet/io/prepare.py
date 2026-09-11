"""WKB -> quantized per-feature coordinate arrays, via GeoArrow.

Measured on 400k real California buildings, all three routes producing byte-identical
coordinates (the geoparquet-tiling research repo's docs/RESULTS.md §24):

    geoarrow-pyarrow            0.08 s     2.36x
    shapely, batched            0.19 s     baseline
    duck_geoarrow ST_AsGeoArrow 0.28 s     0.67x  (parses to GEOMETRY, then re-serialises)

A per-feature loop over `get_coordinates` costs 16.5 us/feature - the same
per-item-call-to-a-vectorised-function mistake as the Hilbert bug (§22), one layer up.

GeoArrow promotes mixed Polygon/MultiPolygon to a single homogeneous type, so real building
and road data take the fast path. A genuinely heterogeneous column (points *and* polygons)
yields a dense union and is rejected loudly rather than silently falling back - a silent
fallback would hide a 2.4x regression behind correct output.
"""
import numpy as np
import pyarrow as pa
import geoarrow.pyarrow as ga

from ..core.quantize import lonlat_to_xy


def _coords_and_counts(wkb):
    """Flat (lon, lat) plus per-feature vertex counts, from a native GeoArrow array."""
    wkb = np.asarray(wkb, dtype=object)
    # pa.binary() carries int32 offsets, so any column whose WKB exceeds 2 GB - CA buildings
    # is 2.1 GB - comes back as a ChunkedArray instead of an Array. A ChunkedArray has no
    # .storage, so the unwrap below used to fall through and the type check then blamed
    # "mixed geometry families", which was never the real cause. large_binary keeps it a
    # single array; chunked input is still handled, per chunk, just in case.
    arr = pa.array(wkb, type=pa.large_binary())
    if isinstance(arr, pa.ChunkedArray):
        parts = [_coords_from_array(c) for c in arr.chunks]
        return (np.concatenate([p[0] for p in parts]),
                np.concatenate([p[1] for p in parts]),
                np.concatenate([p[2] for p in parts]))
    return _coords_from_array(arr)


def flatten_with_counts(cur):
    """Walk down GeoArrow list nesting to the coordinate struct, composing the per-feature
    vertex count as we go. Returns `(innermost array, counts)`.

    Each list level maps a parent element to a child range, so composing the offsets gives
    vertices per feature. Deliberately NOT `np.add.reduceat`: for an empty group its start
    index equals the next one and it returns that element instead of 0, so an empty geometry
    would silently inherit the following feature's vertex count. Indexing a cumulative sum
    has no such edge case.

    Points have no list nesting, so the loop never runs and one vertex per feature is
    exactly right.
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


def _coords_from_array(arr):
    # The extension type must match the array's offset width: ga.wkb() is int32-offset and
    # silently misreads a large_binary buffer ("Expected endian byte but found end of buffer").
    wkb_type = ga.large_wkb() if pa.types.is_large_binary(arr.type) else ga.wkb()
    try:
        nat = ga.as_geoarrow(wkb_type.wrap_array(arr))
    except Exception as exc:
        raise ValueError(
            "could not decode the geometry column: GeoArrow could not determine a "
            "geometry type. This happens when every geometry in the input is empty "
            "or null. Filter those rows out before building."
        ) from exc
    cur = nat.storage if hasattr(nat, "storage") else nat

    cur, counts = flatten_with_counts(cur)

    if not pa.types.is_struct(cur.type):
        raise TypeError(
            f"GeoArrow produced {cur.type}, not a coordinate struct. The column mixes "
            "geometry families (e.g. points and polygons); split it by geometry type first."
        )
    return np.asarray(cur.field(0)), np.asarray(cur.field(1)), counts.astype(np.int64)


def features_from_wkb(wkb, levels, ids=None, min_vertices=2):
    """Decode WKB and return the feature dicts `co_geoparquet.build.vertex.build_geometry` expects."""
    wkb = np.asarray(wkb, dtype=object)
    lon, lat, nv = _coords_and_counts(wkb)
    X, Y = lonlat_to_xy(lon, lat)

    offs = np.zeros(len(nv) + 1, dtype=np.int64)
    np.cumsum(nv, out=offs[1:])
    xs_parts = np.split(X, offs[1:-1])
    ys_parts = np.split(Y, offs[1:-1])
    if ids is None:
        ids = np.arange(len(nv))

    keep = nv >= min_vertices
    return [{"id": int(ids[i]), "part": 0, "xs": xs_parts[i], "ys": ys_parts[i],
             "importance_level": int(levels[i])}
            for i in np.flatnonzero(keep)], None, nv


def geometry_depth(wkb):
    """GeoArrow list-nesting depth: 0 for points, 1 for lines, 2 for polygons.

    This is the row-grain discriminator. A point occupies one row; a line or polygon
    is chunked across rows by vertex level.
    """
    arr = pa.array(np.asarray(wkb, dtype=object), type=pa.large_binary())
    if isinstance(arr, pa.ChunkedArray):
        arr = arr.combine_chunks()
    wkb_type = ga.large_wkb() if pa.types.is_large_binary(arr.type) else ga.wkb()
    nat = ga.as_geoarrow(wkb_type.wrap_array(arr))
    cur = nat.storage if hasattr(nat, "storage") else nat
    depth = 0
    while pa.types.is_list(cur.type) or pa.types.is_large_list(cur.type):
        depth += 1
        cur = cur.flatten()
    return depth
