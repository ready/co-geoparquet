"""The two point-streaming behaviours that had drifted from the geometry streaming path.

Both were found by auditing the four build paths against each other: the same code written
four times diverges silently, and these are the two places it had.
"""
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, to_wkb

from co_geoparquet.build.stream import build_streaming


def _ingested(path, n):
    """A quantized staging file in the shape `build_streaming` expects."""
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
        build_streaming(src, str(tmp_path / "o.parquet"), str(tmp_path / "o.gpqm"))


def test_the_lod_sidecar_is_removed_even_when_the_build_fails(tmp_path):
    """`.lod.tmp` used to be removed only on the success path, so any mid-stream failure
    left it beside the output."""
    src = _ingested(tmp_path / "src.parquet", 0)
    out = tmp_path / "o.parquet"
    with pytest.raises(ValueError):
        build_streaming(src, str(out), str(tmp_path / "o.gpqm"))
    assert not os.path.exists(str(out) + ".lod.tmp"), "the sidecar leaked on the failure path"


def test_a_real_geoparquet_input_does_not_trip_duckdb_geoparquet_conversion(tmp_path):
    """`build_streaming` used to build its own DuckDB connection and omit
    `enable_geoparquet_conversion=false`, which `io/sources.connect` sets for every other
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
                  "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    # `geometry` + a `geo` key with no `geometry_types` is exactly the shape that triggers
    # DuckDB's auto-conversion error.
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB"}}}
    src = tmp_path / "geo.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(geo)}), src)

    stats = build_streaming(str(src), str(tmp_path / "o.parquet"), str(tmp_path / "o.gpqm"),
                            row_group_size=100)
    assert stats["rows"] == n
