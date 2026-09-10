"""build/vertex.py: one row per feature, a real GeoArrow geometry column, GeoParquet.

Superseded test_gbuild.py: the old build_geometry chunked a feature's vertices across
multiple rows (`seq`/`xs`/`ys`) and had no `geo` file metadata, so it wasn't GeoParquet.
That row grain no longer exists; every test here builds real polygon geometry through
`geoarrow.pyarrow` and reads back the `geometry` column, not `xs`/`ys`.
"""
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from shapely import Polygon, to_wkb

from co_geoparquet.build.vertex import build_geometry
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.manifest.format import read_manifest


def _polygon(cx, cy, r, n=40):
    t = np.linspace(0, 2 * np.pi, n)
    return Polygon(list(zip((cx + r * np.cos(t)).tolist(), (cy + r * np.sin(t)).tolist())))


class _Source:
    """build_geometry only reads `.table` and `.geometry_column` off a GeoSource."""
    def __init__(self, table, geometry_column="geometry"):
        self.table = table
        self.geometry_column = geometry_column


def _source(n=300, seed=0):
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        r = rng.uniform(0.0002, 0.01)
        wkb.append(to_wkb(_polygon(cx, cy, r)))
    levels = rng.integers(0, 3, size=n).astype(np.uint8)
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    return _Source(t), levels


def _build(tmp_path, source, levels, **kw):
    return build_geometry(source, levels, str(tmp_path / "g.parquet"), str(tmp_path / "g.gpqm"), **kw)


def _flatten_xy(value):
    """Recursively pull (x, y) pairs out of a nested list-of-lists-of-{'x','y'} value,
    however deep the geometry's ring/part nesting goes."""
    if isinstance(value, dict):
        return [(value["x"], value["y"])]
    out = []
    for v in value:
        out.extend(_flatten_xy(v))
    return out


def test_output_is_one_row_per_feature(tmp_path):
    """The new invariant this whole rewrite exists to establish."""
    source, levels = _source(n=137, seed=1)
    stats = _build(tmp_path, source, levels)
    assert stats["rows"] == 137
    assert pq.read_table(tmp_path / "g.parquet").num_rows == 137


def test_geometry_is_stored_at_full_precision_with_no_simplification(tmp_path):
    """Unlike the old vertex path, nothing decimates a feature's own vertices."""
    poly = _polygon(-118.3, 34.0, 0.005, n=25)
    t = pa.table({"geometry": pa.array([to_wkb(poly)], type=pa.binary())})
    _build(tmp_path, _Source(t), np.array([0], dtype=np.uint8))
    row = pq.read_table(tmp_path / "g.parquet").to_pydict()["geometry"][0]
    got = _flatten_xy(row)
    want = list(poly.exterior.coords)
    assert len(got) == len(want)
    for (gx, gy), (wx, wy) in zip(got, want):
        assert gx == wx and gy == wy


def test_levels_form_contiguous_blocks(tmp_path):
    source, levels = _source(n=200, seed=7)
    # `lod_column=True`: the sort key is the level either way, but reading it back
    # off the artifact needs the opt-in column (tests/test_lod_column_optin.py).
    _build(tmp_path, source, levels, lod_column=True)
    lv = np.array(pq.read_table(tmp_path / "g.parquet").to_pydict()["lod_level"])
    assert np.all(np.diff(lv.astype(int)) >= 0)


def test_row_groups_never_straddle_a_level(tmp_path):
    source, levels = _source(n=400, seed=8)
    _build(tmp_path, source, levels, row_group_size=50, lod_column=True)
    pf = pq.ParquetFile(str(tmp_path / "g.parquet"))
    for i in range(pf.metadata.num_row_groups):
        lv = pf.read_row_group(i, columns=["lod_level"]).column("lod_level").to_numpy()
        assert len(np.unique(lv)) == 1


def test_manifest_layers_match_the_renderable_rows(tmp_path):
    source, levels = _source(n=200, seed=9)
    stats = _build(tmp_path, source, levels)
    m = read_manifest(str(tmp_path / "g.gpqm"))
    assert len(m.layers) == stats["layers"]
    assert sum(int(l.row_count.sum()) for l in m.layers) == stats["renderable_features"]


def test_manifest_carries_max_extent_and_no_bbox_arrays(tmp_path):
    """RESULTS §18: one array plus query dilation, at 4x less manifest cost."""
    source, levels = _source(n=200, seed=10)
    _build(tmp_path, source, levels)
    m = read_manifest(str(tmp_path / "g.gpqm"))
    assert "max_extent" in m.header["fields"]
    assert "bbox_xmin" not in m.header["fields"]
    assert all(l.has_extent() for l in m.layers)


def test_max_extent_really_bounds_the_features_in_each_row_group(tmp_path):
    """If the dilation under-reports, viewport queries silently miss features. Verified
    end-to-end: decode the on-disk `geometry` column, re-quantize it exactly as the
    build did, and check no feature in a row group exceeds its declared max_extent."""
    source, levels = _source(n=300, seed=11)
    _build(tmp_path, source, levels, row_group_size=20)
    m = read_manifest(str(tmp_path / "g.gpqm"))
    pf = pq.ParquetFile(str(tmp_path / "g.parquet"))
    md = pf.metadata
    rg_start = np.concatenate([[0], np.cumsum(
        [md.row_group(i).num_rows for i in range(md.num_row_groups)])])
    for layer in m.layers:
        for i in range(len(layer.row_count)):
            lo = int(layer.row_start[i])
            rg = int(np.searchsorted(rg_start, lo, side="right")) - 1
            geoms = pf.read_row_group(rg, columns=["geometry"]).to_pydict()["geometry"]
            worst = 0
            for g in geoms:
                pts = _flatten_xy(g)
                lon = np.array([p[0] for p in pts])
                lat = np.array([p[1] for p in pts])
                x, y = lonlat_to_xy(lon, lat)
                worst = max(worst, int(x.max()) - int(x.min()), int(y.max()) - int(y.min()))
            assert worst <= layer.max_extent[i], (
                f"row group {rg} holds a feature spanning {worst} "
                f"but declares max_extent {layer.max_extent[i]}")


def test_oversized_features_are_forced_to_level_zero(tmp_path):
    """A feature spanning much of the view is needed by every viewport it touches."""
    source, levels = _source(n=50, seed=12)
    huge = _polygon(-30.0, 30.0, 3.0, n=40)  # ~6.7M km across: most of a hemisphere
    wkb = source.table.column("geometry").to_pylist() + [to_wkb(huge)]
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    levels = np.concatenate([levels, [2]]).astype(np.uint8)
    _build(tmp_path, _Source(t), levels, lod_column=True)
    # the huge feature is identifiable by its extreme extent, wherever sorting put it
    d = pq.read_table(tmp_path / "g.parquet").to_pydict()
    coords = [_flatten_xy(g) for g in d["geometry"]]
    spans = [max(p[0] for p in c) - min(p[0] for p in c) for c in coords]
    idx = int(np.argmax(spans))
    assert d["lod_level"][idx] == 0


def test_unrenderable_feature_is_kept_as_a_row_but_excluded_from_every_layer(tmp_path):
    """Mirrors build/feature.py's null-geometry handling: a feature that cannot be
    placed (here, a null geometry) is never dropped -- one row per input feature,
    always -- it is just pushed to a NULL_LEVEL tail with no manifest layer."""
    source, levels = _source(n=30, seed=13)
    wkb = source.table.column("geometry").to_pylist()
    wkb.insert(5, None)
    levels = np.insert(levels, 5, 1)
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    stats = _build(tmp_path, _Source(t), levels)
    assert stats["rows"] == 31
    assert stats["renderable_features"] == 30
    m = read_manifest(str(tmp_path / "g.gpqm"))
    assert sum(int(l.row_count.sum()) for l in m.layers) == 30
