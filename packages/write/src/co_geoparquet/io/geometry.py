"""A decoded GeoArrow geometry array, plus every primitive built on it: the WKB
decode, per-feature bbox/centroid/Hilbert stats, the WKB round-trip a writer
needs, the ring boundaries a Douglas-Peucker pass needs, and the opt-in
per-vertex error column.

`GeoArrowGeometry.from_wkb` decodes once; `.leaf`/`.counts` are computed on
first use and cached, so a caller wanting several of `coords`, `feature_stats`
and `extents` together only pays for one pass over the geometry's list
nesting - what lets `build/feature_builder.py`'s per-batch prep read that
nesting once for `counts` and `extents()`. The opt-in `vertex_err` column needs
RING boundaries, which the feature-level cache cannot supply, so it runs
`_ring_bounds` of its own - but it takes the cached per-feature `counts` rather
than walking again for them. A batch built with `vertex_err=True` therefore reads
the nesting twice in total: one shared walk for `counts`/`extents()`, plus
`_ring_bounds`. Measured by instrumenting both walk functions and replaying
`_prepare_batch`'s `counts` -> `extents()` -> `vertex_err()` sequence.

Measured on 400k real California buildings, all three routes producing byte-identical
coordinates:

    geoarrow-pyarrow            0.08 s     2.36x
    shapely, batched            0.19 s     baseline
    duck_geoarrow ST_AsGeoArrow 0.28 s     0.67x  (parses to GEOMETRY, then re-serialises)

A per-feature loop over `get_coordinates` costs 16.5 us/feature - the same
per-item-call-to-a-vectorised-function mistake as the Hilbert bug (§22), one layer up.

GeoArrow promotes mixed Polygon/MultiPolygon to a single homogeneous type, so real building
and road data take the fast path. A genuinely heterogeneous column (points *and* polygons)
yields a dense union and is rejected loudly rather than silently falling back - a silent
fallback would hide a 2.4x regression behind correct output.

`core/simplify.py` is used only by the opt-in `vertex_err` column (off by default,
`vertex_err=True`), which records each vertex's Douglas-Peucker importance beside
the geometry instead of acting on it — no vertex is ever dropped here.
"""
import geoarrow.pyarrow as ga
from geoarrow.types import GeometryType
import numpy as np
import pyarrow as pa

from ..core.hilbert import xy_to_hilbert
from ..core.quantize import lonlat_to_xy
from ..core.simplify import VERR_INFINITE, quantize_errors, vertex_errors_ranges


# GeoArrow extension name -> (GeoParquet geometry_types entry, covering encoding name).
#: GeoArrow's own `GeometryType` enum -> the GeoParquet spelling the manifest carries.
#: Keyed on the ENUM rather than on `type.extension_name`'s strings
#: ("geoarrow.multipolygon"), so a rename inside GeoArrow cannot silently stop matching.
#: Only the spelling is ours: GeoParquet writes `MultiLineString`, the enum member is
#: `MULTILINESTRING`, and geoarrow exposes no mixed-case name to derive that from.
_GEOM_TYPES = {
    GeometryType.POINT: "Point",
    GeometryType.LINESTRING: "LineString",
    GeometryType.POLYGON: "Polygon",
    GeometryType.MULTIPOINT: "MultiPoint",
    GeometryType.MULTILINESTRING: "MultiLineString",
    GeometryType.MULTIPOLYGON: "MultiPolygon",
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

#: GeoParquet type name -> GeoArrow list-nesting depth. The row-grain
#: discriminator: a point occupies one row, a line or polygon is chunked
#: across rows by vertex level. Read off the type rather than walked, because
#: `from_wkb` already resolved the type from the extension name.
_DEPTH = {"Point": 0, "LineString": 1, "Polygon": 2,
          "MultiPoint": 1, "MultiLineString": 2, "MultiPolygon": 3}


class GeoArrowGeometry:
    """A decoded GeoArrow geometry array: decode once, answer everything.

    `depth` is a dict lookup on `geom_type` decided at decode time. `counts` and
    `leaf` walk the list nesting on first use and cache the result (`_walk`), so
    a caller wanting several of `feature_stats`/`extents`/`coords` together
    shares one walk instead of repeating it. `wkb_storage` does not touch that
    cache at all - it re-serializes `array` through GeoArrow's own conversion,
    not a call to either walk function below. `vertex_err` shares the cached
    `counts` but still runs `_ring_bounds` for the ring boundaries the
    feature-level cache cannot supply, so it costs one additional walk - a caller
    running `counts`/`extents()` and then `vertex_err()`, as `_prepare_batch` does
    when `vertex_err=True`, reads the nesting twice in total (measured by
    instrumenting both walk functions and replaying that exact call sequence).
    """

    def __init__(self, array, geom_type):
        self.array = array
        self.geom_type = geom_type
        self._leaf = None
        self._counts = None

    @classmethod
    def from_wkb(cls, wkb, promote_multi=False):
        storage, geom_type = _decode_wkb(wkb, promote_multi)
        return cls(storage, geom_type)

    @property
    def depth(self):
        return _DEPTH[self.geom_type]

    def _walk(self):
        if self._counts is None:
            self._leaf, self._counts = _flatten_with_counts(self.array)
        return self._leaf, self._counts

    @property
    def counts(self):
        """Vertices per feature."""
        return self._walk()[1]

    @property
    def leaf(self):
        """The innermost coordinate struct."""
        return self._walk()[0]

    def coords(self):
        """Flat (lon, lat), one entry per vertex."""
        leaf, _ = self._walk()
        return np.asarray(leaf.field(0)), np.asarray(leaf.field(1))

    def extents(self):
        """Quantized bbox extent per feature - `max(x1-x0, y1-y0)`.

        The one value `build/feature_builder.py`'s batch prep wants. Runs the same
        per-feature loop as `feature_stats` but skips its Hilbert index: the
        streaming batch prep takes `_h` from the sidecar's precomputed `hilbert`
        column instead, so computing one here would be work nothing reads.
        """
        return _feature_stats(self, with_hilbert=False)[1]

    def feature_stats(self, min_vertices=2):
        """`(hilbert, ext, keep, lon, lat, finite)` - was `_feature_stats`."""
        return _feature_stats(self, min_vertices=min_vertices)

    def wkb_storage(self):
        return _wkb_storage(self.array, self.geom_type)

    def vertex_err(self):
        """Per-vertex Douglas-Peucker importance, uint8-quantized.

        Passes this instance's cached per-feature `counts` through, so this costs one
        nesting walk (`_ring_bounds`, which needs ring boundaries the feature-level
        cache cannot supply) rather than two.
        """
        return vertex_err_array(self.array, self.geom_type, counts=self.counts)


def _decode_wkb(wkb, promote_multi=False):
    """Decode WKB to its native nested GeoArrow array, plus its GeoParquet type name.

    This keeps the full ring/part nesting intact -- it IS the column we write,
    not an input to further flattening.

    `promote_multi` matters because `build/feature_builder.py` decodes one batch at a
    time. Forcing it the same way for every batch of one file (see that module's
    `_geometry_summary`)
    stops a batch boundary splitting one homogeneous decode into two different Parquet
    schemas: a batch of only single-part features must still decode to the same GeoArrow type
    as one that is not, whenever ANY feature in the file is multi-part. The default is off
    because a single batch, decoded on its own, has no way to know whether some other batch
    in the same file is multi-part; `feature_builder.py` pre-scans the file for that and passes
    `promote_multi=True` down when it finds one.
    """
    arr = pa.array(np.asarray(wkb, dtype=object), type=pa.large_binary())
    if isinstance(arr, pa.ChunkedArray):
        arr = arr.combine_chunks()
    wkb_type = ga.large_wkb() if pa.types.is_large_binary(arr.type) else ga.wkb()
    try:
        nat = ga.as_geoarrow(wkb_type.wrap_array(arr), promote_multi=promote_multi)
    except Exception as exc:
        # GeoArrow raises a bare AttributeError from inside its own dispatch
        # (`obj.type.spec` on a plain, non-extension DataType) when it cannot
        # resolve ANY geometry type for the column -- in practice, when every
        # geometry in the input is empty or null. Surface an actionable message
        # instead of leaking that internal.
        raise ValueError(
            "could not decode the geometry column: GeoArrow could not determine a "
            "geometry type. This happens when every geometry in the input is empty "
            "or null. Filter those rows out before building."
        ) from exc
    if nat.type.extension_name == "geoarrow.wkb":
        # GeoArrow leaves the column as WKB when it cannot resolve ONE family for it, which
        # in practice means the file mixes families -- a real and common shape, e.g. a
        # utility dataset carrying both the lines and the substations. An artifact is one
        # family by construction (the manifest declares one geometry column of one nesting
        # depth), so this is a refusal, and it says which types were found rather than
        # naming the internal encoding GeoArrow fell back to.
        raise TypeError(
            "the geometry column mixes geometry families (e.g. points and lines, or lines "
            "and polygons), so GeoArrow could not resolve it to one type. An artifact holds "
            "one family: split the input by geometry type and build each separately."
        )
    # The enum off the resolved type, not `extension_name`'s string: a rename inside
    # GeoArrow cannot then silently stop matching.
    geometry_type = nat.type.geometry_type
    if geometry_type not in _GEOM_TYPES:
        raise ValueError(f"unsupported geometry type {geometry_type!r}")
    storage = nat.storage if hasattr(nat, "storage") else nat
    return storage, _GEOM_TYPES[geometry_type]


def _wkb_storage(nested_storage, geom_type):
    """Convert a nested GeoArrow storage array (as `_decode_wkb` returns it, and
    as `build/feature_builder.py`'s `_prepare_batch` obtains it through
    `GeoArrowGeometry.from_wkb`, extension type already stripped) back into a flat
    binary WKB `geometry` leaf.

    Same conversion `build/density_builder.py` does for points
    (`ga.point().wrap_array(...)` then `ga.as_wkb(...)`), generalised to
    whichever of the six GeoParquet geometry families `geom_type` names -
    including depth-3 MultiPolygon, which real building footprints are.
    """
    if geom_type not in _GEOM_CTORS:
        raise ValueError(f"unsupported geometry type {geom_type!r} for WKB output")
    native = _GEOM_CTORS[geom_type]().wrap_array(nested_storage)
    wkb_arr = ga.as_wkb(native)
    return wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr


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
#: in the Parquet schema as the leaf's `path_in_schema` (`vertex_err.list.element`).
#: "element" matches what the geometry column's own list levels are called.
_VERR_FIELD = pa.field("element", pa.uint8(), nullable=False)


#: Geometry families `vertex_err` refuses. A MultiPoint has the same Arrow shape as
#: a LineString (`list<struct<x, y>>`), so nothing about the array says which it is -
#: and running Douglas-Peucker down a bag of unordered points would produce a
#: perfectly deterministic column of nonsense. Refused explicitly instead, on the
#: geometry TYPE, which `build/feature_builder.py` knows before it writes anything. Plain
#: Point never reaches here at all (FeaturePipeline handles depth 0, and warns).
_VERR_UNSUPPORTED = ("Point", "MultiPoint")


def vertex_err_array(geometry, geom_type=None, counts=None):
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
    direction. Deterministic, so the same input always produces the same column.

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

    # `counts` is the per-feature vertex count. A caller holding a decoded
    # `GeoArrowGeometry` already has it cached, and passing it in is the difference
    # between this function walking the nesting once (for `_ring_bounds`, which needs
    # RING boundaries the feature-level cache cannot supply) and twice.
    if counts is None:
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


def _feature_stats(geom, min_vertices=2, with_hilbert=True):
    """Per-feature centroid, extent and renderability, batched Hilbert index.

    A feature with fewer than `min_vertices` coordinates or a non-finite one is
    unrenderable (mirrors build/density_builder.py's `good` mask for points) — kept as a
    row, never dropped, just excluded from every manifest layer.

    `with_hilbert=False` (from `extents()`) skips only the final
    `xy_to_hilbert` call; the centroid/extent loop above it is untouched, since
    `io/reader.py`'s `feature_metadata` computes the same `cx`/`cy`/`ext` in SQL and the two must
    agree row for row.
    """
    n_feat = len(geom.array)
    leaf, counts = geom.leaf, geom.counts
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
    if with_hilbert and keep.any():
        h[keep] = xy_to_hilbert(cx[keep], cy[keep])
    return h, ext, keep, lon, lat, finite


def _flatten_with_counts(cur):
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
