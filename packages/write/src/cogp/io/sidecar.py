"""Stage 1 of the streaming build: a cheap per-feature metadata pass.

The line/polygon path materialises everything - decoded coordinates, the whole
geometry - just to decide which LOD level each feature lands in and what order it
goes in. Measured on the real production path that costs ~2,667 B/feature
marginal, which extrapolates to ~43 GB for California's 16.1M buildings (the
geoparquet-tiling research repo's task brief for this stage). `feature_metadata`
produces one small row per feature instead - `feature_index`, `lod_input`, `cx`,
`cy`, `ext`, `renderable`, `npoints` (plus `length` for the class selector) - without
decoding geometry into Python at all: DuckDB's
spatial extension computes ST_Area/ST_XMin/ST_XMax/ST_YMin/ST_YMax/ST_NPoints
inside the scan, and only those numbers per feature ever reach pyarrow.

`renderable` reproduces `build/vertex.py`'s `_feature_stats` unrenderable rule
(fewer than 2 vertices, or any non-finite coordinate) entirely in SQL, as a
plain per-row scalar expression - no second pass, no JOIN: `ST_NPoints >= 2`
for the vertex-count half, and `isfinite(ST_Area(geom)) AND
isfinite(ST_Length(geom))` for the finiteness half. The expression itself lives in
io/sources.py (`renderable_expr`) because the in-memory ladder needs the identical
rule over the identical geometry - see that function's docstring.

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

`assign_levels` (Stage 2, build/vertex_stream.py) forces `lod_level =
NULL_LEVEL` for any row this marks unrenderable, exactly mirroring
`_write_geometry_artifact`'s `level[~keep] = NULL_LEVEL`.

`cx`/`cy` are the QUANTIZED BOUNDING-BOX CENTER (`core.quantize`'s int32 grid) -
NOT a true centroid, and NOT lon/lat doubles. This has to match
`build/vertex.py`'s in-memory `_feature_stats` exactly, because both paths sort
by the same Hilbert key and must produce the same order for the same input:

    x0, x1 = int(xs.min()), int(xs.max())     # quantized vertex extremes
    y0, y1 = int(ys.min()), int(ys.max())
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2    # BBOX CENTER, integer floor div

A true centroid (ST_Centroid) is a DIFFERENT point for any asymmetric feature -
computing one here would silently give the streaming and in-memory paths two
different sort orders for the same input. Do not "fix" this back to
ST_Centroid; there is deliberately no ST_Centroid call anywhere in this module.

`ext` is the same quantized bbox extent `build/vertex.py`'s `oversize_span` rule
needs (`max(x1-x0, y1-y0)`) - computed here from the SAME bbox corners as `cx`/
`cy`, so `assign_levels()` (Stage 2) needs no second DuckDB pass just for that;
it reads `ext` straight off this table.

This module never decodes WKB itself and must never replace io/prepare.py's
geoarrow decode path for the coordinates stage 2 actually needs - geoarrow is
1.5x faster than DuckDB for that. DuckDB's job here is scanning (and, in a later
stage, its spilling sort), not decoding.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.quantize import lonlat_to_xy
from .sources import connect, renderable_expr


def _detect_geometry_column(src, geometry_column):
    """Same precedence as io/geoparquet.py's _find_geometry_column: an explicit
    override, else GeoParquet's declared primary_column, else a literal
    'geometry', else 'wkb' for the plain-Parquet fixture convention io/sources.py's
    own tests use (no `geo` metadata at all)."""
    if geometry_column is not None:
        return geometry_column

    schema = pq.ParquetFile(str(src)).schema_arrow
    names = schema.names
    meta = schema.metadata or {}
    if b"geo" in meta:
        primary = json.loads(meta[b"geo"]).get("primary_column")
        if primary and primary in names:
            return primary
    if "geometry" in names:
        return "geometry"
    if "wkb" in names:
        return "wkb"
    raise ValueError(
        "no geometry column found: pass geometry_column explicitly. "
        f"File has {names}."
    )


def feature_metadata(src, *, selector="area", geometry_column=None, class_column=None,
                      threads=10, memory_limit="24GB"):
    """One small row per feature, in source row order: feature_index, lod_input,
    cx, cy, ext, renderable, npoints (and `length` for the class selector).

    `feature_index` is the 0-based position in the source file - the join key a
    later stage uses to re-associate this metadata with its feature.

    `selector="area"` (default): `lod_input` is `ST_Area(geometry)`, matching what
    `io/sources.py`'s `areas_from_wkb` returns for the same file - this is what
    `lod.feature.levels_by_area` consumes.

    `selector="class"`: `lod_input` carries `class_column`'s own values instead,
    and ST_Area is never computed - `lod.feature.levels_by_class` never looks at
    area, so computing it would be pure waste on exactly the datasets (road
    networks) where geometry can be largest. `class_column` is required in this
    case; there is no default taxonomy column name.

    `cx`/`cy`/`ext` are always computed regardless of selector - see the module
    docstring for exactly what they are (quantized bbox center / extent, NOT a
    centroid) and why. One DuckDB scan (`ST_XMin`/`ST_XMax`/`ST_YMin`/`ST_YMax`)
    produces the raw corners; the quantization and the center/extent arithmetic
    happen here in Python via `core.quantize.lonlat_to_xy`, matching
    `build/vertex.py`'s integer floor-division exactly.

    `renderable` is always computed too - see the module docstring for exactly
    what it means and why the finiteness half is checked via ST_Area/ST_Length
    rather than the bbox corners already computed here.

    `npoints` (ST_NPoints) is always carried out as its own column: it is what the
    byte-capped ladder charges 16 B against per vertex (`lod.feature.levels_by_bytes`),
    and `renderable` was already evaluating it, so this is one more reference to a
    scalar the scan computes anyway. `length` (ST_Length) is carried only for
    `selector="class"`, where it is the within-class tie-break
    (`lod.feature.rank_by_class`); the area selector would pay 8 B/feature of sidecar
    for a column it never reads, and 8 B/feature is 24 MB on the 2,957,071-row LA
    buildings file and 129 MB on California's 16,145,036 - exactly the kind of cost
    this module exists to refuse.

    The geometry column name is auto-detected (GeoParquet's declared
    primary_column, else 'geometry', else 'wkb') unless `geometry_column` is
    given explicitly.
    """
    if selector not in ("area", "class"):
        raise ValueError(f"unknown selector {selector!r}; expected 'area' or 'class'")
    if selector == "class" and class_column is None:
        raise ValueError(
            "selector='class' requires class_column: pass the name of the column "
            "to carry as lod_input. There is no default taxonomy column."
        )

    geom_col = _detect_geometry_column(src, geometry_column)
    # connect(spatial=True) disables DuckDB's own GeoParquet auto-conversion
    # (see io/sources.py's connect()), which is what lets the explicit
    # ST_GeomFromWKB() below work on real GeoParquet input.
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    src_str = str(src).replace("'", "''")
    geom_expr = f'ST_GeomFromWKB("{geom_col}")'
    lod_expr = f'ST_Area({geom_expr})' if selector == "area" else f'"{class_column}"'

    # `min_vertices=2` matches build/vertex.py's `_feature_stats` default exactly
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
               {renderable_expr(geom_expr)} AS renderable{length_col}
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
    # build/vertex_stream.py's assign_levels). Substitute 0.0 here purely to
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
        # A null geometry has a null ST_NPoints; 0 is what `build/vertex.py`'s
        # `_flatten_with_counts` sees for the same row, and such a row is
        # unrenderable anyway (`renderable=False` forces NULL_LEVEL).
        "npoints": t.column("npoints").fill_null(0).cast(pa.int64()),
    }
    if selector == "class":
        columns["length"] = t.column("length")
    return pa.table(columns)
