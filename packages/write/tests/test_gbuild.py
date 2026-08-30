import numpy as np
import pyarrow.parquet as pq
import pytest
from cogp.build.vertex import build_geometry
from cogp.manifest.format import read_manifest
from cogp.lod.vertex import reconstruct

TOLS = [64.0, 16.0, 4.0, 1.0]


def _features(n=300, seed=0, vmin=8, vmax=80):
    rng = np.random.default_rng(seed)
    out = []
    for i in range(n):
        cx, cy = rng.integers(10**9, int(1.1 * 10**9), 2)
        t = np.linspace(0, 2 * np.pi, int(rng.integers(vmin, vmax)))
        r = int(rng.integers(2_000, 400_000))
        out.append({"id": i, "part": 0,
                    "xs": (cx + r * np.cos(t)).astype(np.int32),
                    "ys": (cy + r * np.sin(t)).astype(np.int32),
                    "importance_level": int(rng.integers(0, 3))})
    return out


def _build(tmp_path, feats, **kw):
    return build_geometry(feats, str(tmp_path / "g.parquet"), str(tmp_path / "g.gpqm"),
                          TOLS, n_feature_levels=3, **kw)


def test_every_vertex_is_stored_exactly_once(tmp_path):
    """The 1x storage property. If this fails the design has no reason to exist."""
    feats = _features()
    _build(tmp_path, feats)
    t = pq.read_table(tmp_path / "g.parquet").to_pydict()
    assert sum(len(s) for s in t["seq"]) == sum(len(f["xs"]) for f in feats)


def test_a_feature_reconstructs_exactly_at_full_detail(tmp_path):
    feats = _features(n=40, seed=3, vmin=150, vmax=300)
    _build(tmp_path, feats, min_vertices=100)
    t = pq.read_table(tmp_path / "g.parquet").to_pydict()
    target = feats[7]
    chunks = [(t["lod_level"][i], np.array(t["seq"][i]),
               np.array(t["xs"][i]), np.array(t["ys"][i]))
              for i in range(len(t["feature_id"])) if t["feature_id"][i] == target["id"]]
    gx, gy = reconstruct(chunks, max_level=255)
    assert np.array_equal(gx, target["xs"]) and np.array_equal(gy, target["ys"])


def test_small_features_are_stored_whole_as_one_row(tmp_path):
    """RESULTS §20: below the threshold, chunking costs storage and buys nothing."""
    feats = _features(n=200, seed=4, vmin=6, vmax=30)
    stats = _build(tmp_path, feats, min_vertices=100)
    assert stats["rows"] == len(feats), "small features must not be split"
    assert stats["chunked_features"] == 0


def test_large_features_are_chunked(tmp_path):
    feats = _features(n=60, seed=5, vmin=300, vmax=600)
    stats = _build(tmp_path, feats, min_vertices=100)
    assert stats["rows"] > len(feats), "the long tail is where chunking earns its keep"


def test_vertex_level_never_precedes_the_feature_level(tmp_path):
    feats = _features(n=100, seed=6, vmin=150, vmax=300)
    _build(tmp_path, feats, min_vertices=100, oversize_span=2**40)
    t = pq.read_table(tmp_path / "g.parquet").to_pydict()
    by_id = {f["id"]: f["importance_level"] for f in feats}
    for fid, lv in zip(t["feature_id"], t["lod_level"]):
        assert lv >= by_id[fid], "geometry arrived before the feature does"


def test_levels_form_contiguous_blocks(tmp_path):
    _build(tmp_path, _features(n=200, seed=7))
    lv = np.array(pq.read_table(tmp_path / "g.parquet").to_pydict()["lod_level"])
    assert np.all(np.diff(lv.astype(int)) >= 0)


def test_row_groups_never_straddle_a_level(tmp_path):
    _build(tmp_path, _features(n=400, seed=8), target_bytes=8_192)
    pf = pq.ParquetFile(str(tmp_path / "g.parquet"))
    for i in range(pf.metadata.num_row_groups):
        lv = pf.read_row_group(i, columns=["lod_level"]).column("lod_level").to_numpy()
        assert len(np.unique(lv)) == 1


def test_manifest_layers_match_the_levels_present(tmp_path):
    stats = _build(tmp_path, _features(n=200, seed=9))
    m = read_manifest(str(tmp_path / "g.gpqm"))
    assert len(m.layers) == stats["layers"]
    assert sum(int(l.row_count.sum()) for l in m.layers) == stats["rows"]


def test_manifest_carries_max_extent_not_four_bbox_arrays(tmp_path):
    """RESULTS §18: one array plus query dilation, at 4x less manifest cost."""
    _build(tmp_path, _features(n=200, seed=10))
    m = read_manifest(str(tmp_path / "g.gpqm"))
    assert "max_extent" in m.header["fields"]
    assert "bbox_xmin" not in m.header["fields"]
    assert all(l.has_extent() for l in m.layers)


def test_max_extent_really_bounds_the_features_in_each_row_group(tmp_path):
    """If the dilation under-reports, viewport queries silently miss features."""
    feats = _features(n=300, seed=11)
    _build(tmp_path, feats, target_bytes=16_384)
    m = read_manifest(str(tmp_path / "g.gpqm"))
    pf = pq.ParquetFile(str(tmp_path / "g.parquet"))
    md = pf.metadata
    rg_start = np.concatenate([[0], np.cumsum(
        [md.row_group(i).num_rows for i in range(md.num_row_groups)])])
    for layer in m.layers:
        for i in range(len(layer.row_count)):
            lo = int(layer.row_start[i])
            rg = int(np.searchsorted(rg_start, lo, side="right")) - 1
            t = pf.read_row_group(rg, columns=["xs", "ys"]).to_pydict()
            worst = max(max(max(x) - min(x), max(y) - min(y))
                        for x, y in zip(t["xs"], t["ys"]))
            assert worst <= layer.max_extent[i], (
                f"row group {i} holds a feature spanning {worst} "
                f"but declares max_extent {layer.max_extent[i]}")


def test_oversized_features_are_forced_to_level_zero(tmp_path):
    """A feature spanning much of the view is needed by every viewport it touches."""
    t = np.linspace(0, 2 * np.pi, 40)
    huge = {"id": 999, "part": 0, "importance_level": 2,
            "xs": (10**9 + 6 * 10**7 * np.cos(t)).astype(np.int32),
            "ys": (10**9 + 6 * 10**7 * np.sin(t)).astype(np.int32)}
    _build(tmp_path, _features(n=50, seed=12) + [huge])
    d = pq.read_table(tmp_path / "g.parquet").to_pydict()
    lv = [l for f, l in zip(d["feature_id"], d["lod_level"]) if f == 999]
    assert lv and min(lv) == 0
