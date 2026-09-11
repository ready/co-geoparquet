"""`tests/support/manifest_compare.py` is the one canonical manifest equivalence check.

The point of these tests is that it must be BOTH forgiving of the gzip
container's filename/clock fields and strict about content - a comparator that
only ever answers "equivalent" would pass the happy-path test and be worthless.
"""
import gzip
import struct

import numpy as np
import pytest

import co_geoparquet
from support.manifest_compare import compare_manifests
from co_geoparquet.manifest.format import read_manifest, write_manifest, Manifest


def _build(src, tmp_path, name, **kw):
    out = tmp_path / f"{name}.parquet"
    mf = tmp_path / f"{name}.gpqm"
    co_geoparquet.build(str(src), str(out), str(mf), row_group_size=4096, **kw)
    return mf


class TestIgnoresTheGzipContainer:
    def test_same_content_different_filename_and_clock_is_equivalent(
            self, geoparquet_points, tmp_path):
        """The two names differ in length, so raw sizes differ too."""
        a = _build(geoparquet_points, tmp_path, "a")
        b = _build(geoparquet_points, tmp_path, "b_much_longer_name")

        # Precondition: these are NOT raw-identical, which is the whole point.
        ra, rb = a.read_bytes(), b.read_bytes()
        assert ra != rb
        assert struct.unpack("<I", ra[4:8])[0] or True   # MTIME field exists

        d = compare_manifests(a, b)
        assert d.equivalent, d.describe()
        # ...and it reports what it chose to overlook, rather than hiding it.
        assert "parquet" in d.ignored

    def test_streaming_and_in_memory_are_equivalent(self, geoparquet_points, tmp_path):
        a = _build(geoparquet_points, tmp_path, "mem", streaming=False)
        b = _build(geoparquet_points, tmp_path, "str", streaming=True)
        d = compare_manifests(a, b)
        assert d.equivalent, d.describe()
        # `streaming` is present on one side only and must be the ignored reason,
        # not a reported difference.
        assert d.ignored["streaming"] == ("<absent>", True)


class TestDetectsRealDifferences:
    def test_a_single_changed_array_value_is_found_with_its_index(
            self, geoparquet_points, tmp_path):
        a = _build(geoparquet_points, tmp_path, "a")
        m = read_manifest(a)
        assert m.layers[0].row_count.size > 3
        m.layers[0].row_count[2] += 1          # one value, one layer
        tampered = tmp_path / "tampered.gpqm"
        write_manifest(m, tampered)

        d = compare_manifests(a, tampered)
        assert not d.equivalent
        assert len(d.layer_diffs) == 1
        idx, name, detail = d.layer_diffs[0]
        assert (idx, name) == (0, "row_count")
        assert "first at index 2" in detail

    def test_a_changed_header_value_is_found(self, geoparquet_points, tmp_path):
        a = _build(geoparquet_points, tmp_path, "a")
        m = read_manifest(a)
        m.header["alpha"] = 0.99
        tampered = tmp_path / "hdr.gpqm"
        write_manifest(m, tampered)

        d = compare_manifests(a, tampered)
        assert not d.equivalent
        assert "alpha" in d.header_changed

    def test_a_dropped_layer_is_found(self, geoparquet_points, tmp_path):
        # An explicit target ladder, so the build actually emits several layers -
        # the default single-layer output cannot exercise a layer-count mismatch.
        a = _build(geoparquet_points, tmp_path, "a", targets=[5_000, 20_000])
        m = read_manifest(a)
        n = len(m.layers)
        assert n > 1, f"fixture produced {n} layer(s); test needs >1"
        short = tmp_path / "short.gpqm"
        write_manifest(Manifest(header=m.header, layers=m.layers[:-1]), short)

        d = compare_manifests(a, short)
        assert not d.equivalent
        assert d.layer_count == (n, n - 1)

    def test_encoding_difference_is_not_ignored(self, geoparquet_points, tmp_path):
        """`encoding` is real content: a missing one is the bug this work fixed."""
        a = _build(geoparquet_points, tmp_path, "ga", encoding="geoarrow")
        b = _build(geoparquet_points, tmp_path, "wk", encoding="wkb")
        d = compare_manifests(a, b)
        assert not d.equivalent
        assert "encoding" in d.header_changed


def test_equivalence_is_decided_by_content_not_by_the_file(geoparquet_points, tmp_path):
    """Two builds of the same input are equivalent; one header key apart, they are not.

    This used to go through a `python -m` entry point the comparator shipped. The entry
    point is gone -- the comparator is a test helper now, not library code -- so the same
    two cases are asserted directly, which is what they were checking anyway.
    """
    a = _build(geoparquet_points, tmp_path, "a")
    b = _build(geoparquet_points, tmp_path, "b")
    assert compare_manifests(a, b).equivalent

    m = read_manifest(a)
    m.header["alpha"] = 0.5
    t = tmp_path / "t.gpqm"
    write_manifest(m, t)
    d = compare_manifests(a, t)
    assert not d.equivalent
    assert "alpha" in d.header_changed


class TestRoundTripPreservesTheFieldSet:
    """read_manifest -> write_manifest must not change which arrays exist.

    A geometry manifest carries `max_extent` on top of the base field set.
    `write_manifest` used to default to a fixed set regardless, so a round-trip
    declared the wrong field set and zeroed the real `max_extent` values
    without raising.
    """

    def _dilated(self, tmp_path):
        from co_geoparquet.manifest.format import _DILATED_FIELDS_02, Layer
        n = 6
        layer = Layer(
            hilbert_start=np.arange(n + 1, dtype=np.int64) * 1000,
            row_start=np.arange(n, dtype=np.int64) * 10,
            row_count=np.full(n, 10, dtype=np.int32),
            byte_offset_geom=np.arange(n, dtype=np.int64) * 16,
            byte_length_geom=np.full(n, 16, dtype=np.int32),
            num_values=np.full(n, 10, dtype=np.int32),
            max_extent=np.arange(1, n + 1, dtype=np.int64) * 111,
        )
        p = tmp_path / "dilated.gpqm"
        write_manifest(Manifest(header={"version": "0.2"}, layers=[layer]), p,
                       fields=_DILATED_FIELDS_02)
        return p

    def test_round_trip_keeps_max_extent(self, tmp_path):
        src = self._dilated(tmp_path)
        assert read_manifest(src).header["fields"][-1] == "max_extent"

        out = tmp_path / "rt.gpqm"
        write_manifest(read_manifest(src), out)        # no explicit fields

        d = compare_manifests(src, out)
        assert d.equivalent, d.describe()
        got = read_manifest(out)
        assert got.header["fields"][-1] == "max_extent"
        assert np.array_equal(got.layers[0].max_extent,
                              np.arange(1, 7, dtype=np.int64) * 111)

    def test_explicit_fields_still_win(self, tmp_path):
        """Build call sites pass `fields` and must keep controlling the output."""
        from co_geoparquet.manifest.format import _FIELDS_02
        src = self._dilated(tmp_path)
        out = tmp_path / "base.gpqm"
        write_manifest(read_manifest(src), out, fields=_FIELDS_02)
        assert "max_extent" not in read_manifest(out).header["fields"]
