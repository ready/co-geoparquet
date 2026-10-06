"""One GeoParquet source file, read through one object.

One GeoParquet source file, read through one object.

The read side was five free functions that each took a path and each re-opened
the file. Measured on one streaming line/polygon build: the footer was read
four times, the geometry column resolved three times, and four DuckDB
connections opened. `threads` and `memory_limit` threaded through every one of
those signatures because each connection was built separately.

Holding the file once makes all of that structural rather than remembered: the
geometry column is resolved in `__init__`, the connection is created on first
use and reused, and the CRS is checked from the footer metadata in `__init__`
too - before any row data is read, so it covers every build, not just the ones
that happen to decode geometry along the way.

This module also holds the two rule sets the reader applies, which have no other
caller: which column carries the geometry and whether its declared CRS is usable
(`geometry_column_of`, `_check_crs`), and the Stage-1 metadata scan the streaming
build runs over it (`feature_metadata`, `renderable_expr`).

--- the geometry-column and CRS rules -------------------------------------------

Geometry-column selection and CRS rules for GeoParquet input.

Input is GeoParquet and nothing else: a geometry column plus `geo` file metadata.
`geometry_column_of` picks the geometry column by one precedence rule, and
`_check_crs`/`_crs_is_crs84` reject anything but lon/lat degrees (OGC:CRS84 /
EPSG:4326). Both are rules the reader applies on every path.

--- the Stage-1 sidecar scan ----------------------------------------------------

Stage 1 of the streaming build: a cheap per-feature metadata pass.

A naive line/polygon build would materialise everything - decoded coordinates,
the whole geometry - just to decide which LOD level each feature lands in and
what order it goes in. That whole-table approach measured ~2,667 B/feature
marginal, extrapolating to ~43 GB for California's 16.1M buildings
(docs/MEASUREMENTS.md, "Older measurements"). `feature_metadata`
avoids it: it produces one small row per feature instead - `feature_index`, `lod_input`, `cx`,
`cy`, `ext`, `renderable`, `npoints` (plus `length` for the class selector) - without
decoding geometry into Python at all: DuckDB's
spatial extension computes ST_Area/ST_XMin/ST_XMax/ST_YMin/ST_YMax/ST_NPoints
inside the scan, and only those numbers per feature ever reach pyarrow.

`renderable` reproduces `io/geometry.py`'s `GeoArrowGeometry.feature_stats` unrenderable
rule (fewer than 2 vertices, or any non-finite coordinate) entirely in SQL, as a
plain per-row scalar expression - no second pass, no JOIN: `ST_NPoints >= 2`
for the vertex-count half, and `isfinite(ST_Area(geom)) AND
isfinite(ST_Length(geom))` for the finiteness half. The expression itself is
this module's own `renderable_expr`, below - see its docstring.

Two things had to be verified empirically before trusting that finiteness
expression, both confirmed directly against hand-built WKB (every vertex
position, NaN and +/-Infinity, LineString/Polygon/MultiPolygon):

1. ST_XMin/ST_XMax/ST_YMin/ST_YMax (the bbox corners this module already
   computes) CANNOT be reused for the finiteness check - DuckDB's spatial bbox
   aggregation silently ignores a NaN vertex rather than propagating it (a
   comparison-based reduction: `<`/`>` are false for NaN, so it just never
   updates the running min/max). A ring with one NaN coordinate among four
   finite ones still returns a finite ST_XMin/ST_XMax computed from the other
   three.
2. ST_Area/ST_Length DO propagate NaN/Infinity, at any vertex position, in any
   ring or part of a Multi* geometry - because they're arithmetic reductions
   (a shoelace sum / a running hypot sum), not comparisons, and IEEE-754
   arithmetic propagates NaN through +, *, sqrt. ST_Area returns exactly 0.0
   (not NaN) for a LineString and vice versa for ST_Length on a Polygon - ONE
   of the two always "sees" the bad vertex through whichever geometry family
   actually contains it, so checking both together catches either family
   without knowing which one owns the failing coordinate.

An earlier version of this check used a `LATERAL`/`ST_Dump(ST_Points(...))`
per-vertex explosion (one row per VERTEX, ~34M for the real 2.96M-row LA
buildings file at ~11.6 vertices/feature) reduced via `GROUP BY`/`bool_and`.
It was CORRECT but not cheap: measured +2.1 GB of peak RSS at 400,000 features
over the same query without it - completely defeating this module's own
purpose. The ST_Area/ST_Length version measured +0 B of meaningfully
attributable RSS at the same scale (192.9 MB vs 194.4 MB baseline) and stayed
at 330 MB for the full 2,957,071-row file. Do not reintroduce a per-vertex
explosion here without re-measuring peak RSS against this baseline.

`assign_levels` (Stage 2, build/feature_builder.py) forces `lod_level =
NULL_LEVEL` for any row this marks unrenderable - the same rule `io/geometry.py`'s
`GeoArrowGeometry.feature_stats` applies through its own `keep` mask.

`cx`/`cy` are the QUANTIZED BOUNDING-BOX CENTER (`core.quantize`'s int32 grid) -
NOT a true centroid, and NOT lon/lat doubles. This has to match
`GeoArrowGeometry.feature_stats` exactly, because this SQL computation and that
numpy one both sort by the same Hilbert key and must produce the same row order
for the same input:

    x0, x1 = int(xs.min()), int(xs.max())     # quantized vertex extremes
    y0, y1 = int(ys.min()), int(ys.max())
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2    # BBOX CENTER, integer floor div

A true centroid (ST_Centroid) is a DIFFERENT point for any asymmetric feature -
computing one here would silently give this SQL computation and
`GeoArrowGeometry.feature_stats` two different sort orders for the same input.
Do not "fix" this back to ST_Centroid; there is deliberately no ST_Centroid
call anywhere in this module.

`ext` is the same quantized bbox extent the `oversize_span` rule in
`build/feature_builder.py`'s `assign_levels` needs (`max(x1-x0, y1-y0)`) -
computed here from the SAME bbox corners as `cx`/`cy`, so `assign_levels()`
(Stage 2) needs no second DuckDB pass just for that; it reads `ext` straight
off this table.

This module never decodes WKB itself and must never replace `io/geometry.py`'s
geoarrow decode path for the coordinates stage 2 actually needs - geoarrow is
3.5x faster than DuckDB for that (see `io/geometry.py`'s benchmark table).
DuckDB's job here is scanning (and, in a later stage, its spilling sort), not
decoding.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.quantize import SCALE, lonlat_to_xy
from ..lod.feature_selector import SELECTOR_NAMES

#: Web Mercator world width in metres: the order-31 grid spans exactly this.
MERCATOR_WORLD_M = 40075016.685578488
from .duckdb import connect as _connect
from .geometry import GeoArrowGeometry


GEO_METADATA_KEY = b"geo"

# Substrings that identify a declared CRS as OGC:CRS84 / EPSG:4326 (lon/lat degrees),
# the only CRS this pipeline understands: core/quantize.py's lonlat_to_xy quantizes
# degrees directly, with no reprojection step.
_ACCEPTED_CRS_MARKERS = ("CRS84", "4326")


def geometry_column_of(names, metadata, geometry_column=None, wkb_fallback=False):
    """Which column holds the geometry, by one precedence rule.

    Explicit override, else GeoParquet's declared `primary_column`, else a literal
    `geometry`, else -- only when `wkb_fallback` -- a literal `wkb`, which is the
    plain-Parquet convention for a file with no `geo` metadata at all.

    Takes the names and metadata rather than a table or a path: `GeoParquetReader.__init__`
    resolves this straight from the Parquet footer, before any row data is read or a
    connection opens. The precedence lives here once, checked by that one caller, rather
    than duplicated inline.
    """
    if geometry_column is not None:
        if geometry_column not in names:
            raise ValueError(
                f"geometry column {geometry_column!r} not found; file has {list(names)}")
        return geometry_column

    meta = metadata or {}
    if GEO_METADATA_KEY in meta:
        primary = json.loads(meta[GEO_METADATA_KEY]).get("primary_column")
        if primary and primary in names:
            return primary
    if "geometry" in names:
        return "geometry"
    if wkb_fallback and "wkb" in names:
        return "wkb"
    raise ValueError(
        "no geometry column found: the input must be GeoParquet (a geometry column "
        "plus 'geo' file metadata), or pass geometry_column explicitly. "
        f"File has {list(names)}.")


def _crs_is_crs84(crs):
    """Judge the TOP-LEVEL CRS identity only — never a nested value.

    GeoParquet 1.1 specifies `crs` as PROJJSON, a nested dict. A *projected*
    CRS's PROJJSON embeds its geographic base under `base_crs` — Web Mercator's
    base_crs is literally EPSG:4326 — so a naive substring/recursive search over
    the whole blob would match "4326" inside a projected CRS and wrongly accept
    it. Only the dict's own top-level `id` (or, failing that, `type`/`name`)
    counts; `base_crs`, `conversion`, etc. are never inspected.
    """
    if isinstance(crs, str):
        return any(marker in crs for marker in _ACCEPTED_CRS_MARKERS)

    if isinstance(crs, dict):
        # A projected CRS is precisely what must not pass, regardless of what
        # its base_crs says.
        if crs.get("type") == "ProjectedCRS":
            return False
        ident = crs.get("id")
        if isinstance(ident, dict):
            authority = ident.get("authority")
            code = ident.get("code")
            if authority == "OGC" and code == "CRS84":
                return True
            if authority == "EPSG" and code in (4326, "4326"):
                return True
            return False
        # Lenient fallback: no usable `id`, but a plain geographic CRS whose
        # name says WGS 84.
        if crs.get("type") == "GeographicCRS" and "WGS 84" in str(crs.get("name", "")):
            return True
        return False

    return False


def _check_crs(metadata, col):
    """Reject any declared CRS other than OGC:CRS84 / EPSG:4326.

    Accepts: no `geo` metadata, no per-column entry, an explicit `null`/`None`
    (per the GeoParquet spec, absent-or-null both mean CRS84), a CRS string
    naming CRS84/4326, or a PROJJSON dict whose own top-level identity is
    CRS84/4326 (see `_crs_is_crs84`). Anything else — most commonly a projected
    CRS such as EPSG:3857 — is rejected: this pipeline assumes lon/lat degrees
    (core/quantize.py's lonlat_to_xy does no reprojection) and would otherwise
    silently quantize projected coordinates into garbage.
    """
    meta = metadata or {}
    if GEO_METADATA_KEY not in meta:
        return
    geo = json.loads(meta[GEO_METADATA_KEY])
    crs = geo.get("columns", {}).get(col, {}).get("crs")
    if crs is None:
        return
    if _crs_is_crs84(crs):
        return
    raise ValueError(
        f"input CRS {crs!r} is not supported: co-geoparquet assumes lon/lat degrees "
        "(OGC:CRS84 / EPSG:4326). Reproject before building, e.g. in DuckDB: "
        "ST_Transform(geom, 'EPSG:3857', 'EPSG:4326')."
    )


#: `io/geometry.py`'s `GeoArrowGeometry.feature_stats` unrenderable threshold, in
#: SQL's copy of that rule. Not a parameter there either - see its signature.
_MIN_VERTICES = 2


def renderable_expr(geom_expr, min_vertices=_MIN_VERTICES):
    """SQL for `io/geometry.py`'s `GeoArrowGeometry.feature_stats` unrenderable rule - fewer than
    `min_vertices` vertices, or any non-finite coordinate - as one per-row scalar
    expression over `geom_expr`.

    Used by `feature_metadata`, below - the streaming path's single scan for
    the byte-capped ladder's renderability check.

    See this module's own docstring for why the finiteness half is
    ST_Area/ST_Length rather than the bbox corners (DuckDB's bbox aggregation
    silently swallows a NaN vertex) and why a per-vertex explosion is the wrong
    trade even though it would also be correct.
    """
    return (f"(ST_NPoints({geom_expr}) >= {min_vertices}"
            f" AND isfinite(ST_Area({geom_expr}))"
            f" AND isfinite(ST_Length({geom_expr})))")


def feature_metadata(con, src, geom_col, *, selector="area", class_column=None):
    """One small row per feature, in source row order: feature_index, lod_input,
    cx, cy, ext, renderable, npoints (and `length` for the class selector).

    `feature_index` is the 0-based position in the source file - the join key a
    later stage uses to re-associate this metadata with its feature.

    `selector="area"` (default): `lod_input` is `ST_Area(geometry)` - this is what
    `lod.AreaSelector` consumes.

    `selector="class"`: `lod_input` carries `class_column`'s own values instead,
    and ST_Area is never computed - `lod.ClassSelector` never looks at
    area, so computing it would be pure waste on exactly the datasets (road
    networks) where geometry can be largest. `class_column` is required in this
    case; there is no default taxonomy column name.

    `selector="stroke"`: `lod_input` is the length in order-31 GRID units (Web Mercator
    metres, rescaled), because `lod.StrokeSelector` turns it into a `vertex_err` code and
    those are grid units. Eight more int64 columns, `end_0`..`end_7`, carry each
    LineString's first, second, second-to-last and last vertex on the quantized grid
    (x, y each) - all `lod.build_strokes` needs to chain segments at shared nodes. They
    are -1 for anything that is not a LineString.

    `cx`/`cy`/`ext` are always computed regardless of selector - see the module
    docstring for exactly what they are (quantized bbox center / extent, NOT a
    centroid) and why. One DuckDB scan (`ST_XMin`/`ST_XMax`/`ST_YMin`/`ST_YMax`)
    produces the raw corners; the quantization and the center/extent arithmetic
    happen here in Python via `core.quantize.lonlat_to_xy`, matching
    `GeoArrowGeometry.feature_stats`'s integer floor-division exactly.

    `renderable` is always computed too - see the module docstring for exactly
    what it means and why the finiteness half is checked via ST_Area/ST_Length
    rather than the bbox corners already computed here.

    `npoints` (ST_NPoints) is always carried out as its own column: it is what the
    byte-capped ladder charges 16 B against per vertex (`lod.Ladder.cut_by_bytes`),
    and `renderable` was already evaluating it, so this is one more reference to a
    scalar the scan computes anyway. `length` (ST_Length) is carried only for
    `selector="class"`, where it is the within-class tie-break
    (`lod.ClassSelector.rank`); the area selector would pay 8 B/feature of sidecar
    for a column it never reads, and 8 B/feature is 24 MB on the 2,957,071-row LA
    buildings file and 129 MB on California's 16,145,036 - exactly the kind of cost
    this module exists to refuse.

    `con` and `geom_col` are supplied by the caller (`io/reader.py`'s
    `GeoParquetReader.sidecar`, in production) rather than built here: the
    column is resolved once, in the reader's `__init__`, and the connection is
    the reader's own, opened on first use and reused across scans.
    `con` must have the spatial extension loaded and
    `enable_geoparquet_conversion` off (`io/duckdb.py`'s `connect(spatial=True)`),
    which is what lets the explicit `ST_GeomFromWKB()` below work on real
    GeoParquet input.
    """
    if selector not in SELECTOR_NAMES:
        raise ValueError(f"unknown selector {selector!r}; expected one of {SELECTOR_NAMES}")
    if selector == "class" and class_column is None:
        raise ValueError(
            "selector='class' requires class_column: pass the name of the column "
            "to carry as lod_input. There is no default taxonomy column."
        )

    src_str = str(src).replace("'", "''")
    geom_expr = f'ST_GeomFromWKB("{geom_col}")'
    mercator = f"ST_Transform({geom_expr}, 'EPSG:4326', 'EPSG:3857', always_xy := true)"
    lod_expr = {"area": f'ST_Area({geom_expr})',
                "class": f'"{class_column}"',
                "stroke": f"ST_Length({mercator}) * {SCALE / MERCATOR_WORLD_M!r}",
                }[selector]
    ends_col = ""
    if selector == "stroke":
        n = f"ST_NPoints({geom_expr})::INTEGER"
        pts = [f"ST_PointN({geom_expr}, 1)", f"ST_PointN({geom_expr}, 2)",
               f"ST_PointN({geom_expr}, {n} - 1)", f"ST_PointN({geom_expr}, {n})"]
        ends_col = "".join(f", ST_X({p}) AS end_lon_{k}, ST_Y({p}) AS end_lat_{k}"
                           for k, p in enumerate(pts))

    # `min_vertices=2` matches `GeoArrowGeometry.feature_stats`'s default exactly
    # (not exposed as a parameter there either - see its docstring/signature).
    # `renderable` is a plain per-row scalar expression, no JOIN or second pass
    # - see the module docstring for why ST_Area/ST_Length (not the bbox
    # corners already being computed) is what makes the finiteness half work,
    # and why a per-vertex explosion (an earlier version of this query) is
    # the wrong trade here even though it would also be correct.
    length_col = (f", ST_Length({geom_expr}) AS length" if selector == "class" else "")
    query = f"""
        SELECT row_number() OVER () - 1        AS feature_index,
               {lod_expr}                      AS lod_input,
               ST_XMin({geom_expr}) AS lon_min, ST_XMax({geom_expr}) AS lon_max,
               ST_YMin({geom_expr}) AS lat_min, ST_YMax({geom_expr}) AS lat_max,
               ST_NPoints({geom_expr}) AS npoints,
               {renderable_expr(geom_expr)} AS renderable{length_col}{ends_col}
        FROM read_parquet('{src_str}')
    """
    t = con.execute(query).to_arrow_table()

    lon_min = np.asarray(t.column("lon_min").to_pylist(), dtype=np.float64)
    lon_max = np.asarray(t.column("lon_max").to_pylist(), dtype=np.float64)
    lat_min = np.asarray(t.column("lat_min").to_pylist(), dtype=np.float64)
    lat_max = np.asarray(t.column("lat_max").to_pylist(), dtype=np.float64)

    # An empty geometry's bbox corners come back NULL from DuckDB -> NaN here.
    # cx/cy/ext for such a row are never used downstream: `renderable=False`
    # (npoints=0 < 2) forces NULL_LEVEL regardless of any of these values (see
    # build/feature_builder.py's assign_levels). Substitute 0.0 here purely to
    # keep lonlat_to_xy's arithmetic finite - not a correctness fix, a no-op
    # for rows whose cx/cy/ext are already dead values.
    if not (np.isfinite(lon_min).all() and np.isfinite(lon_max).all()
            and np.isfinite(lat_min).all() and np.isfinite(lat_max).all()):
        lon_min = np.nan_to_num(lon_min, nan=0.0)
        lon_max = np.nan_to_num(lon_max, nan=0.0)
        lat_min = np.nan_to_num(lat_min, nan=0.0)
        lat_max = np.nan_to_num(lat_max, nan=0.0)

    # x increases with longitude; y DEcreases with latitude (Web Mercator, north
    # is toward y=0) - so the true x-span is qx(lon_max) - qx(lon_min), but the
    # true y-span (and the y half of the pair below) comes from qy(lat_min) vs
    # qy(lat_max), not the other way round. Addition is commutative, so this
    # ordering doesn't matter for cx/cy - only `ext`'s subtraction cares.
    x0, y_at_lat_min = lonlat_to_xy(lon_min, lat_min)
    x1, y_at_lat_max = lonlat_to_xy(lon_max, lat_max)
    cx = (x0.astype(np.int64) + x1.astype(np.int64)) // 2
    cy = (y_at_lat_min.astype(np.int64) + y_at_lat_max.astype(np.int64)) // 2
    ext = np.maximum(x1.astype(np.int64) - x0.astype(np.int64),
                     y_at_lat_min.astype(np.int64) - y_at_lat_max.astype(np.int64))

    columns = {
        "feature_index": t.column("feature_index").cast(pa.int64()),
        "lod_input": t.column("lod_input"),
        "cx": pa.array(cx, type=pa.int64()),
        "cy": pa.array(cy, type=pa.int64()),
        "ext": pa.array(ext, type=pa.int64()),
        "renderable": t.column("renderable"),
        # A null geometry has a null ST_NPoints; 0 is what `io/geometry.py`'s
        # `GeoArrowGeometry.counts` sees for the same row, and such a row is
        # unrenderable anyway (`renderable=False` forces NULL_LEVEL).
        "npoints": t.column("npoints").fill_null(0).cast(pa.int64()),
    }
    if selector == "class":
        columns["length"] = t.column("length")
    if selector == "stroke":
        for k in range(4):
            lon = np.asarray(t.column(f"end_lon_{k}").to_pylist(), dtype=np.float64)
            lat = np.asarray(t.column(f"end_lat_{k}").to_pylist(), dtype=np.float64)
            ok = np.isfinite(lon) & np.isfinite(lat)
            qx, qy = lonlat_to_xy(np.where(ok, lon, 0.0), np.where(ok, lat, 0.0))
            columns[f"end_{2 * k}"] = pa.array(np.where(ok, qx, -1).astype(np.int64))
            columns[f"end_{2 * k + 1}"] = pa.array(np.where(ok, qy, -1).astype(np.int64))
    return pa.table(columns)


class GeoParquetReader:
    """A GeoParquet file: its identity, its connection, and the scans over it.

    Construct one per source file and let it live as long as the build. It is a
    context manager; `close()` releases the DuckDB connection, and a reader that
    was only asked for `schema` or `geometry_column` never opened one.
    """

    def __init__(self, path, *, geometry_column=None, threads=10,
                 memory_limit="24GB"):
        self.path = path
        self._threads = threads
        self._memory_limit = memory_limit
        self._con = None
        self._depth = None
        self._geom_type = None

        # The footer, and nothing else: resolving the column and validating the
        # CRS must not cost a scan, because every caller does both. Kept (not
        # discarded) so `depth` and `batches()` reuse this one `ParquetFile`
        # instead of re-opening the footer.
        self._pf = pq.ParquetFile(str(path))
        self.schema = self._pf.schema_arrow
        # `wkb_fallback` is on: a plain Parquet with a `wkb` column and no `geo`
        # metadata is a convention this package's own inputs use.
        self.geometry_column = geometry_column_of(
            self.schema.names, self.schema.metadata, geometry_column,
            wkb_fallback=True)
        _check_crs(self.schema.metadata, self.geometry_column)

    @property
    def connection(self):
        """The DuckDB connection, created on first use and reused after.

        `spatial=True` unconditionally: `sidecar()`'s scan genuinely needs it,
        and it is the only thing left on this class that opens a connection at
        all (`depth` answers itself from the Parquet file directly, no DuckDB
        involved - see `depth`'s docstring).
        """
        if self._con is None:
            self._con = _connect(threads=self._threads,
                                 memory_limit=self._memory_limit, spatial=True)
        return self._con

    @property
    def depth(self):
        """GeoArrow list-nesting depth: 0 points, 1 lines, 2 polygons.

        A single-row batch read directly off the `ParquetFile` already opened
        in `__init__` - the row grain is a property of the column's type, so
        one feature settles it, and decoding the file to find out is exactly
        the cost the streaming path exists to avoid. No DuckDB connection: the
        old implementation routed this through a `LIMIT 1` DuckDB query, which
        meant every point build (`pipeline.build()` calls `depth` before
        picking a pipeline) newly required the `spatial` extension to be
        installable, for a query that never called an ST_* function. This
        needs neither `spatial` nor DuckDB at all.

        Raises a clean `ValueError` on an empty geometry column, rather than
        letting an empty batch reach `GeoArrowGeometry.from_wkb`'s GeoArrow
        decode: that fails with an opaque `AttributeError` ("'DataType' object
        has no attribute 'spec'") on zero rows, since there is no geometry to
        infer a type from.
        """
        if self._depth is None:
            batch = next(self._pf.iter_batches(
                batch_size=1, columns=[self.geometry_column]), None)
            if batch is None or batch.num_rows == 0:
                raise ValueError(
                    f"{self.path}: geometry column {self.geometry_column!r} is empty")
            wkb = np.asarray(batch.column(0).to_pylist(), dtype=object)
            geom = GeoArrowGeometry.from_wkb(wkb)
            self._depth, self._geom_type = geom.depth, geom.geom_type
        return self._depth

    @property
    def geom_type(self):
        """The GeoParquet geometry family of the first feature, e.g. `"LineString"` or
        `"MultiPolygon"`: the same one-row peek as `depth`, which tells a depth-2
        MultiLineString apart from a Polygon."""
        if self._depth is None:
            self.depth
        return self._geom_type

    def sidecar(self, *, selector="area", class_column=None):
        """One small row per feature - see `io/reader.py`'s module docstring."""
        return feature_metadata(self.connection, self.path,
                                self.geometry_column, selector=selector,
                                class_column=class_column)

    def batches(self, batch_rows=200_000):
        """Source rows in batches, in file order, geometry column included.

        Reuses the `ParquetFile` opened in `__init__` rather than re-opening
        the footer - `iter_batches` still returns a fresh iterator each call,
        so repeated calls each scan from the start.
        """
        return self._pf.iter_batches(batch_size=batch_rows)

    def close(self):
        if self._con is not None:
            self._con.close()
            self._con = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False
