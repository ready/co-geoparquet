"""Task 9: `co_geoparquet.build(src, out, streaming=True)` on point input with the
default `encoding="geoarrow"` used to emit a legacy quantized int32 `x`/`y`
grid with no `geo` file metadata - not GeoParquet at all, unlike the other
three path/encoding combinations. `build/stream.py`'s GeoArrow branch is fixed
here to de-quantize back to lon/lat and write the same GeoArrow-native
`struct<x: double, y: double>` `geometry` column plus `geo` metadata that
`build/feature.py` (the in-memory point path) already writes - so the two
paths' point output is byte-identical, exactly as the vertex paths already are.

Mirrors `tests/test_stream.py` (the streaming/in-memory comparison style for
this same builder) and `tests/test_wkb_geometry_and_streaming_point.py`
(the WKB regression-guard style) rather than inventing a new one.
"""
import json

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import read_manifest
from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline


def _fcfg(tmp_path, **kw):
    return FeatureConfig(out_parquet=tmp_path / "p.parquet", out_manifest=tmp_path / "p.gpqm",
                         row_group_size=2_000, **kw)


# ---------------------------------------------------------------------------
# 1. Streaming point + GeoArrow: currently-broken case.
# ---------------------------------------------------------------------------

class TestStreamingPointGeoArrowIsRealGeoParquet:
    def test_geometry_column_is_a_struct_of_two_doubles(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, streaming=True)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        t = s.field("geometry").type
        assert str(t.field(0).type) == "double" and str(t.field(1).type) == "double"
        assert "x" not in s.names and "y" not in s.names

    def test_geo_file_metadata_is_present(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, streaming=True)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        assert meta is not None and b"geo" in meta
        geo = json.loads(meta[b"geo"])
        assert geo["primary_column"] == "geometry"
        assert geo["columns"]["geometry"]["encoding"] == "point"


# ---------------------------------------------------------------------------
# 2. Streaming and in-memory point GeoArrow output are byte-identical - the
#    acceptance criterion.
# ---------------------------------------------------------------------------

#: Both `lod_column` modes: the level rides through the streaming sort as a hidden
#: column (`build/stream.py`'s `_LEVEL`) and is only projected into the output when
#: asked for, so the two modes take different projection paths to the same rows -
#: byte-identity has to hold in each. Off is the default and therefore the shipped
#: shape; on is what a consumer opting into `WHERE lod_level <= 1` gets.
_BOTH_MODES = pytest.mark.parametrize("lod_column", [False, True])


def _build_both_geoarrow(tmp_path, src, lod_column=False):
    cfg_mem = _fcfg(tmp_path / "mem", lod_column=lod_column)
    (tmp_path / "mem").mkdir()
    r_mem = FeaturePipeline(cfg_mem).build(str(src))
    cfg_stream = _fcfg(tmp_path / "stream", streaming=True, lod_column=lod_column)
    (tmp_path / "stream").mkdir()
    r_stream = FeaturePipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


@_BOTH_MODES
class TestPointGeoArrowStreamingIsByteIdenticalToInMemory:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points, lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(
            tmp_path, geoparquet_points, lod_column)
        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream, (
            f"GeoArrow Parquet bytes differ: in-memory {len(pb_mem)} B vs streaming "
            f"{len(pb_stream)} B")

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points,
                                                 lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(
            tmp_path, geoparquet_points, lod_column)
        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        assert len(m_mem.layers) >= 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "num_values")
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"


# ---------------------------------------------------------------------------
# 3. Same, for WKB - a regression guard (this direction already worked).
# ---------------------------------------------------------------------------

def _build_both_wkb(tmp_path, src, lod_column=False):
    cfg_mem = _fcfg(tmp_path / "mem", encoding="wkb", lod_column=lod_column)
    (tmp_path / "mem").mkdir()
    r_mem = FeaturePipeline(cfg_mem).build(str(src))
    cfg_stream = _fcfg(tmp_path / "stream", encoding="wkb", streaming=True,
                       lod_column=lod_column)
    (tmp_path / "stream").mkdir()
    r_stream = FeaturePipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


@_BOTH_MODES
class TestPointWKBStreamingIsByteIdenticalToInMemory:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points, lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_wkb(
            tmp_path, geoparquet_points, lod_column)
        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points,
                                                 lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_wkb(
            tmp_path, geoparquet_points, lod_column)
        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        assert len(m_mem.layers) >= 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom")
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"


# ---------------------------------------------------------------------------
# 4. Streaming point output reads in DuckDB (core `spatial` for WKB; the
#    community `duck_geoarrow` extension for GeoArrow - not exercised here to
#    avoid a network-dependent INSTALL ... FROM community in the suite, same
#    convention as tests/test_encodings.py. Run manually; see the task-9 report.
# ---------------------------------------------------------------------------

def test_duckdb_core_spatial_reads_streaming_point_wkb(tmp_path, geoparquet_points):
    cfg = _fcfg(tmp_path, encoding="wkb", streaming=True)
    result = FeaturePipeline(cfg).build(geoparquet_points)

    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    rows = con.execute(f"""
        SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
        FROM read_parquet('{result.parquet}')
        GROUP BY 1 ORDER BY 1
    """).fetchall()
    print("DuckDB ST_GeometryType (streaming point WKB):", rows)
    assert any(t == "POINT" for t, _n in rows)


# ---------------------------------------------------------------------------
# 5. `_write_geometry_artifact` (build/vertex.py) validates `encoding` itself,
#    not only in its two public callers.
# ---------------------------------------------------------------------------

def test_write_geometry_artifact_raises_on_invalid_encoding_called_directly(tmp_path):
    from co_geoparquet.build.vertex import _write_geometry_artifact

    geometry = pa.array([], type=pa.list_(pa.field(
        "vertices", pa.struct([pa.field("x", pa.float64()), pa.field("y", pa.float64())]))))
    attrs = pa.table({})
    with pytest.raises(ValueError, match="geoarrow.*wkb|wkb.*geoarrow"):
        _write_geometry_artifact(attrs, geometry, "LineString", [], 0,
                                 str(tmp_path / "z.parquet"), str(tmp_path / "z.gpqm"),
                                 10_000, 2**31 // 64, encoding="shapefile")


# ---------------------------------------------------------------------------
# 6. Task 18: Hilbert-tie sort stability. `build/feature.py`'s np.lexsort is
#    stable (ties keep source order); `build/stream.py`'s DuckDB ORDER BY was
#    not, so two points quantizing to the exact same 31-bit grid cell (see
#    core/quantize.py's docstring: 18.7mm at the equator) could come out in a
#    different order between the two paths - byte-identity broken, but only
#    when a tie actually occurs. That never happens by chance in the plain
#    `geoparquet_points` fixture (20,000 points spread over ~5x5 degrees) or
#    real fixtures below ~10,000,000 points (see the task-18 report) - so this
#    fixture manufactures ties deliberately: exact coordinate duplicates,
#    which are simply the diameter-zero case of "closer than 18.7mm", spliced
#    at scattered positions so nothing about array adjacency does the
#    tie-break's job by accident.
#
#    Critical fixture detail: a geometry-only duplicate is invisible to a
#    byte-identity check, even when the two paths genuinely disagree on
#    which physical row lands first - two rows with identical geometry and
#    no other column produce identical bytes at that position regardless of
#    which one DuckDB put there. A distinguishing per-row attribute (`fid`
#    below) is what makes a tie-break disagreement show up as differing
#    bytes at all; the first version of this fixture omitted it and passed
#    even against the unfixed streaming path, proving nothing.
# ---------------------------------------------------------------------------

#: (source_index, target_index) pairs: the coordinate at source_index is
#: copied onto target_index, deliberately far from it in the 300-row array.
_HILBERT_TIE_PAIRS = [(10, 210), (35, 260), (60, 5), (95, 240), (140, 20), (180, 290)]


def _make_tied_lonlat(n=300, seed=11, pairs=_HILBERT_TIE_PAIRS):
    import numpy as np
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    for src_i, tgt_i in pairs:
        lon[tgt_i] = lon[src_i]
        lat[tgt_i] = lat[src_i]
    return lon, lat


@pytest.fixture
def geoparquet_points_with_hilbert_ties(tmp_path):
    """300 real-shaped points with 6 deliberate exact-coordinate duplicates
    (see `_HILBERT_TIE_PAIRS`) spliced in at scattered positions - the
    fixture shape needed to exercise the sort-tie-break bug at all - plus a
    per-row `fid` attribute column so a tie-break disagreement actually shows
    up as a byte difference (see the comment above: geometry alone can't
    distinguish two rows that share a Hilbert cell).
    """
    from shapely import Point, to_wkb
    lon, lat = _make_tied_lonlat()
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary()),
                  "fid": pa.array(np.arange(len(lon), dtype=np.int64))})
    p = tmp_path / "src_ties.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


def test_fixture_actually_creates_hilbert_ties():
    """Prove the fixture's collisions are real before trusting it as a test:
    quantize the same lon/lat this fixture writes and count duplicate Hilbert
    values directly, exactly as the task-18 diagnosis did on the 10M-point
    production build (6 pairs, 6 surplus rows)."""
    from co_geoparquet.core.hilbert import xy_to_hilbert
    from co_geoparquet.core.quantize import lonlat_to_xy

    lon, lat = _make_tied_lonlat()
    x, y = lonlat_to_xy(lon, lat)
    h = xy_to_hilbert(x, y)
    vals, counts = np.unique(h, return_counts=True)
    surplus = int((counts[counts > 1] - 1).sum())
    print(f"hilbert ties: {int((counts > 1).sum())} distinct values repeated, "
          f"{surplus} surplus rows")
    assert surplus == len(_HILBERT_TIE_PAIRS), (
        f"expected exactly {len(_HILBERT_TIE_PAIRS)} surplus rows from "
        f"{len(_HILBERT_TIE_PAIRS)} deliberate duplicate pairs, got {surplus} - "
        "either a pair collapsed onto an existing point by chance, or the "
        "fixture stopped producing genuine ties"
    )
    for src_i, tgt_i in _HILBERT_TIE_PAIRS:
        assert h[src_i] == h[tgt_i], f"pair ({src_i}, {tgt_i}) did not collide"


@_BOTH_MODES
class TestPointStreamingIsByteIdenticalWithHilbertTies:
    """The same byte-identity contract as
    TestPointGeoArrowStreamingIsByteIdenticalToInMemory, but on a fixture with
    genuine Hilbert ties - the case that fixture, and the plain
    `geoparquet_points` fixture, cannot exercise at all."""

    def test_parquet_bytes_are_identical(self, tmp_path,
                                         geoparquet_points_with_hilbert_ties, lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(
            tmp_path, geoparquet_points_with_hilbert_ties, lod_column)
        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        first_diff = next((i for i, (a, b) in enumerate(zip(pb_mem, pb_stream)) if a != b), None)
        assert pb_mem == pb_stream, (
            f"GeoArrow Parquet bytes differ with Hilbert ties present: in-memory "
            f"{len(pb_mem)} B vs streaming {len(pb_stream)} B, first differing byte "
            f"{first_diff} - the streaming path's DuckDB ORDER BY broke a tie "
            f"differently than in-memory's stable np.lexsort")

    def test_manifest_layer_arrays_are_identical(self, tmp_path,
                                                 geoparquet_points_with_hilbert_ties,
                                                 lod_column):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(
            tmp_path, geoparquet_points_with_hilbert_ties, lod_column)
        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "num_values")
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"
