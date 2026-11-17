"""Behaviours that had drifted between co-geoparquet's build paths.

Found by auditing the two build paths (point streaming in this module, geometry
streaming in `build/geometry_builder.py`) against each other: the same logic
written separately drifts silently. The five tests below cover what auditing
found.
"""
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, to_wkb

from co_geoparquet.build.point_builder import PointBuilder
from co_geoparquet.pipeline import PointConfig


def _ingested(write_points, path, n):
    """`n` GeoParquet points over California."""
    rng = np.random.default_rng(4)
    return write_points(path, rng.uniform(-122.0, -118.0, n), rng.uniform(33.0, 38.0, n))


def test_empty_input_says_so_instead_of_raising_AttributeError(tmp_path, write_points):
    """The geometry streaming path already raised this; the point one crashed on `None`."""
    src = _ingested(write_points, tmp_path / "empty.parquet", 0)
    with pytest.raises(ValueError, match="input stream was empty"):
        PointBuilder(PointConfig(out_parquet=str(tmp_path / "o.parquet"), out_manifest=str(tmp_path / "o.gpqm"))).build(src)


def test_a_failed_build_leaves_nothing_beside_the_output(tmp_path, monkeypatch, write_points):
    """Levels are assigned inside the build's DuckDB connection, so there is no temp file
    to leak - this used to be a `.lod.tmp` sidecar, removed only on the success path.
    Forces a failure in the middle of level assignment and checks the directory holds
    nothing but the input afterwards."""
    src = _ingested(write_points, tmp_path / "src.parquet", 500)

    from co_geoparquet import lod

    def _boom(*a, **kw):
        raise RuntimeError("boom: forced failure for the cleanup test")

    monkeypatch.setattr(lod, "density_levels", _boom)
    with pytest.raises(RuntimeError, match="boom: forced failure for the cleanup test"):
        PointBuilder(PointConfig(out_parquet=str(tmp_path / "o.parquet"), out_manifest=str(tmp_path / "o.gpqm"))).build(src)
    assert sorted(os.listdir(tmp_path)) == ["src.parquet"]


def test_a_real_geoparquet_input_does_not_trip_duckdb_geoparquet_conversion(tmp_path, write_points):
    """DuckDB decodes a GeoParquet geometry column itself unless told not to, and then
    collides with `ST_GeomFromWKB` - most sharply on a `geo` key without
    `geometry_types`. `PointBuilder` reads the source through a connection that turns
    that off (`io/duckdb.connect`)."""
    rng = np.random.default_rng(5)
    n = 500
    # Named `geom`, not `geometry`: what matters is `geo` metadata with no
    # `geometry_types`, the shape that triggers DuckDB's auto-conversion error.
    src = write_points(tmp_path / "geo.parquet", rng.uniform(-122.0, -118.0, n),
                        rng.uniform(33.0, 38.0, n), geometry_column="geom",
                        geo={"version": "1.1.0", "primary_column": "geom",
                             "columns": {"geom": {"encoding": "WKB"}}})
    stats = PointBuilder(PointConfig(out_parquet=str(tmp_path / "o.parquet"),
                                     out_manifest=str(tmp_path / "o.gpqm"),
                                     row_group_size=100)).build(src)
    assert stats["rows"] == n


def test_a_passthrough_geometry_column_is_refused_not_duplicated(tmp_path, write_points):
    """The writer always writes `geometry`; a passthrough column of that name - beside a
    primary geometry column called something else - used to be appended NEXT to it,
    leaving two columns of one name in the output. pyarrow permits that, every reader
    then picks one arbitrarily, and nothing said so. The point path refuses instead, the
    same way `lod_level` and `vertex_err` collisions are refused."""
    rng = np.random.default_rng(9)
    n = 100
    lon, lat = rng.uniform(-122.0, -118.0, n), rng.uniform(33.0, 38.0, n)
    src = write_points(tmp_path / "dup.parquet", lon, lat, geometry_column="geom",
                        geometry=[to_wkb(Point(a, b)) for a, b in zip(lon, lat)])
    with pytest.raises(ValueError, match="already has a column named 'geometry'"):
        PointBuilder(PointConfig(out_parquet=str(tmp_path / "b.parquet"),
                                 out_manifest=str(tmp_path / "b.gpqm"))).build(src)


def test_a_mixed_geometry_file_is_refused_clearly(tmp_path):
    """A real-world shape: one file carrying both lines and points.

    GeoArrow leaves such a column as WKB because it cannot resolve one family for it. The
    streaming path used to surface GeoArrow's internal fallback as `unsupported geometry
    type 'geoarrow.wkb'`, which tells a user nothing about their data; it now names the
    actual problem.
    """
    from shapely import LineString

    geoms = [to_wkb(Point(-93.2 + i * 1e-3, 44.9)) if i % 2 else
             to_wkb(LineString([(-93.2, 44.9), (-93.1, 45.0)])) for i in range(40)]
    t = pa.table({"geometry": pa.array(geoms, pa.binary())})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    src = tmp_path / "mixed.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), src)

    import co_geoparquet
    with pytest.raises(TypeError, match="mixes geometry families"):
        co_geoparquet.build(str(src), str(tmp_path / "o.parquet"), str(tmp_path / "o.gpqm"))
