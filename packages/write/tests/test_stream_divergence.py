"""Behaviours that had drifted between co-geoparquet's build paths.

Found by auditing the two build paths (point streaming in this module, geometry
streaming in `build/feature_builder.py`) against each other: the same logic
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

from co_geoparquet.build.density_builder import DensityBuilder


def _ingested(path, n):
    """A quantized staging file in the shape `DensityBuilder` expects."""
    from co_geoparquet.core.hilbert import xy_to_hilbert
    from co_geoparquet.core.quantize import lonlat_to_xy
    rng = np.random.default_rng(4)
    lon = rng.uniform(-122.0, -118.0, n)
    lat = rng.uniform(33.0, 38.0, n)
    x, y = lonlat_to_xy(lon, lat)
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y),
                  "__cogp_hilbert": pa.array(xy_to_hilbert(x, y)),
                  "__cogp_lon": pa.array(lon), "__cogp_lat": pa.array(lat)})
    pq.write_table(t, path)
    return str(path)


def test_empty_input_says_so_instead_of_raising_AttributeError(tmp_path):
    """The geometry streaming path already raised this; the point one crashed on `None`."""
    src = _ingested(tmp_path / "empty.parquet", 0)
    with pytest.raises(ValueError, match="input stream was empty"):
        DensityBuilder(str(tmp_path / "o.parquet"), str(tmp_path / "o.gpqm")).build(src)


def test_the_lod_sidecar_is_removed_even_when_the_build_fails(tmp_path, monkeypatch):
    """`.lod.tmp` used to be removed only on the success path, so any mid-stream failure
    left it beside the output.

    A ZERO-row input can't exercise this: `DensityBuilder` raises "no rows to
    write" before the sidecar path is even assigned (let alone written) and
    before the `try:` that guards it, so the sidecar is never created and
    "does not exist after the failure" is vacuously true regardless of whether
    cleanup runs. This uses an input WITH rows, so `_lod_sidecar` actually
    writes `.lod.tmp` before the `try:`, then forces a failure INSIDE the try
    (via `_connect`) after that file exists on disk -- so removal in `finally`
    is the only thing that can make the post-failure assertion pass."""
    src = _ingested(tmp_path / "src.parquet", 500)
    out = tmp_path / "o.parquet"
    side = str(out) + ".lod.tmp"

    from co_geoparquet.build import density_builder as stream_mod

    def _boom(**kw):
        assert os.path.exists(side), \
            "the sidecar should already be written by the time the connection opens"
        raise RuntimeError("boom: forced failure for the cleanup test")

    monkeypatch.setattr(stream_mod, "_connect", _boom)

    with pytest.raises(RuntimeError, match="boom: forced failure for the cleanup test"):
        DensityBuilder(str(out), str(tmp_path / "o.gpqm")).build(src)
    assert not os.path.exists(side), "the sidecar leaked on the failure path"


def test_a_real_geoparquet_input_does_not_trip_duckdb_geoparquet_conversion(tmp_path):
    """`DensityBuilder` used to build its own DuckDB connection and omit
    `enable_geoparquet_conversion=false`, which `io/duckdb.connect` sets for every other
    connection. It only ever worked because the pipeline strips `geo` from the staging file;
    a staging file that still carries it must not blow up."""
    from co_geoparquet.core.hilbert import xy_to_hilbert
    from co_geoparquet.core.quantize import lonlat_to_xy
    rng = np.random.default_rng(5)
    n = 500
    lon = rng.uniform(-122.0, -118.0, n)
    lat = rng.uniform(33.0, 38.0, n)
    x, y = lonlat_to_xy(lon, lat)
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y),
                  "__cogp_hilbert": pa.array(xy_to_hilbert(x, y)),
                  "__cogp_lon": pa.array(lon), "__cogp_lat": pa.array(lat),
                  # Named `geom`, not `geometry`: the writer writes its own `geometry`
                  # column, and a passthrough of that name is refused outright (see
                  # `check_geometry_column_free`). What this test needs is `geo` metadata
                  # present at all, which is what triggers DuckDB's auto-conversion.
                  "geom": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                   pa.binary())})
    # A `geo` key with no `geometry_types` is exactly the shape that triggers DuckDB's
    # auto-conversion error.
    geo = {"version": "1.1.0", "primary_column": "geom",
           "columns": {"geom": {"encoding": "WKB"}}}
    src = tmp_path / "geo.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(geo)}), src)

    stats = DensityBuilder(str(tmp_path / "o.parquet"), str(tmp_path / "o.gpqm"),
                            row_group_size=100).build(str(src))
    assert stats["rows"] == n


def test_a_passthrough_geometry_column_is_refused_not_duplicated(tmp_path):
    """The writer always writes `geometry`; a passthrough column of that name used to be
    appended NEXT to it, leaving two columns of one name in the output.

    pyarrow permits that, every reader then picks one arbitrarily, and nothing said so. The
    point path refuses instead, the same way `lod_level` and `vertex_err` collisions are
    refused. `FeaturePipeline` drops the input geometry column before staging, so this is
    reachable only by calling `DensityBuilder` directly.
    """
    from co_geoparquet.core.hilbert import xy_to_hilbert
    from co_geoparquet.core.quantize import lonlat_to_xy
    rng = np.random.default_rng(9)
    n = 100
    lon = rng.uniform(-122.0, -118.0, n)
    lat = rng.uniform(33.0, 38.0, n)
    x, y = lonlat_to_xy(lon, lat)
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y),
                  "__cogp_hilbert": pa.array(xy_to_hilbert(x, y)),
                  "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    src = tmp_path / "dup.parquet"
    pq.write_table(t, src)

    with pytest.raises(ValueError, match="already has a column named 'geometry'"):
        DensityBuilder(str(tmp_path / "b.parquet"), str(tmp_path / "b.gpqm")).build(str(src))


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
