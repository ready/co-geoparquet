"""build/vertex.py's array-based entry point.

`build_geometry(source, levels, ...)` reads a pyarrow Table and decodes WKB itself.
`build_geometry_from_arrays` is the batch-oriented alternative a streaming caller
needs: it takes flat per-vertex `x`/`y` (exactly what `io.prepare._coords_and_counts`
already returns) plus per-feature `counts`/`levels`/`ids`, and never builds a Python
dict per feature the way `io.prepare.features_from_wkb` does. The two entry points
must write byte-identical Parquet and manifest files for the same input.
"""
import numpy as np
import pyarrow as pa
from shapely import Polygon, LineString, to_wkb

from co_geoparquet.build.vertex import build_geometry, build_geometry_from_arrays
from co_geoparquet.io.prepare import _coords_and_counts


class _Source:
    """build_geometry only reads `.table` and `.geometry_column` off a GeoSource."""
    def __init__(self, table, geometry_column="geometry"):
        self.table = table
        self.geometry_column = geometry_column


def _polygon(cx, cy, r, n=16):
    t = np.linspace(0, 2 * np.pi, n)
    return Polygon(list(zip((cx + r * np.cos(t)).tolist(), (cy + r * np.sin(t)).tolist())))


def _build_via_table(tmp_path, wkb, levels, name, encoding="geoarrow"):
    # Same basename ("g.gpqm") in both subdirectories, and the manifest header
    # records that basename - so keeping it equal is what makes the two
    # manifests comparable byte-for-byte. (It used to matter twice over: gzip's
    # header embedded the output filename and the current clock too, which made
    # this comparison flake across a second boundary. `write_manifest` now gzips
    # with mtime=0 and no FNAME.)
    d = tmp_path / name
    d.mkdir()
    table = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    p, m = d / "g.parquet", d / "g.gpqm"
    build_geometry(_Source(table), levels, str(p), str(m), encoding=encoding)
    return p, m


def _build_via_arrays(tmp_path, wkb, levels, ids, geom_type, name, encoding="geoarrow"):
    d = tmp_path / name
    d.mkdir()
    lon, lat, counts = _coords_and_counts(wkb)
    p, m = d / "g.parquet", d / "g.gpqm"
    build_geometry_from_arrays(lon, lat, counts, levels, ids, geom_type, str(p), str(m),
                               encoding=encoding)
    return p, m


def test_array_entry_point_matches_table_entry_point_byte_for_byte_polygons(tmp_path):
    rng = np.random.default_rng(0)
    polys = [_polygon(rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2),
                       rng.uniform(0.0005, 0.01)) for _ in range(150)]
    wkb = np.array([to_wkb(p) for p in polys], dtype=object)
    levels = rng.integers(0, 3, size=150).astype(np.uint8)
    ids = np.arange(150)

    p1, m1 = _build_via_table(tmp_path, wkb, levels, "table")
    p2, m2 = _build_via_arrays(tmp_path, wkb, levels, ids, "Polygon", "arrays")

    assert p1.read_bytes() == p2.read_bytes()
    assert m1.read_bytes() == m2.read_bytes()


def test_array_entry_point_matches_table_entry_point_byte_for_byte_lines(tmp_path):
    rng = np.random.default_rng(1)
    lines = [LineString([(rng.uniform(-118.5, -118.1) + j * 0.001,
                          rng.uniform(33.8, 34.2) + j * 0.001) for j in range(rng.integers(2, 8))])
             for _ in range(120)]
    wkb = np.array([to_wkb(g) for g in lines], dtype=object)
    levels = rng.integers(0, 3, size=120).astype(np.uint8)
    ids = np.arange(120)

    p1, m1 = _build_via_table(tmp_path, wkb, levels, "table_lines")
    p2, m2 = _build_via_arrays(tmp_path, wkb, levels, ids, "LineString", "arrays_lines")

    assert p1.read_bytes() == p2.read_bytes()
    assert m1.read_bytes() == m2.read_bytes()


def test_array_entry_point_matches_table_entry_point_byte_for_byte_wkb_polygons(tmp_path):
    """`encoding` is threaded through `build_geometry_from_arrays` by
    construction, but had no dedicated WKB test before this - `geom_type` is
    restricted to `_SIMPLE_NESTING` (LineString/Polygon; no holes, no Multi*),
    so a polygon here is the one real-shaped case this entry point supports."""
    rng = np.random.default_rng(2)
    polys = [_polygon(rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2),
                       rng.uniform(0.0005, 0.01)) for _ in range(80)]
    wkb = np.array([to_wkb(p) for p in polys], dtype=object)
    levels = rng.integers(0, 3, size=80).astype(np.uint8)
    ids = np.arange(80)

    p1, m1 = _build_via_table(tmp_path, wkb, levels, "table_wkb", encoding="wkb")
    p2, m2 = _build_via_arrays(tmp_path, wkb, levels, ids, "Polygon", "arrays_wkb",
                               encoding="wkb")

    assert p1.read_bytes() == p2.read_bytes()
    assert m1.read_bytes() == m2.read_bytes()
