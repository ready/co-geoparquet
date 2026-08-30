"""Input is GeoParquet and nothing else. The geometry column's nesting depth
selects the row grain, so the caller does not choose a pipeline."""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import LineString, Point, to_wkb

from cogp.io.geoparquet import read_geoparquet


def _write(path, geoms, extra=None):
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    cols = {"geometry": pa.array([to_wkb(g) for g in geoms], pa.binary())}
    cols.update(extra or {})
    t = pa.table(cols).replace_schema_metadata({"geo": json.dumps(meta)})
    pq.write_table(t, path)
    return path


def test_reads_points_and_reports_depth_zero(tmp_path):
    src = _write(tmp_path / "p.parquet", [Point(-118.2, 34.0), Point(-122.4, 37.7)])
    g = read_geoparquet(src)
    assert g.depth == 0
    assert g.counts.tolist() == [1, 1]
    assert len(g.x) == 2


def test_reads_lines_and_reports_depth_one(tmp_path):
    src = _write(tmp_path / "l.parquet",
                 [LineString([(0, 0), (1, 1), (2, 2)]), LineString([(3, 3), (4, 4)])])
    g = read_geoparquet(src)
    assert g.depth == 1
    assert g.counts.tolist() == [3, 2]


def test_carries_the_other_columns_through(tmp_path):
    src = _write(tmp_path / "a.parquet", [Point(0, 0), Point(1, 1)],
                 extra={"name": pa.array(["a", "b"])})
    g = read_geoparquet(src)
    assert "name" in g.table.column_names


def test_rejects_a_file_with_no_geometry_column(tmp_path):
    p = tmp_path / "plain.parquet"
    pq.write_table(pa.table({"lon": pa.array([1.0]), "lat": pa.array([2.0])}), p)
    with pytest.raises(ValueError, match="geometry"):
        read_geoparquet(p)


def test_named_geometry_column_is_honoured(tmp_path):
    p = tmp_path / "named.parquet"
    pq.write_table(pa.table({"geom": pa.array([to_wkb(Point(0, 0))], pa.binary())}), p)
    g = read_geoparquet(p, geometry_column="geom")
    assert g.depth == 0


def test_crs84_input_builds_fine(tmp_path):
    """An explicit CRS84 declaration (by name or omission/null) is accepted."""
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": "OGC:CRS84"}}}
    p = tmp_path / "crs84.parquet"
    t = pa.table({"geometry": pa.array([to_wkb(Point(-118.2, 34.0))], pa.binary())}
                 ).replace_schema_metadata({"geo": json.dumps(meta)})
    pq.write_table(t, p)
    g = read_geoparquet(p)
    assert g.depth == 0


def test_projected_crs_input_is_rejected(tmp_path):
    """A projected CRS (e.g. EPSG:3857 metres) would silently quantize into garbage
    if not caught here — core/quantize.py's lonlat_to_xy assumes lon/lat degrees."""
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": "EPSG:3857"}}}
    p = tmp_path / "proj.parquet"
    t = pa.table({"geometry": pa.array([to_wkb(Point(-1e7, 4e6))], pa.binary())}
                 ).replace_schema_metadata({"geo": json.dumps(meta)})
    pq.write_table(t, p)
    with pytest.raises(ValueError, match="not supported"):
        read_geoparquet(p)
