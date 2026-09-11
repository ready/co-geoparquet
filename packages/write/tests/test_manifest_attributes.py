"""The manifest codec must carry an arbitrary number of attribute offset/length pairs.

`Layer` is a dataclass with a fixed field set, so the dynamic `*_attrN` arrays are the one
thing in the format that cannot be a declared attribute. These tests pin the round trip and
the width table, which is what a wrong dtype would silently corrupt.
"""
import numpy as np

from co_geoparquet.manifest.format import (
    Layer, Manifest, attr_field_names, read_manifest, write_manifest, _FIELDS_02,
)


def _layer(n):
    layer = Layer(
        hilbert_start=np.arange(n + 1, dtype=np.int64),
        row_start=np.arange(n, dtype=np.int64) * 10,
        row_count=np.full(n, 10, dtype=np.int32),
        byte_offset_geom=np.arange(n, dtype=np.int64) * 1000 + 4,
        byte_length_geom=np.full(n, 900, dtype=np.int32),
        num_values=np.full(n, 10, dtype=np.int32),
    )
    setattr(layer, "byte_offset_attr0", np.arange(n, dtype=np.int64) * 1000 + 950)
    setattr(layer, "byte_length_attr0", np.full(n, 40, dtype=np.int32))
    setattr(layer, "byte_offset_attr1", np.arange(n, dtype=np.int64) * 1000 + 990)
    setattr(layer, "byte_length_attr1", np.full(n, 10, dtype=np.int32))
    return layer


def test_attr_field_names_pairs_offset_and_length_per_column():
    assert attr_field_names(2) == (
        ("byte_offset_attr0", "<i8"), ("byte_length_attr0", "<i4"),
        ("byte_offset_attr1", "<i8"), ("byte_length_attr1", "<i4"),
    )
    assert attr_field_names(0) == ()


def test_attribute_arrays_round_trip(tmp_path):
    n = 5
    m = Manifest(
        header={"kind": "geometry", "version": "0.2",
                "attributes": [{"name": "class"}, {"name": "height"}]},
        layers=[_layer(n)])
    fields = _FIELDS_02 + attr_field_names(2)
    p = tmp_path / "a.gpqm"
    write_manifest(m, p, fields=fields)

    back = read_manifest(p)
    assert back.header["fields"][-4:] == [
        "byte_offset_attr0", "byte_length_attr0",
        "byte_offset_attr1", "byte_length_attr1"]
    got = back.layers[0]
    np.testing.assert_array_equal(got.byte_offset_attr0, _layer(n).byte_offset_attr0)
    np.testing.assert_array_equal(got.byte_length_attr1, _layer(n).byte_length_attr1)
    # The offsets are int64 and the lengths int32 -- a length decoded as int64 would round
    # trip fine here and overflow only on a real file, which is the bug this pins.
    assert got.byte_offset_attr0.dtype == np.dtype("<i8")
    assert got.byte_length_attr0.dtype == np.dtype("<i4")


def test_a_manifest_with_no_attributes_is_unchanged(tmp_path):
    m = Manifest(header={"kind": "geometry", "version": "0.2"}, layers=[_layer(3)])
    p = tmp_path / "b.gpqm"
    write_manifest(m, p, fields=_FIELDS_02)
    back = read_manifest(p)
    assert "attributes" not in back.header
    assert back.header["fields"] == [n for n, _ in _FIELDS_02]
