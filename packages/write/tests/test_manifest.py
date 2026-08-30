import numpy as np
import pytest
from cogp.manifest.format import Layer, Manifest, read_manifest, row_groups_for_ranges, write_manifest


def _layer(starts, counts):
    n = len(counts)
    return Layer(
        hilbert_start=np.array(starts, dtype=np.int64),
        row_start=np.arange(n, dtype=np.int64) * 1000,
        byte_offset_x=np.arange(n, dtype=np.int64) * 1000,
        byte_length_x=np.full(n, 500, dtype=np.int32),
        byte_offset_y=np.arange(n, dtype=np.int64) * 1000 + 500,
        byte_length_y=np.full(n, 400, dtype=np.int32),
        row_count=np.array(counts, dtype=np.int32),
    )


def test_roundtrip_preserves_every_array(tmp_path):
    m = Manifest(header={"scale": 2**31 - 1, "order": 31},
                 layers=[_layer([0, 10, 20, 30], [5, 6, 7]), _layer([0, 100], [9])])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p))
    got = read_manifest(str(p))
    assert got.header["order"] == 31
    assert len(got.layers) == 2
    for a, b in zip(m.layers, got.layers):
        for f in ("hilbert_start", "row_start", "byte_offset_x", "byte_length_x",
                  "byte_offset_y", "byte_length_y", "row_count"):
            assert np.array_equal(getattr(a, f), getattr(b, f)), f
            assert getattr(a, f).dtype == getattr(b, f).dtype, f


def test_hilbert_start_carries_a_sentinel(tmp_path):
    layer = _layer([0, 10, 20, 30], [5, 6, 7])
    assert len(layer.hilbert_start) == len(layer.row_count) + 1


def test_row_group_lookup_selects_only_intersecting_groups():
    layer = _layer([0, 10, 20, 30, 40], [1, 2, 3, 4])
    assert list(row_groups_for_ranges(layer, [(10, 20)])) == [1]
    assert list(row_groups_for_ranges(layer, [(5, 25)])) == [0, 1, 2]
    assert list(row_groups_for_ranges(layer, [(0, 40)])) == [0, 1, 2, 3]


def test_row_group_lookup_handles_multiple_disjoint_ranges():
    layer = _layer([0, 10, 20, 30, 40], [1, 2, 3, 4])
    assert list(row_groups_for_ranges(layer, [(0, 5), (35, 40)])) == [0, 3]


def test_row_group_lookup_on_empty_or_outside_ranges():
    layer = _layer([0, 10, 20], [1, 2])
    assert list(row_groups_for_ranges(layer, [])) == []
    assert list(row_groups_for_ranges(layer, [(100, 200)])) == []


def test_manifest_of_realistic_size_stays_small(tmp_path):
    """~1000 row groups across 5 layers must serialise well under 100 KB."""
    rng = np.random.default_rng(0)
    layers = []
    for n in (13, 38, 150, 600, 207):
        starts = np.sort(rng.integers(0, 2**62, n + 1)).astype(np.int64)
        layers.append(Layer(
            hilbert_start=starts,
            row_start=np.arange(n, dtype=np.int64) * 10_000,
            byte_offset_x=np.sort(rng.integers(0, 10**9, n)).astype(np.int64),
            byte_length_x=rng.integers(20_000, 40_000, n).astype(np.int32),
            byte_offset_y=np.sort(rng.integers(0, 10**9, n)).astype(np.int64),
            byte_length_y=rng.integers(20_000, 40_000, n).astype(np.int32),
            row_count=np.full(n, 10_000, dtype=np.int32),
        ))
    p = tmp_path / "m.gpqm"
    size = write_manifest(Manifest(header={"order": 31}, layers=layers), str(p))
    assert size < 100_000, f"manifest was {size} bytes"


def test_varint_roundtrip_on_hostile_values():
    """Negative, zero, huge, and non-monotone - delta+zigzag must survive all of them."""
    from cogp.manifest.format import decode_varints, encode_varints
    cases = [
        np.array([0], dtype=np.int64),
        np.array([-1, 0, 1], dtype=np.int64),
        np.array([2**62 - 1, -(2**62), 0, 7], dtype=np.int64),
        np.array([5, 5, 5, 5], dtype=np.int64),
        np.sort(np.random.default_rng(0).integers(0, 2**62, 500)).astype(np.int64),
        np.random.default_rng(1).integers(-(2**40), 2**40, 500).astype(np.int64),
    ]
    for a in cases:
        blob = encode_varints(a)
        got, pos = decode_varints(blob, 0, len(a))
        assert np.array_equal(got, a), f"roundtrip failed for {a[:5]}"
        assert pos == len(blob), "decoder must consume exactly the bytes written"


def test_new_encoding_is_materially_smaller(tmp_path):
    """Monotone arrays are why this pays: offsets and row starts collapse to tiny deltas."""
    import gzip as _gz
    from cogp.manifest.format import LEGACY_MAGIC, MAGIC
    rng = np.random.default_rng(0)
    layers = []
    for n in (13, 38, 150, 600, 207):
        layers.append(Layer(
            hilbert_start=np.sort(rng.integers(0, 2**62, n + 1)).astype(np.int64),
            row_start=(np.arange(n) * 10_000).astype(np.int64),
            byte_offset_x=np.sort(rng.integers(0, 10**9, n)).astype(np.int64),
            byte_length_x=rng.integers(20_000, 40_000, n).astype(np.int32),
            byte_offset_y=np.sort(rng.integers(0, 10**9, n)).astype(np.int64),
            byte_length_y=rng.integers(20_000, 40_000, n).astype(np.int32),
            row_count=np.full(n, 10_000, dtype=np.int32),
        ))
    m = Manifest(header={"order": 31}, layers=layers)
    p = tmp_path / "m.gpqm"
    size = write_manifest(m, str(p))
    assert _gz.open(p, "rb").read(8) == MAGIC != LEGACY_MAGIC
    assert size < 20_000, f"expected well under 20 KB, got {size}"
    got = read_manifest(str(p))
    for a, b in zip(m.layers, got.layers):
        assert np.array_equal(a.hilbert_start, b.hilbert_start)
        assert np.array_equal(a.row_start, b.row_start)
        assert np.array_equal(a.row_count, b.row_count)
