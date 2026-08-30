import numpy as np
import pytest
from cogp.manifest.format import (Layer, Manifest, _BASE_FIELDS, read_manifest,
                          row_groups_for_bbox, write_manifest)


def _layer(n, seed=0, with_bbox=True):
    rng = np.random.default_rng(seed)
    x0 = np.sort(rng.integers(0, 10**9, n)).astype(np.int64)
    y0 = np.sort(rng.integers(0, 10**9, n)).astype(np.int64)
    kw = {}
    if with_bbox:
        kw = dict(bbox_xmin=x0, bbox_ymin=y0,
                  bbox_xmax=x0 + 10**6, bbox_ymax=y0 + 10**6)
    return Layer(
        hilbert_start=np.sort(rng.integers(0, 2**62, n + 1)).astype(np.int64),
        row_start=(np.arange(n) * 1000).astype(np.int64),
        byte_offset_x=(np.arange(n) * 5000).astype(np.int64),
        byte_length_x=np.full(n, 4000, dtype=np.int32),
        byte_offset_y=(np.arange(n) * 5000 + 4000).astype(np.int64),
        byte_length_y=np.full(n, 4000, dtype=np.int32),
        row_count=np.full(n, 1000, dtype=np.int32), **kw)


def test_bbox_arrays_survive_a_roundtrip(tmp_path):
    m = Manifest(header={"order": 31}, layers=[_layer(50), _layer(30, seed=1)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p))
    got = read_manifest(str(p))
    for a, b in zip(m.layers, got.layers):
        for f in ("bbox_xmin", "bbox_ymin", "bbox_xmax", "bbox_ymax"):
            assert np.array_equal(getattr(a, f), getattr(b, f)), f


def test_the_header_declares_its_own_fields(tmp_path):
    """Self-describing: adding an array must not need a new magic number."""
    m = Manifest(header={"order": 31}, layers=[_layer(10)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p))
    got = read_manifest(str(p))
    assert got.header["fields"][:6] == [n for n, _ in _BASE_FIELDS]
    assert "bbox_xmin" in got.header["fields"]


def test_a_manifest_written_with_only_the_base_fields_still_reads(tmp_path):
    """Forward/backward compatibility via the declared field list."""
    m = Manifest(header={"order": 31}, layers=[_layer(20, with_bbox=False)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p), fields=_BASE_FIELDS)
    got = read_manifest(str(p))
    assert got.header["fields"] == [n for n, _ in _BASE_FIELDS]
    assert np.array_equal(got.layers[0].row_count, m.layers[0].row_count)
    assert np.all(got.layers[0].bbox_xmin == 0), "absent bbox defaults to zeros"


def test_bbox_lookup_selects_only_intersecting_row_groups():
    layer = _layer(200, seed=2)
    x0, y0, x1, y1 = 3 * 10**8, 3 * 10**8, 4 * 10**8, 4 * 10**8
    got = set(row_groups_for_bbox(layer, x0, y0, x1, y1).tolist())
    truth = {i for i in range(200)
             if not (layer.bbox_xmax[i] < x0 or layer.bbox_xmin[i] > x1
                     or layer.bbox_ymax[i] < y0 or layer.bbox_ymin[i] > y1)}
    assert got == truth


def test_bbox_lookup_is_complete_for_the_whole_extent():
    layer = _layer(80, seed=3)
    assert len(row_groups_for_bbox(layer, 0, 0, 2**31 - 1, 2**31 - 1)) == 80


def test_bbox_lookup_on_a_disjoint_box_returns_nothing():
    layer = _layer(40, seed=4)
    assert len(row_groups_for_bbox(layer, -500, -500, -100, -100)) == 0


def test_has_bbox_distinguishes_point_builds_from_geometry_builds():
    assert _layer(10, with_bbox=True).has_bbox()
    assert not _layer(10, with_bbox=False).has_bbox()


def test_bbox_arrays_cost_little(tmp_path):
    """Four more monotone-ish arrays; delta+varint should keep this cheap."""
    m = Manifest(header={"order": 31}, layers=[_layer(1000)])
    with_bbox = write_manifest(m, str(tmp_path / "a.gpqm"))
    without = write_manifest(Manifest(header={"order": 31},
                                      layers=[_layer(1000, with_bbox=False)]),
                             str(tmp_path / "b.gpqm"), fields=_BASE_FIELDS)
    assert with_bbox < 40_000, f"bbox arrays inflated the manifest to {with_bbox} B"
    print(f"base {without:,} B -> with bbox {with_bbox:,} B "
          f"(+{100*(with_bbox-without)/without:.0f}%)")


def _extent_layer(n, extent, seed=0):
    rng = np.random.default_rng(seed)
    return Layer(
        hilbert_start=np.sort(rng.integers(0, 2**62, n + 1)).astype(np.int64),
        row_start=(np.arange(n) * 1000).astype(np.int64),
        byte_offset_x=(np.arange(n) * 5000).astype(np.int64),
        byte_length_x=np.full(n, 4000, dtype=np.int32),
        byte_offset_y=(np.arange(n) * 5000 + 4000).astype(np.int64),
        byte_length_y=np.full(n, 4000, dtype=np.int32),
        row_count=np.full(n, 1000, dtype=np.int32),
        max_extent=np.full(n, extent, dtype=np.int64))


def test_dilation_expands_the_query_by_the_largest_extent():
    from cogp.manifest.format import dilate_bbox
    layer = _extent_layer(10, extent=5_000)
    assert dilate_bbox(layer, 100, 200, 300, 400) == (-4900, -4800, 5300, 5400)


def test_zero_extent_leaves_the_query_untouched():
    """Points have no extent, which is why the point pipeline never needed any of this."""
    from cogp.manifest.format import dilate_bbox
    layer = _extent_layer(10, extent=0)
    assert dilate_bbox(layer, 100, 200, 300, 400) == (100, 200, 300, 400)


def test_the_extent_variant_is_much_cheaper_than_four_bbox_arrays(tmp_path):
    from cogp.manifest.format import _BASE_FIELDS, _DILATED_FIELDS, _EXACT_FIELDS
    n = 2000
    base = write_manifest(Manifest({"o": 31}, [_layer(n, with_bbox=False)]),
                          str(tmp_path / "a"), fields=_BASE_FIELDS)
    exact = write_manifest(Manifest({"o": 31}, [_layer(n)]),
                           str(tmp_path / "b"), fields=_EXACT_FIELDS)
    dilated = write_manifest(Manifest({"o": 31}, [_extent_layer(n, 500_000)]),
                             str(tmp_path / "c"), fields=_DILATED_FIELDS)
    assert dilated < exact, "the whole point is that one array beats four"
    assert (dilated - base) < (exact - base) / 2, (
        f"expected well under half the overhead: base {base}, exact {exact}, dilated {dilated}")


def test_has_extent_distinguishes_the_two_variants():
    assert _extent_layer(5, 1000).has_extent()
    assert not _extent_layer(5, 0).has_extent()
