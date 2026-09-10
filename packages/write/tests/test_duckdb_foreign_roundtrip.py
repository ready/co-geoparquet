"""Task 19: prove the output of `co_geoparquet.build()` is genuinely readable by a
foreign tool, not just self-consistent with our own manifest/schema checks.

Every previous DuckDB-touching test either checked WKB output (already
"real" GeoParquet, easy to justify) or explicitly punted on an automated
GeoArrow check to avoid a network-dependent `INSTALL ... FROM community` in
the suite — see `tests/test_encodings.py`'s module docstring and
`tests/test_stream_geoarrow_geoparquet.py`'s section 4 comment. Neither file
asserts on round-tripped coordinate *values*, an attribute column, or a full
input-file -> build -> read-back cycle.

This file does that, keeping the same offline-safe convention:

  - WKB round-trip: unconditional. Core `spatial` is bundled behaviour, and
    the suite already depends on `INSTALL spatial; LOAD spatial;` working
    offline once cached (test_stream_geoarrow_geoparquet.py does the same).
  - GeoArrow round-trip: coordinate/row-count/attribute checks are also
    unconditional — a GeoArrow `struct<x,y>` (or nested list-of-struct, for
    polygons) column is just typed Parquet, and DuckDB's core Parquet reader
    navigates struct/list fields with plain SQL (`geometry.x`, `geometry[1]`)
    with no extension at all. Only recognizing the struct as a *geometry*
    (getting `'POINT'`/`'POLYGON'` out of `ST_GeometryType`) needs the
    community `duck_geoarrow` extension — that one test tries
    `INSTALL duck_geoarrow FROM community` in a try/except and calls
    `pytest.skip()` with a clear reason if it cannot install, per the task
    instructions (not `xfail`, not a silent pass).

Rows are reordered by `(lod_level, hilbert)` during the build, so every check
here joins output rows back to input rows via an attribute column
(`id`/`name`) rather than comparing by position — see `pipeline.py`'s
`FeaturePipeline`/`VertexPipeline` docstrings and the task-19 brief.
"""
import json
import math

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, Polygon, to_wkb
from shapely import wkb as shapely_wkb

import co_geoparquet
from co_geoparquet.cli import main as cli_main

#: Web Mercator quantization is documented (core/quantize.py) as 18.7 mm at
#: the equator. This is the ceiling we assert against for POINT round-trips
#: (which go through FeaturePipeline's int32 quantize/de-quantize); measured
#: deviation over the fixtures below tops out around 10-11 mm, comfortably
#: inside it. Line/polygon vertices are never quantized (build/vertex.py
#: keeps full double precision - see its `_reconstruct_simple_geometry`
#: docstring), so those assertions use an exact/near-exact tolerance instead.
_POINT_TOLERANCE_MM = 18.7
_POINT_TOLERANCE_ASSERT_MM = 20.0  # small headroom over the documented bound


def _mm_deviation(lon_in, lat_in, lon_out, lat_out):
    """Great-circle-ish planar approximation of the distance between an input
    and output lon/lat pair, in millimeters — good enough at this tolerance."""
    lat_rad = math.radians(lat_in)
    dx_m = (lon_out - lon_in) * 111_320.0 * math.cos(lat_rad)
    dy_m = (lat_out - lat_in) * 111_320.0
    return math.hypot(dx_m, dy_m) * 1000.0


_GEO_META_TEMPLATE = {"version": "1.1.0", "primary_column": "geometry",
                      "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _write_point_geoparquet(path, n=300, seed=41):
    """A real GeoParquet point file: WKB geometry, an `id` join key, and a
    `category` attribute column independent of geometry or id."""
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    ids = np.arange(n, dtype=np.int64)
    categories = np.array([f"cat_{i % 5}" for i in range(n)])
    t = pa.table({
        "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)], pa.binary()),
        "id": pa.array(ids),
        "category": pa.array(categories),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_GEO_META_TEMPLATE)}), path)
    return path, {int(i): (float(a), float(b), str(c))
                  for i, a, b, c in zip(ids, lon, lat, categories)}


def _write_polygon_geoparquet(path, n=220, seed=23):
    """A real GeoParquet polygon file: WKB geometry (simple rectangles, no
    holes), an `id` join key, and a `category` attribute column."""
    rng = np.random.default_rng(seed)
    ids = np.arange(n, dtype=np.int64)
    categories = np.array([f"cat_{i % 5}" for i in range(n)])
    polys = []
    first_vertex = {}
    for i in range(n):
        cx = rng.uniform(-122.5, -117.9)
        cy = rng.uniform(32.6, 38.0)
        s = rng.uniform(0.01, 0.05)
        ring = [(cx, cy), (cx + s, cy), (cx + s, cy + s), (cx, cy + s), (cx, cy)]
        polys.append(Polygon(ring))
        first_vertex[int(ids[i])] = ring[0]
    t = pa.table({
        "geometry": pa.array([to_wkb(p) for p in polys], pa.binary()),
        "id": pa.array(ids),
        "category": pa.array(categories),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_GEO_META_TEMPLATE)}), path)
    cat_map = {int(i): str(c) for i, c in zip(ids, categories)}
    return path, first_vertex, cat_map


def _assert_geo_metadata_well_formed(parquet_path, expect_primary="geometry"):
    meta = pq.ParquetFile(str(parquet_path)).metadata.metadata
    assert meta is not None and b"geo" in meta, "output Parquet is missing `geo` file metadata"
    geo = json.loads(meta[b"geo"])
    assert "version" in geo and geo["version"]
    assert geo["primary_column"] == expect_primary
    assert expect_primary in geo["columns"]
    assert "encoding" in geo["columns"][expect_primary]
    return geo


# ---------------------------------------------------------------------------
# 1. Points, WKB encoding: real GeoParquet in -> co_geoparquet.build -> DuckDB core
#    `spatial` reads it back. In-memory and streaming build paths.
# ---------------------------------------------------------------------------

class TestPointRoundTripWKB:
    @pytest.fixture(params=[False, True], ids=["in_memory", "streaming"])
    def built(self, request, tmp_path):
        src, truth = _write_point_geoparquet(tmp_path / "src.parquet")
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="wkb", row_group_size=64,
                      streaming=request.param)
        return r, truth

    def test_row_count_matches_input(self, built):
        r, truth = built
        assert r.rows == len(truth)

    def test_geometry_type_is_point(self, built):
        r, truth = built
        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{r.parquet}') GROUP BY 1 ORDER BY 1
        """).fetchall()
        print("DuckDB ST_GeometryType (point, WKB):", rows)
        assert rows == [("POINT", len(truth))]

    def test_coordinates_round_trip_within_quantization_tolerance(self, built):
        r, truth = built
        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT id, ST_X(geometry) AS x, ST_Y(geometry) AS y
            FROM read_parquet('{r.parquet}')
        """).fetchall()
        assert len(rows) == len(truth)
        max_mm = 0.0
        for rid, x_out, y_out in rows:
            x_in, y_in, _cat = truth[rid]
            max_mm = max(max_mm, _mm_deviation(x_in, y_in, x_out, y_out))
        print(f"max point coordinate deviation (WKB): {max_mm:.3f} mm "
              f"(documented tolerance {_POINT_TOLERANCE_MM} mm)")
        assert max_mm < _POINT_TOLERANCE_ASSERT_MM

    def test_attribute_column_survives(self, built):
        r, truth = built
        con = duckdb.connect()
        rows = con.execute(f"SELECT id, category FROM read_parquet('{r.parquet}')").fetchall()
        assert len(rows) == len(truth)
        for rid, cat_out in rows:
            assert cat_out == truth[rid][2]

    def test_geo_metadata_well_formed(self, built):
        r, _truth = built
        geo = _assert_geo_metadata_well_formed(r.parquet)
        assert geo["columns"]["geometry"]["encoding"] == "WKB"


# ---------------------------------------------------------------------------
# 2. Points, GeoArrow encoding (the default): coordinate/attribute/metadata
#    checks need no extension at all - a struct<x,y> column is read with
#    plain SQL. In-memory and streaming build paths.
# ---------------------------------------------------------------------------

class TestPointRoundTripGeoArrow:
    @pytest.fixture(params=[False, True], ids=["in_memory", "streaming"])
    def built(self, request, tmp_path):
        src, truth = _write_point_geoparquet(tmp_path / "src.parquet")
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="geoarrow", row_group_size=64,
                      streaming=request.param)
        return r, truth

    def test_row_count_matches_input(self, built):
        r, truth = built
        assert r.rows == len(truth)

    def test_coordinates_round_trip_within_quantization_tolerance(self, built):
        r, truth = built
        con = duckdb.connect()
        rows = con.execute(f"""
            SELECT id, geometry.x AS x, geometry.y AS y
            FROM read_parquet('{r.parquet}')
        """).fetchall()
        assert len(rows) == len(truth)
        max_mm = 0.0
        for rid, x_out, y_out in rows:
            x_in, y_in, _cat = truth[rid]
            max_mm = max(max_mm, _mm_deviation(x_in, y_in, x_out, y_out))
        print(f"max point coordinate deviation (GeoArrow, plain struct access): "
              f"{max_mm:.3f} mm (documented tolerance {_POINT_TOLERANCE_MM} mm)")
        assert max_mm < _POINT_TOLERANCE_ASSERT_MM

    def test_attribute_column_survives(self, built):
        r, truth = built
        con = duckdb.connect()
        rows = con.execute(f"SELECT id, category FROM read_parquet('{r.parquet}')").fetchall()
        assert len(rows) == len(truth)
        for rid, cat_out in rows:
            assert cat_out == truth[rid][2]

    def test_geo_metadata_well_formed(self, built):
        r, _truth = built
        geo = _assert_geo_metadata_well_formed(r.parquet)
        assert geo["columns"]["geometry"]["encoding"] == "point"


# ---------------------------------------------------------------------------
# 3. Polygons, WKB encoding: the line/polygon grain, real GeoParquet in ->
#    co_geoparquet.build -> DuckDB core `spatial` reads it back. In-memory and
#    streaming (VertexPipeline) build paths.
# ---------------------------------------------------------------------------

class TestPolygonRoundTripWKB:
    @pytest.fixture(params=[False, True], ids=["in_memory", "streaming"])
    def built(self, request, tmp_path):
        src, first_vertex, cat_map = _write_polygon_geoparquet(tmp_path / "src.parquet")
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="wkb", row_group_size=32,
                      streaming=request.param)
        return r, first_vertex, cat_map

    def test_row_count_matches_input(self, built):
        r, first_vertex, _cat_map = built
        assert r.rows == len(first_vertex)

    def test_geometry_type_is_polygon(self, built):
        r, first_vertex, _cat_map = built
        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{r.parquet}') GROUP BY 1 ORDER BY 1
        """).fetchall()
        print("DuckDB ST_GeometryType (polygon, WKB):", rows)
        assert rows == [("POLYGON", len(first_vertex))]

    def test_coordinates_round_trip_exactly(self, built):
        """Vertex coordinates are never quantized (see module docstring), so
        this is a near-exact comparison, not a ~18.7mm-tolerance one."""
        r, first_vertex, _cat_map = built
        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT id,
                   ST_X(ST_PointN(ST_ExteriorRing(geometry), 1)) AS x0,
                   ST_Y(ST_PointN(ST_ExteriorRing(geometry), 1)) AS y0
            FROM read_parquet('{r.parquet}')
        """).fetchall()
        assert len(rows) == len(first_vertex)
        max_mm = 0.0
        for rid, x_out, y_out in rows:
            x_in, y_in = first_vertex[rid]
            max_mm = max(max_mm, _mm_deviation(x_in, y_in, x_out, y_out))
        print(f"max polygon vertex deviation (WKB): {max_mm:.6f} mm (expect ~0, unquantized)")
        assert max_mm < 0.001  # sub-micrometer: float64 round-trip noise only

    def test_attribute_column_survives(self, built):
        r, _first_vertex, cat_map = built
        con = duckdb.connect()
        rows = con.execute(f"SELECT id, category FROM read_parquet('{r.parquet}')").fetchall()
        assert len(rows) == len(cat_map)
        for rid, cat_out in rows:
            assert cat_out == cat_map[rid]

    def test_geo_metadata_well_formed(self, built):
        r, _first_vertex, _cat_map = built
        geo = _assert_geo_metadata_well_formed(r.parquet)
        assert geo["columns"]["geometry"]["encoding"] == "WKB"
        assert geo["columns"]["geometry"]["geometry_types"] == ["Polygon"]


# ---------------------------------------------------------------------------
# 4. Polygons, GeoArrow encoding: nested list<list<struct<x,y>>> read with
#    plain SQL positional indexing (`geometry[1][1].x`) - no extension.
# ---------------------------------------------------------------------------

class TestPolygonRoundTripGeoArrow:
    @pytest.fixture(params=[False, True], ids=["in_memory", "streaming"])
    def built(self, request, tmp_path):
        src, first_vertex, cat_map = _write_polygon_geoparquet(tmp_path / "src.parquet")
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="geoarrow", row_group_size=32,
                      streaming=request.param)
        return r, first_vertex, cat_map

    def test_row_count_matches_input(self, built):
        r, first_vertex, _cat_map = built
        assert r.rows == len(first_vertex)

    def test_coordinates_round_trip_exactly(self, built):
        r, first_vertex, _cat_map = built
        con = duckdb.connect()
        rows = con.execute(f"""
            SELECT id, geometry[1][1].x AS x0, geometry[1][1].y AS y0
            FROM read_parquet('{r.parquet}')
        """).fetchall()
        assert len(rows) == len(first_vertex)
        max_mm = 0.0
        for rid, x_out, y_out in rows:
            x_in, y_in = first_vertex[rid]
            max_mm = max(max_mm, _mm_deviation(x_in, y_in, x_out, y_out))
        print(f"max polygon vertex deviation (GeoArrow, plain nested access): "
              f"{max_mm:.6f} mm (expect ~0, unquantized)")
        assert max_mm < 0.001

    def test_attribute_column_survives(self, built):
        r, _first_vertex, cat_map = built
        con = duckdb.connect()
        rows = con.execute(f"SELECT id, category FROM read_parquet('{r.parquet}')").fetchall()
        assert len(rows) == len(cat_map)
        for rid, cat_out in rows:
            assert cat_out == cat_map[rid]

    def test_geo_metadata_well_formed(self, built):
        r, _first_vertex, _cat_map = built
        geo = _assert_geo_metadata_well_formed(r.parquet)
        assert geo["columns"]["geometry"]["geometry_types"] == ["Polygon"]


# ---------------------------------------------------------------------------
# 5. GeoArrow *semantic* geometry-type recognition via the community
#    `duck_geoarrow` extension (`ST_GeomFromGeoArrowPoint` /
#    `ST_GeomFromGeoArrowPolygon`, feeding core `spatial`'s ST_GeometryType).
#    This is the network-dependent check test_encodings.py and
#    test_stream_geoarrow_geoparquet.py both explicitly declined to automate.
#    It SKIPS (not xfail, not a silent pass) with a clear reason if the
#    community extension cannot be installed - e.g. no network access.
# ---------------------------------------------------------------------------

def _load_duck_geoarrow(con):
    """`INSTALL duck_geoarrow FROM community; LOAD duck_geoarrow;`, wrapped so
    a network failure (or any install failure) turns into a pytest skip with
    the underlying error message attached, rather than a suite failure or a
    silently-passed test. Also loads core `spatial`, since `ST_GeometryType`
    on the reconstructed geometry lives there, not in duck_geoarrow itself."""
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute("INSTALL duck_geoarrow FROM community; LOAD duck_geoarrow;")
    except Exception as exc:  # noqa: BLE001 - any install/load failure -> skip
        pytest.skip(
            f"duck_geoarrow community extension unavailable (no network access, or "
            f"install failed): {type(exc).__name__}: {exc}"
        )


class TestGeoArrowSemanticTypeViaDuckGeoArrow:
    def test_point_geoarrow_recognized_as_point_geometry(self, tmp_path):
        src, truth = _write_point_geoparquet(tmp_path / "src.parquet", n=60)
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="geoarrow", row_group_size=32)

        con = duckdb.connect()
        _load_duck_geoarrow(con)
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(ST_GeomFromGeoArrowPoint(geometry))::VARCHAR AS t,
                   count(*) AS n
            FROM read_parquet('{r.parquet}') GROUP BY 1 ORDER BY 1
        """).fetchall()
        print("duck_geoarrow ST_GeomFromGeoArrowPoint -> ST_GeometryType:", rows)
        assert rows == [("POINT", len(truth))]

    def test_polygon_geoarrow_recognized_as_polygon_geometry(self, tmp_path):
        src, first_vertex, _cat_map = _write_polygon_geoparquet(tmp_path / "src.parquet", n=40)
        out = tmp_path / "out.parquet"
        r = co_geoparquet.build(src, out, encoding="geoarrow", row_group_size=32)

        con = duckdb.connect()
        _load_duck_geoarrow(con)
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(ST_GeomFromGeoArrowPolygon(geometry))::VARCHAR AS t,
                   count(*) AS n
            FROM read_parquet('{r.parquet}') GROUP BY 1 ORDER BY 1
        """).fetchall()
        print("duck_geoarrow ST_GeomFromGeoArrowPolygon -> ST_GeometryType:", rows)
        assert rows == [("POLYGON", len(first_vertex))]


# ---------------------------------------------------------------------------
# 6. The CLI entry point (`co-geoparquet build ...`), not only the Python API -
#    invoked in-process via `cli.main(argv)`, per the task instructions.
# ---------------------------------------------------------------------------

class TestCliBuildRoundTripsThroughDuckDB:
    def test_cli_build_point_wkb_readable_by_duckdb(self, tmp_path, capsys):
        src, truth = _write_point_geoparquet(tmp_path / "src.parquet", n=200)
        out = tmp_path / "out.parquet"
        rc = cli_main(["build", str(src), str(out), "--encoding", "wkb",
                       "--row-group-size", "50"])
        assert rc == 0

        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        type_rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{out}') GROUP BY 1 ORDER BY 1
        """).fetchall()
        assert type_rows == [("POINT", len(truth))]

        coord_rows = con.execute(f"""
            SELECT id, ST_X(geometry) AS x, ST_Y(geometry) AS y FROM read_parquet('{out}')
        """).fetchall()
        assert len(coord_rows) == len(truth)
        max_mm = max(_mm_deviation(*truth[rid][:2], x, y) for rid, x, y in coord_rows)
        print(f"CLI build round-trip max point deviation: {max_mm:.3f} mm")
        assert max_mm < _POINT_TOLERANCE_ASSERT_MM

        geo = _assert_geo_metadata_well_formed(out)
        assert geo["columns"]["geometry"]["encoding"] == "WKB"
