"""The opt-in `vertex_err` column: per-vertex BLG/Douglas-Peucker importance.

`co_geoparquet.build(..., vertex_err=True)` writes one extra column, `vertex_err:
list<uint8>`, immediately before `geometry`. Each list holds one value per vertex
of that feature's geometry, in the geometry's own leaf-vertex order (parts ->
rings -> vertices, `io/geometry.py`'s `_flatten_with_counts` walk), so a reader
aligns it against the geometry's existing offsets with no extra structure. The
value is the vertex's Douglas-Peucker deviation in order-31 grid units,
log-quantised to a byte (`core/simplify.py`'s `quantize_errors`).

What this file pins:

1. the quantisation, which is a wire contract (docs/FORMAT.md);
2. alignment - the values count equals the leaf vertex count, for every geometry
   family the vertex path writes;
3. per-ring computation - a ring's endpoints are 255 (never dropped), and a
   square's corners outrank a collinear midpoint;
4. a round-trip: read the artifact back, rebuild the DP keep-mask from the
   column, and compare it against `vertex_errors` recomputed from the artifact's
   own coordinates;
5. off by default, byte-for-byte: the shipped conformance manifest is still
   reproduced exactly by a default build;
6. the manifest contract - `byte_length_verr` present iff the column is, and
   `byte_offset_geom - byte_length_verr` addressing the column chunk as the
   Parquet footer reports it.
"""
import json
import math

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import LineString, MultiLineString, MultiPolygon, Point, Polygon, to_wkb

import co_geoparquet
from co_geoparquet.cli import main
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.core.simplify import VERR_LOG2_STEPS, quantize_errors, vertex_errors
from co_geoparquet.columns import VERTEX_ERR_COLUMN
from co_geoparquet.manifest.spans import _resolve_leaf_index
from co_geoparquet.manifest.format import Manifest

_GEO_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _write(path, wkb, extra=None):
    columns = {"geometry": pa.array(wkb, type=pa.binary())}
    columns.update(extra or {})
    t = pa.table(columns).replace_schema_metadata({"geo": json.dumps(_GEO_META)})
    pq.write_table(t, path)
    return path


def _squares_src(path, n=400, seed=11, extra=None):
    """The same axis-aligned quads the other geometry tests build from."""
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    return _write(path, wkb, extra)


_POLYGON_KW = dict(row_group_size=64, n_feature_levels=3, level_bytes=320)


def _build(src, tmp_path, name, **kw):
    # These tests pin the raw Douglas-Peucker codes. Lines default to the stroke selector,
    # which caps them (tested in test_byte_capped_lod.py), so ask for area unless told.
    kw.setdefault("selector", "area")
    return co_geoparquet.build(src, tmp_path / f"{name}.parquet", tmp_path / f"{name}.gpqm", **kw)


# ---------------------------------------------------------------------------
# 1. The quantisation. A wire contract: docs/FORMAT.md states this formula.
# ---------------------------------------------------------------------------

class TestQuantisation:
    def test_infinity_is_255_so_an_endpoint_is_never_dropped(self):
        assert quantize_errors(np.array([np.inf])).tolist() == [255]

    def test_zero_error_is_zero(self):
        assert quantize_errors(np.array([0.0])).tolist() == [0]

    def test_the_formula_is_eight_steps_per_octave(self):
        for err in (0.0, 0.5, 1.0, 3.0, 17.25, 1024.0, 2.0 ** 20):
            want = min(254, max(0, int(np.rint(VERR_LOG2_STEPS * math.log2(1.0 + err)))))
            assert quantize_errors(np.array([err])).tolist() == [want], err

    def test_it_is_monotone_non_decreasing_in_the_error(self):
        err = np.concatenate([[0.0], np.geomspace(1e-6, 2.0 ** 33, 5000), [np.inf]])
        q = quantize_errors(err).astype(np.int64)
        assert np.all(np.diff(q) >= 0)

    def test_it_clamps_at_254_below_infinity(self):
        """254 is the largest finite code: 2**31.75 grid units, wider than the
        world, so no real error can push a finite value into 255's slot."""
        assert quantize_errors(np.array([2.0 ** 40, 2.0 ** 60])).tolist() == [254, 254]
        assert quantize_errors(np.array([2.0 ** 31])).tolist()[0] < 255

    def test_a_whole_world_error_stays_under_the_clamp(self):
        """Sanity on the scale claim: the widest possible grid span still
        encodes below 254, so the clamp is headroom, not a live ceiling."""
        assert quantize_errors(np.array([float(2 ** 31 - 1)])).tolist() == [248]

    def test_dtype_is_uint8(self):
        assert quantize_errors(np.array([0.0, np.inf])).dtype == np.uint8


# ---------------------------------------------------------------------------
# 2. Alignment: one value per leaf vertex, in leaf order.
# ---------------------------------------------------------------------------

def _wkb_for(kind):
    if kind == "Polygon":
        return [to_wkb(Polygon([(-118.4, 33.9), (-118.4, 33.95), (-118.35, 33.95),
                                (-118.35, 33.9), (-118.4, 33.9)]))]
    if kind == "PolygonWithHole":
        return [to_wkb(Polygon(
            [(-118.4, 33.9), (-118.4, 34.0), (-118.3, 34.0), (-118.3, 33.9),
             (-118.4, 33.9)],
            [[(-118.38, 33.92), (-118.38, 33.98), (-118.32, 33.98),
              (-118.32, 33.92), (-118.38, 33.92)]]))]
    if kind == "MultiPolygon":
        a = Polygon([(-118.4, 33.9), (-118.4, 34.0), (-118.3, 34.0), (-118.3, 33.9),
                     (-118.4, 33.9)],
                    [[(-118.38, 33.92), (-118.38, 33.98), (-118.32, 33.98),
                      (-118.32, 33.92), (-118.38, 33.92)]])
        b = Polygon([(-118.2, 33.7), (-118.2, 33.8), (-118.1, 33.8), (-118.1, 33.7),
                     (-118.2, 33.7)])
        return [to_wkb(MultiPolygon([a, b]))]
    if kind == "LineString":
        return [to_wkb(LineString([(-118.4, 33.9), (-118.35, 33.95), (-118.3, 33.9),
                                   (-118.25, 34.0)]))]
    if kind == "MultiLineString":
        return [to_wkb(MultiLineString([
            [(-118.4, 33.9), (-118.35, 33.95), (-118.3, 33.9)],
            [(-118.2, 33.7), (-118.15, 33.75), (-118.1, 33.7), (-118.05, 33.8)]]))]
    raise AssertionError(kind)


#: Enough features per family that the build has something to rank, but the
#: geometry under test is repeated verbatim so per-row assertions are easy.
_FAMILIES = ["Polygon", "PolygonWithHole", "MultiPolygon", "LineString",
             "MultiLineString"]


def _family_src(path, kind, n=40):
    """`n` copies of one hand-built geometry of family `kind`, offset apart so
    they do not all share a Hilbert cell."""
    from shapely import from_wkb, transform
    base = from_wkb(_wkb_for(kind)[0])
    wkb = []
    for i in range(n):
        dx, dy = (i % 8) * 0.3, (i // 8) * 0.3
        wkb.append(to_wkb(transform(base, lambda c: c + np.array([dx, dy]))))
    return _write(path, wkb)


def _leaf_counts(geometry):
    """Per-row leaf vertex count, walking the list nesting the way the writer does."""
    cur = geometry
    counts = None
    while pa.types.is_list(cur.type) or pa.types.is_large_list(cur.type):
        child = np.diff(np.asarray(cur.offsets)).astype(np.int64)
        if counts is None:
            counts = child
        else:
            csum = np.concatenate([[0], np.cumsum(child)]).astype(np.int64)
            starts = np.concatenate([[0], np.cumsum(counts)]).astype(np.int64)
            counts = np.diff(csum[starts])
        cur = cur.flatten()
    return counts


@pytest.mark.parametrize("kind", _FAMILIES)
def test_one_value_per_leaf_vertex(tmp_path, kind):
    src = _family_src(tmp_path / "src.parquet", kind)
    r = _build(src, tmp_path, "out", vertex_err=True,
               row_group_size=16, n_feature_levels=2, level_bytes=320)
    t = pq.read_table(r.parquet)
    geom = t.column("geometry").combine_chunks()
    verr = t.column(VERTEX_ERR_COLUMN).combine_chunks()

    want = _leaf_counts(geom)
    got = np.diff(np.asarray(verr.offsets)).astype(np.int64)
    assert got.tolist() == want.tolist(), (
        f"{kind}: vertex_err list lengths do not match the geometry's leaf "
        f"vertex counts")
    assert pa.types.is_uint8(verr.type.value_type)


@pytest.mark.parametrize("kind", _FAMILIES)
def test_values_are_in_leaf_vertex_order(tmp_path, kind):
    """The alignment rule is order, not just count: the value at leaf index i
    must be the error of the vertex at leaf index i, which is what makes the
    column usable against the geometry's own offsets."""
    src = _family_src(tmp_path / "src.parquet", kind)
    r = _build(src, tmp_path, "out", vertex_err=True, row_group_size=16,
               n_feature_levels=2, level_bytes=320)
    t = pq.read_table(r.parquet)
    geom = t.column("geometry").combine_chunks()
    verr = np.asarray(t.column(VERTEX_ERR_COLUMN).combine_chunks().flatten())

    leaf, ring_offsets = _flatten_to_rings(geom)
    x, y = lonlat_to_xy(np.asarray(leaf.field(0)), np.asarray(leaf.field(1)))
    want = np.empty(len(x), dtype=np.uint8)
    for i in range(len(ring_offsets) - 1):
        lo, hi = int(ring_offsets[i]), int(ring_offsets[i + 1])
        want[lo:hi] = quantize_errors(
            vertex_errors(x[lo:hi].astype(np.float64), y[lo:hi].astype(np.float64)))
    assert verr.tolist() == want.tolist()


def _flatten_to_rings(geometry):
    """(leaf struct array, ring/part boundary offsets in leaf index space)."""
    cur = geometry
    last = None
    while pa.types.is_list(cur.type) or pa.types.is_large_list(cur.type):
        last = cur
        cur = cur.flatten()
    counts = np.diff(np.asarray(last.offsets)).astype(np.int64)
    offs = np.zeros(len(counts) + 1, dtype=np.int64)
    np.cumsum(counts, out=offs[1:])
    return cur, offs


# ---------------------------------------------------------------------------
# 3. Per-ring computation.
# ---------------------------------------------------------------------------

class TestPerRing:
    def test_every_rings_first_and_last_vertex_is_255(self, tmp_path):
        """Computed per ring, not per feature: a hole's own endpoints must be
        255 too, or thresholding would drop a ring's seam."""
        src = _family_src(tmp_path / "src.parquet", "MultiPolygon")
        r = _build(src, tmp_path, "out", vertex_err=True, row_group_size=16,
                   n_feature_levels=2, level_bytes=320)
        t = pq.read_table(r.parquet)
        geom = t.column("geometry").combine_chunks()
        verr = np.asarray(t.column(VERTEX_ERR_COLUMN).combine_chunks().flatten())
        _leaf, offs = _flatten_to_rings(geom)
        for i in range(len(offs) - 1):
            lo, hi = int(offs[i]), int(offs[i + 1])
            assert verr[lo] == 255 and verr[hi - 1] == 255, (
                f"ring {i} endpoints are {verr[lo]}/{verr[hi - 1]}, not 255")

    def test_a_squares_corners_outrank_a_collinear_midpoint(self, tmp_path):
        """One quad with a redundant vertex halfway along an edge: the four
        corners must all encode above the midpoint, which is collinear and so
        encodes 0."""
        wkb = [to_wkb(Polygon([(-118.4, 33.9), (-118.4, 33.95), (-118.4, 34.0),
                               (-118.3, 34.0), (-118.3, 33.9), (-118.4, 33.9)]))]
        src = _write(tmp_path / "src.parquet", wkb * 8)
        r = _build(src, tmp_path, "out", vertex_err=True, row_group_size=4,
                   n_feature_levels=1, level_bytes=None)
        t = pq.read_table(r.parquet)
        v = np.asarray(t.column(VERTEX_ERR_COLUMN).combine_chunks()[0].values)
        # ring order: corner, midpoint, corner, corner, corner, closing corner
        assert v[1] == 0, f"the collinear midpoint should encode 0, got {v[1]}"
        assert v[0] == 255 and v[5] == 255
        assert all(int(v[i]) > int(v[1]) for i in (2, 3, 4)), v.tolist()

    def test_a_two_vertex_line_is_all_255(self, tmp_path):
        src = _write(tmp_path / "src.parquet",
                     [to_wkb(LineString([(-118.4 + 0.01 * i, 33.9),
                                         (-118.3 + 0.01 * i, 34.0)]))
                      for i in range(16)])
        r = _build(src, tmp_path, "out", vertex_err=True, row_group_size=4,
                   n_feature_levels=1, level_bytes=None)
        t = pq.read_table(r.parquet)
        v = np.asarray(t.column(VERTEX_ERR_COLUMN).combine_chunks().flatten())
        assert v.tolist() == [255] * 32


# ---------------------------------------------------------------------------
# 4. Round-trip: the reader recipe reproduces Douglas-Peucker.
# ---------------------------------------------------------------------------

def _densified_src(path, n=120, per_edge=12, seed=17):
    """Quads whose edges are subdivided and jittered by a fraction of a grid
    unit. Unlike `_squares_src`, thresholding these actually DROPS vertices: the
    four corners carry errors in the hundreds of grid units while the subdivided
    edge points carry single digits, so a tolerance in between partitions them.
    """
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-3.5, -2.0)
        corners = [(cx, cy), (cx, cy + s), (cx + s, cy + s), (cx + s, cy), (cx, cy)]
        ring = []
        for (x0, y0), (x1, y1) in zip(corners, corners[1:]):
            for k in range(per_edge):
                f = k / per_edge
                jx, jy = rng.uniform(-2e-6, 2e-6, 2)
                ring.append((x0 + f * (x1 - x0) + jx, y0 + f * (y1 - y0) + jy))
        ring.append(corners[0])
        wkb.append(to_wkb(Polygon(ring)))
    return _write(path, wkb)


@pytest.mark.parametrize("tol_grid", [1.0, 8.0, 64.0, 512.0])
def test_the_column_reproduces_dp_at_a_tolerance(tmp_path, tol_grid):
    """docs/FORMAT.md's reader recipe: keep vertices with
    `q >= round(8*log2(1+t))`. That mask must equal the one derived from
    `vertex_errors` recomputed on the artifact's own coordinates."""
    src = _densified_src(tmp_path / "src.parquet")
    r = _build(src, tmp_path, "out", vertex_err=True, row_group_size=32,
               n_feature_levels=3, level_bytes=4_096)
    t = pq.read_table(r.parquet)
    geom = t.column("geometry").combine_chunks()
    verr = np.asarray(t.column(VERTEX_ERR_COLUMN).combine_chunks().flatten())

    threshold = int(np.rint(VERR_LOG2_STEPS * math.log2(1.0 + tol_grid)))
    got = verr >= threshold

    leaf, offs = _flatten_to_rings(geom)
    x, y = lonlat_to_xy(np.asarray(leaf.field(0)), np.asarray(leaf.field(1)))
    want = np.empty(len(x), dtype=bool)
    for i in range(len(offs) - 1):
        lo, hi = int(offs[i]), int(offs[i + 1])
        q = quantize_errors(vertex_errors(x[lo:hi].astype(np.float64),
                                          y[lo:hi].astype(np.float64)))
        want[lo:hi] = q >= threshold
    assert got.tolist() == want.tolist()
    assert want.any() and not want.all(), (
        f"tolerance {tol_grid} keeps {want.sum()}/{len(want)} vertices - the "
        "fixture must actually exercise a partial mask")


# ---------------------------------------------------------------------------
# 5. Off by default.
# ---------------------------------------------------------------------------

class TestOffByDefault:
    def test_no_column_and_no_header_key(self, tmp_path):
        src = _squares_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", **_POLYGON_KW)
        assert pq.ParquetFile(r.parquet).schema_arrow.names == ["geometry"]
        header = Manifest.read(str(r.manifest)).header
        assert VERTEX_ERR_COLUMN not in header
        assert "byte_length_verr" not in header["fields"]

    def test_a_default_build_still_reproduces_the_shipped_conformance_manifest(
            self, tmp_path):
        """The strongest available "byte-identical to before this change" pin:
        `conformance/fixtures/polygon_geoarrow.gpqm` is committed, and
        `Manifest.write` gzips deterministically, so a default build of the same
        input must reproduce it byte for byte."""
        import sys
        from pathlib import Path

        root = Path(__file__).resolve().parents[3]
        sys.path.insert(0, str(root / "conformance"))
        try:
            import generate as gen
        finally:
            sys.path.pop(0)
        gen._polygon_geoarrow(tmp_path, "polygon_geoarrow")
        built = (tmp_path / "polygon_geoarrow.gpqm").read_bytes()
        shipped = (root / "conformance" / "fixtures"
                   / "polygon_geoarrow.gpqm").read_bytes()
        # The committed fixture predates the supplied-footer keys (`parquet_bytes`,
        # `footer`), which a build now appends to the header. Everything else -- every
        # other header key and the whole layer stream -- must still match byte for byte.
        import gzip
        import json
        import struct

        def split(gz):
            raw = gzip.decompress(gz)
            (n,) = struct.unpack_from("<I", raw, 8)
            return json.loads(raw[12:12 + n]), raw[12 + n:]

        built_header, built_layers = split(built)
        shipped_header, shipped_layers = split(shipped)
        for key in ("parquet_bytes", "footer"):
            built_header.pop(key)
            shipped_header.pop(key, None)
        assert built_header == shipped_header
        assert built_layers == shipped_layers

    def test_a_user_column_named_vertex_err_passes_through_when_off(self, tmp_path):
        values = (np.arange(400) % 7).astype(np.int64)
        src = _squares_src(tmp_path / "src.parquet",
                           extra={VERTEX_ERR_COLUMN: pa.array(values)})
        r = _build(src, tmp_path, "out", **_POLYGON_KW)
        t = pq.read_table(r.parquet)
        assert t.schema.names == [VERTEX_ERR_COLUMN, "geometry"]
        assert t.schema.field(VERTEX_ERR_COLUMN).type == pa.int64()
        assert sorted(t.column(VERTEX_ERR_COLUMN).to_pylist()) == sorted(values.tolist())

    def test_the_opt_in_refuses_to_shadow_a_user_column(self, tmp_path):
        src = _squares_src(tmp_path / "src.parquet",
                           extra={VERTEX_ERR_COLUMN: pa.array(np.zeros(400, np.int64))})
        with pytest.raises(ValueError, match=VERTEX_ERR_COLUMN):
            _build(src, tmp_path, "out", vertex_err=True,
                   **_POLYGON_KW)


# ---------------------------------------------------------------------------
# 6. Placement and the manifest.
# ---------------------------------------------------------------------------

class TestPlacementAndManifest:
    def test_the_column_sits_immediately_before_geometry(self, tmp_path):
        src = _squares_src(tmp_path / "src.parquet",
                           extra={"note": pa.array(["n"] * 400)})
        r = _build(src, tmp_path, "out", vertex_err=True,
                   lod_column=True, **_POLYGON_KW)
        assert pq.ParquetFile(r.parquet).schema_arrow.names == [
            "note", "lod_level", VERTEX_ERR_COLUMN, "geometry"]

    def test_the_header_records_the_encoding(self, tmp_path):
        src = _squares_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", vertex_err=True,
                   **_POLYGON_KW)
        header = Manifest.read(str(r.manifest)).header
        assert header[VERTEX_ERR_COLUMN] == {"encoding": "log2x8", "units": "grid"}
        assert header["fields"][-1] == "byte_length_verr"

    def test_byte_offset_geom_minus_byte_length_verr_addresses_the_chunk(
            self, tmp_path):
        """The whole reason no offset array is needed. Checked against the
        Parquet footer, which is the authority on where the chunk really is."""
        src = _squares_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", vertex_err=True,
                   **_POLYGON_KW)
        md = pq.ParquetFile(r.parquet).metadata
        vi = _resolve_leaf_index(md, f"{VERTEX_ERR_COLUMN}.list.element")
        m = Manifest.read(str(r.manifest))
        seen = 0
        for layer in m.layers:
            for i in range(len(layer.row_count)):
                # Layers are written in row-group order, contiguously from 0.
                c = md.row_group(seen).column(vi)
                off = int(layer.byte_offset_geom[i]) - int(layer.byte_length_verr[i])
                assert off == c.data_page_offset, f"row group {seen}"
                assert int(layer.byte_length_verr[i]) == c.total_compressed_size
                seen += 1
        assert seen == md.num_row_groups

    def test_wkb_encoding_carries_the_column_too(self, tmp_path):
        """`encoding="wkb"` writes an opaque binary geometry leaf, but the
        alignment rule is about the geometry's VERTICES, which survive the
        encoding - so the column is written, in the same place, and addressed the
        same way. What does NOT survive is `num_values`: for WKB it is the row
        count (one binary value per row), so a WKB reader gets the vertex count
        from the decoded geometry rather than the manifest. FORMAT.md says so."""
        src = _squares_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", encoding="wkb",
                   vertex_err=True, **_POLYGON_KW)
        assert pq.ParquetFile(r.parquet).schema_arrow.names == [
            VERTEX_ERR_COLUMN, "geometry"]
        md = pq.ParquetFile(r.parquet).metadata
        vi = _resolve_leaf_index(md, f"{VERTEX_ERR_COLUMN}.list.element")
        m = Manifest.read(str(r.manifest))
        layer = m.layers[0]
        assert int(layer.byte_length_verr[0]) == md.row_group(0).column(vi).total_compressed_size
        assert int(layer.byte_offset_geom[0]) - int(layer.byte_length_verr[0]) == \
            md.row_group(0).column(vi).data_page_offset
        assert int(layer.num_values[0]) == int(layer.row_count[0]), (
            "for WKB, num_values is the row count - not the vertex count, and so "
            "not the vertex_err value count either")

    def test_num_values_is_also_the_vertex_err_value_count(self, tmp_path):
        """FORMAT.md leans on this: no separate count array is written because
        the geometry leaf's `num_values` already is the vertex count."""
        src = _squares_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", vertex_err=True,
                   **_POLYGON_KW)
        md = pq.ParquetFile(r.parquet).metadata
        vi = _resolve_leaf_index(md, f"{VERTEX_ERR_COLUMN}.list.element")
        m = Manifest.read(str(r.manifest))
        seen = 0
        for layer in m.layers:
            for i in range(len(layer.row_count)):
                assert md.row_group(seen).column(vi).num_values == \
                    int(layer.num_values[i])
                seen += 1


# ---------------------------------------------------------------------------
# 7. Points ignore the flag, with a warning.
# ---------------------------------------------------------------------------

def _points_src(path, n=2_000, seed=7):
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    return _write(path, [to_wkb(Point(a, b)) for a, b in zip(lon, lat)])


def test_multipoint_is_refused_rather_than_given_a_meaningless_column(tmp_path):
    """A MultiPoint reaches GeometryPipeline (nesting depth 1) and has the same
    Arrow shape as a LineString, so nothing structural stops DP from running down
    it - and the result would be a deterministic column of nonsense over an
    unordered bag of points. Refused on the geometry type instead."""
    from shapely import MultiPoint
    wkb = [to_wkb(MultiPoint([(-118.4 + 0.01 * i, 33.9), (-118.3 + 0.01 * i, 34.0),
                              (-118.2 + 0.01 * i, 33.8)])) for i in range(20)]
    src = _write(tmp_path / "src.parquet", wkb)
    with pytest.raises(ValueError, match="vertex_err is not defined"):
        _build(src, tmp_path, "out", vertex_err=True,
               row_group_size=8, n_feature_levels=1, level_bytes=None)


def test_points_warn_and_ignore_the_flag(tmp_path):
    """A point has no vertex error to record - there is no chord it could
    deviate from - so the flag is a no-op rather than an error, loudly."""
    src = _points_src(tmp_path / "src.parquet")
    with pytest.warns(UserWarning, match="vertex_err"):
        r = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm",
                                vertex_err=True, targets=(600, 1_300), row_group_size=256)
    assert pq.ParquetFile(r.parquet).schema_arrow.names == ["geometry"]
    header = Manifest.read(str(r.manifest)).header
    assert VERTEX_ERR_COLUMN not in header
    assert "byte_length_verr" not in header["fields"]


# ---------------------------------------------------------------------------
# 8. The CLI flag.
# ---------------------------------------------------------------------------

def test_cli_vertex_err_flag(tmp_path):
    src = _squares_src(tmp_path / "src.parquet")
    out = tmp_path / "cli.parquet"
    assert main(["build", str(src), str(out), "--row-group-size", "64",
                 "--feature-levels", "3", "--level-bytes", "320",
                 "--vertex-err"]) == 0
    assert pq.ParquetFile(out).schema_arrow.names == [VERTEX_ERR_COLUMN, "geometry"]
    header = Manifest.read(str(out.with_suffix(".gpqm"))).header
    assert header[VERTEX_ERR_COLUMN] == {"encoding": "log2x8", "units": "grid"}


def test_cli_omits_the_column_by_default(tmp_path):
    src = _squares_src(tmp_path / "src.parquet")
    out = tmp_path / "cli.parquet"
    assert main(["build", str(src), str(out), "--row-group-size", "64",
                 "--feature-levels", "3", "--level-bytes", "320"]) == 0
    assert pq.ParquetFile(out).schema_arrow.names == ["geometry"]


# ---------------------------------------------------------------------------
# 9. Row order and row-group boundaries are unchanged by the flag.
# ---------------------------------------------------------------------------

def test_the_flag_moves_no_row(tmp_path):
    src = _squares_src(tmp_path / "src.parquet")
    off = _build(src, tmp_path, "off", **_POLYGON_KW)
    on = _build(src, tmp_path, "on", vertex_err=True,
                **_POLYGON_KW)
    assert (pq.read_table(off.parquet).column("geometry").to_pylist()
            == pq.read_table(on.parquet).column("geometry").to_pylist())

    def arrays(manifest):
        m = Manifest.read(str(manifest))
        fields = ("hilbert_start", "row_start", "row_count", "num_values",
                  "max_extent")
        return [{f: getattr(layer, f).tolist() for f in fields} for layer in m.layers]

    assert arrays(off.manifest) == arrays(on.manifest)


# ---------------------------------------------------------------------------
# 10. The batch entry point in core/simplify.py must agree with the per-ring one.
# ---------------------------------------------------------------------------

def test_vertex_errors_ranges_matches_the_single_ring_function():
    """`vertex_errors_ranges` exists to avoid per-ring numpy overhead across
    hundreds of thousands of rings; it must produce IDENTICAL errors, not
    merely similar ones, or the wire values would depend on which entry point
    the writer happened to call."""
    from co_geoparquet.core.simplify import vertex_errors_ranges

    rng = np.random.default_rng(3)
    sizes = [0, 1, 2, 3, 4, 5, 9, 12, 40, 400, 4_000]
    xs, ys, offs = [], [], [0]
    for n in sizes:
        x = np.rint(rng.uniform(0, 2 ** 31 - 1, n))
        y = np.rint(rng.uniform(0, 2 ** 31 - 1, n))
        # A closed ring too: first == last, which is the den == 0 branch.
        if n >= 3:
            x[-1], y[-1] = x[0], y[0]
        xs.append(x)
        ys.append(y)
        offs.append(offs[-1] + n)
    xs = np.concatenate(xs) if xs else np.empty(0)
    ys = np.concatenate(ys) if ys else np.empty(0)
    offs = np.array(offs, dtype=np.int64)

    got = vertex_errors_ranges(xs, ys, offs)
    for i in range(len(offs) - 1):
        lo, hi = int(offs[i]), int(offs[i + 1])
        want = vertex_errors(xs[lo:hi], ys[lo:hi])
        assert np.array_equal(got[lo:hi], want, equal_nan=True), (
            f"ring {i} (n={hi - lo}) differs")


def test_vertex_errors_ranges_matches_on_real_collinear_and_duplicate_rings():
    """The cases a random fixture will not produce: fully collinear rings (every
    interior error 0, so the argmax lands on an endpoint) and rings of repeated
    identical vertices (a zero-length chord at every level)."""
    from co_geoparquet.core.simplify import vertex_errors_ranges

    rings = [
        np.arange(11, dtype=np.float64),          # collinear, x varying
        np.zeros(7),                              # all identical
        np.array([0., 5., 0., 5., 0.]),           # zig-zag, closed
    ]
    ys_by_ring = [np.zeros(11), np.zeros(7), np.array([0., 1., 2., 1., 0.])]
    xs = np.concatenate(rings)
    ys = np.concatenate(ys_by_ring)
    offs = np.array([0, 11, 18, 23], dtype=np.int64)

    got = vertex_errors_ranges(xs, ys, offs)
    for i in range(len(offs) - 1):
        lo, hi = int(offs[i]), int(offs[i + 1])
        want = vertex_errors(xs[lo:hi], ys[lo:hi])
        assert np.array_equal(got[lo:hi], want, equal_nan=True), f"ring {i}"
