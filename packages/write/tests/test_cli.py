"""CLI tests: `main()` is invoked directly with an argv list, never via
subprocess — faster, and it gives real assertions on the return code and the
captured output instead of parsing a spawned process's stdout.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, Polygon, to_wkb

from co_geoparquet.cli import main

_WKB_POINT_META = {"version": "1.1.0", "primary_column": "geometry",
                   "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _write_points(path, n=6_000, seed=3):
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    t = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_WKB_POINT_META)}), path)
    return path


def _write_polygons(path, n=900, seed=9):
    rng = np.random.default_rng(seed)
    polys = []
    classes = []
    order = ["c", "b", "a"]
    for i in range(n):
        cx = rng.uniform(-122.5, -117.9)
        cy = rng.uniform(32.6, 38.0)
        s = rng.uniform(0.01, 0.05)
        polys.append(Polygon([(cx, cy), (cx + s, cy), (cx + s, cy + s), (cx, cy + s)]))
        classes.append(order[i % 3])
    t = pa.table({"geometry": pa.array([to_wkb(p) for p in polys], pa.binary()),
                  "class": pa.array(classes)})
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_WKB_POINT_META)}), path)
    return path


@pytest.fixture
def points_src(tmp_path):
    return _write_points(tmp_path / "points.parquet")


@pytest.fixture
def polygons_src(tmp_path):
    return _write_polygons(tmp_path / "polys.parquet")


def test_build_point_success(points_src, tmp_path, capsys):
    out = tmp_path / "out.parquet"
    rc = main(["build", str(points_src), str(out), "--row-group-size", "2000"])
    captured = capsys.readouterr()

    assert rc == 0
    assert out.exists()
    assert out.with_suffix(".gpqm").exists()
    assert "rows" in captured.out
    assert "6,000" in captured.out
    assert "manifest:" in captured.out


def test_build_vertex_success(polygons_src, tmp_path, capsys):
    out = tmp_path / "out.parquet"
    rc = main(["build", str(polygons_src), str(out)])
    captured = capsys.readouterr()

    assert rc == 0
    assert out.exists()
    assert out.with_suffix(".gpqm").exists()
    assert "features" in captured.out


def test_build_encoding_wkb(points_src, tmp_path):
    out = tmp_path / "out_wkb.parquet"
    rc = main(["build", str(points_src), str(out), "--encoding", "wkb"])

    assert rc == 0
    schema = pq.ParquetFile(out).schema_arrow
    assert schema.field("geometry").type == pa.binary()


def test_inspect_output(points_src, tmp_path, capsys):
    out = tmp_path / "out.parquet"
    main(["build", str(points_src), str(out)])
    capsys.readouterr()

    rc = main(["inspect", str(out.with_suffix(".gpqm"))])
    captured = capsys.readouterr()

    assert rc == 0
    assert "layers" in captured.out
    assert "row groups" in captured.out
    assert "total rows" in captured.out
    assert "6,000" in captured.out
    assert "header:" in captured.out
    assert "encoding" in captured.out


def test_build_missing_input_exits_nonzero_no_traceback(tmp_path, capsys):
    missing = tmp_path / "nope.parquet"
    out = tmp_path / "out.parquet"

    rc = main(["build", str(missing), str(out)])
    captured = capsys.readouterr()

    assert rc != 0
    assert "Traceback" not in captured.err
    assert "not found" in captured.err
    assert not out.exists()


def test_build_selector_class_without_class_order_fails_clearly(polygons_src, tmp_path, capsys):
    out = tmp_path / "out.parquet"

    rc = main(["build", str(polygons_src), str(out), "--selector", "class"])
    captured = capsys.readouterr()

    assert rc != 0
    assert "Traceback" not in captured.err
    assert "class_order" in captured.err
    assert not out.exists()


def test_build_selector_class_with_class_order(polygons_src, tmp_path):
    out = tmp_path / "out.parquet"

    rc = main(["build", str(polygons_src), str(out),
              "--selector", "class", "--class-order", "c,b,a"])

    assert rc == 0
    assert out.exists()


def test_build_area_selector_on_lines_warns_on_stderr(tmp_path, capsys):
    from shapely import LineString
    rng = np.random.default_rng(4)
    lines = [LineString([(a, b), (a + 0.01, b + 0.01)])
             for a, b in zip(rng.uniform(-122, -118, 200), rng.uniform(33, 37, 200))]
    src = tmp_path / "lines.parquet"
    pq.write_table(pa.table({"geometry": pa.array([to_wkb(g) for g in lines], pa.binary())})
                   .replace_schema_metadata({"geo": json.dumps(_WKB_POINT_META)}), src)

    assert main(["build", str(src), str(tmp_path / "area.parquet"), "--selector", "area"]) == 0
    err = capsys.readouterr().err
    assert "co-geoparquet: warning: selector='area' on an input with no area" in err
    assert ".py:" not in err, "no Python file:line in CLI output"

    assert main(["build", str(src), str(tmp_path / "len.parquet"),
                 "--selector", "stroke"]) == 0
    assert "warning" not in capsys.readouterr().err


def _write_lines(path, n=200, seed=5):
    from shapely import LineString
    rng = np.random.default_rng(seed)
    lines = [LineString([(a, b), (a + 0.01, b + 0.01)])
             for a, b in zip(rng.uniform(-122, -118, n), rng.uniform(33, 37, n))]
    pq.write_table(pa.table({"geometry": pa.array([to_wkb(g) for g in lines], pa.binary())})
                   .replace_schema_metadata({"geo": json.dumps(_WKB_POINT_META)}), path)
    return path


def test_build_without_selector_picks_stroke_for_lines_and_auto_for_polygons(
        polygons_src, tmp_path, capsys):
    """No --selector: lines get whole strokes (visible as the header's level_codes, which
    only the stroke selector writes), polygons get automatic area selection, and neither warns."""
    from co_geoparquet.manifest.format import Manifest
    lines_src = _write_lines(tmp_path / "lines.parquet")

    assert main(["build", str(lines_src), str(tmp_path / "l.parquet"), "--vertex-err"]) == 0
    assert "level_codes" in Manifest.read(tmp_path / "l.gpqm").header

    assert main(["build", str(polygons_src), str(tmp_path / "p.parquet"), "--vertex-err"]) == 0
    assert "level_codes" not in Manifest.read(tmp_path / "p.gpqm").header
    assert "warning" not in capsys.readouterr().err


@pytest.mark.parametrize("geom_type, expected", [
    ("LineString", "stroke"), ("MultiLineString", "stroke"),
    ("Polygon", "auto"), ("MultiPolygon", "auto")])
def test_default_selector_by_geometry_family(geom_type, expected):
    from co_geoparquet.lod import default_selector
    assert default_selector(geom_type) == expected
