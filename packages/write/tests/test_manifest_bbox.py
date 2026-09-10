"""Spatial narrowing for vertex-grain layers: `max_extent` and query-box dilation.

Manifest 0.1 also declared four per-row-group `bbox_*` arrays as an alternative to
this one - the EXACT variant against the DILATED one - but nothing ever wrote them,
and 0.2 removes them (see `manifest/format.py`). What remains is the variant that
shipped: one `max_extent` array per layer, with the reader dilating its query box.
"""
import numpy as np
import pytest
from co_geoparquet.manifest.format import (Layer, Manifest, _DILATED_FIELDS_02, _FIELDS_02,
                                  dilate_bbox, read_manifest, write_manifest)


def _layer(n, seed=0, extent=None):
    rng = np.random.default_rng(seed)
    kw = {} if extent is None else {"max_extent": np.full(n, extent, dtype=np.int64)}
    return Layer(
        hilbert_start=np.sort(rng.integers(0, 2**62, n + 1)).astype(np.int64),
        row_start=(np.arange(n) * 1000).astype(np.int64),
        byte_offset_geom=(np.arange(n) * 9000).astype(np.int64),
        byte_length_geom=np.full(n, 8000, dtype=np.int32),
        num_values=np.full(n, 1000, dtype=np.int32),
        row_count=np.full(n, 1000, dtype=np.int32), **kw)


def test_the_header_declares_its_own_fields(tmp_path):
    """Self-describing: adding an array must not need a new magic number."""
    m = Manifest(header={"order": 31}, layers=[_layer(10, extent=5)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p), fields=_DILATED_FIELDS_02)
    got = read_manifest(str(p))
    assert got.header["fields"] == [n for n, _ in _DILATED_FIELDS_02]
    assert "max_extent" in got.header["fields"]


def test_a_manifest_written_with_only_the_base_fields_still_reads(tmp_path):
    """Forward/backward compatibility via the declared field list."""
    m = Manifest(header={"order": 31}, layers=[_layer(20)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p), fields=_FIELDS_02)
    got = read_manifest(str(p))
    assert got.header["fields"] == [n for n, _ in _FIELDS_02]
    assert np.array_equal(got.layers[0].row_count, m.layers[0].row_count)
    assert np.all(got.layers[0].max_extent == 0), "absent max_extent defaults to zeros"


def test_max_extent_survives_a_roundtrip(tmp_path):
    m = Manifest(header={"order": 31}, layers=[_layer(50, extent=777),
                                               _layer(30, seed=1, extent=12)])
    p = tmp_path / "m.gpqm"
    write_manifest(m, str(p), fields=_DILATED_FIELDS_02)
    got = read_manifest(str(p))
    for a, b in zip(m.layers, got.layers):
        assert np.array_equal(a.max_extent, b.max_extent)
        assert b.max_extent.dtype == np.dtype("<i8")


def test_dilation_expands_the_query_by_the_largest_extent():
    layer = _layer(10, extent=5_000)
    assert dilate_bbox(layer, 100, 200, 300, 400) == (-4900, -4800, 5300, 5400)


def test_zero_extent_leaves_the_query_untouched():
    """Points have no extent, which is why the point pipeline never needed any of this."""
    layer = _layer(10, extent=0)
    assert dilate_bbox(layer, 100, 200, 300, 400) == (100, 200, 300, 400)


def test_the_extent_array_costs_little(tmp_path):
    """One more near-constant array; delta+varint should keep this nearly free."""
    n = 2000
    base = write_manifest(Manifest({"o": 31}, [_layer(n)]),
                          str(tmp_path / "a"), fields=_FIELDS_02)
    dilated = write_manifest(Manifest({"o": 31}, [_layer(n, extent=500_000)]),
                             str(tmp_path / "c"), fields=_DILATED_FIELDS_02)
    assert dilated > base, "the array has to cost something"
    assert (dilated - base) < base / 4, (
        f"expected well under +25%: base {base}, dilated {dilated}")


def test_has_extent_distinguishes_the_two_variants():
    assert _layer(5, extent=1000).has_extent()
    assert not _layer(5, extent=0).has_extent()
