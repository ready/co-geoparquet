"""Task 9: `co_geoparquet.build(src, out)` on point input with the default
`encoding="geoarrow"` used to emit a legacy quantized int32 `x`/`y` grid with
no `geo` file metadata - not GeoParquet at all. `build/density_builder.py`'s GeoArrow
branch is fixed here to de-quantize back to lon/lat and write a GeoArrow-native
`struct<x: double, y: double>` `geometry` column plus `geo` metadata.

Mirrors `tests/test_wkb_geometry_and_streaming_point.py` (the WKB
regression-guard style) rather than inventing a new one.
"""
import json

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline


def _fcfg(tmp_path, **kw):
    return FeatureConfig(out_parquet=tmp_path / "p.parquet", out_manifest=tmp_path / "p.gpqm",
                         row_group_size=2_000, **kw)


# ---------------------------------------------------------------------------
# 1. Streaming point + GeoArrow: currently-broken case.
# ---------------------------------------------------------------------------

class TestStreamingPointGeoArrowIsRealGeoParquet:
    def test_geometry_column_is_a_struct_of_two_doubles(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        t = s.field("geometry").type
        assert str(t.field(0).type) == "double" and str(t.field(1).type) == "double"
        assert "x" not in s.names and "y" not in s.names

    def test_geo_file_metadata_is_present(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        assert meta is not None and b"geo" in meta
        geo = json.loads(meta[b"geo"])
        assert geo["primary_column"] == "geometry"
        assert geo["columns"]["geometry"]["encoding"] == "point"


# ---------------------------------------------------------------------------
# 2. Two builds of the same point GeoArrow input are byte-identical -
#    reproducibility, checked in both `lod_column` modes.
# ---------------------------------------------------------------------------

#: Both `lod_column` modes: the level rides through the streaming sort as a hidden
#: column (`build/density_builder.py`'s `_LEVEL`) and is only projected into the output when
#: asked for, so the two modes take different projection paths to the same rows -
#: reproducibility has to hold in each. Off is the default and therefore the shipped
#: shape; on is what a consumer opting into `WHERE lod_level <= 1` gets.
_BOTH_MODES = pytest.mark.parametrize("lod_column", [False, True])


def _build_twice_geoarrow(tmp_path, src, lod_column=False):
    cfg_a = _fcfg(tmp_path / "a", lod_column=lod_column)
    (tmp_path / "a").mkdir()
    r_a = FeaturePipeline(cfg_a).build(str(src))
    cfg_b = _fcfg(tmp_path / "b", lod_column=lod_column)
    (tmp_path / "b").mkdir()
    r_b = FeaturePipeline(cfg_b).build(str(src))
    return cfg_a, r_a, cfg_b, r_b


@_BOTH_MODES
class TestPointGeoArrowBuildIsReproducible:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points, lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_geoarrow(
            tmp_path, geoparquet_points, lod_column)
        pb_a = cfg_a.out_parquet.read_bytes()
        pb_b = cfg_b.out_parquet.read_bytes()
        assert pb_a == pb_b, (
            f"GeoArrow Parquet bytes differ between two builds of the same input: "
            f"{len(pb_a)} B vs {len(pb_b)} B")

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points,
                                                 lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_geoarrow(
            tmp_path, geoparquet_points, lod_column)
        m_a = Manifest.read(str(cfg_a.out_manifest))
        m_b = Manifest.read(str(cfg_b.out_manifest))
        assert len(m_a.layers) == len(m_b.layers)
        assert len(m_a.layers) >= 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "num_values")
        for i, (la, lb) in enumerate(zip(m_a.layers, m_b.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"


# ---------------------------------------------------------------------------
# 3. Same, for WKB.
# ---------------------------------------------------------------------------

def _build_twice_wkb(tmp_path, src, lod_column=False):
    cfg_a = _fcfg(tmp_path / "a", encoding="wkb", lod_column=lod_column)
    (tmp_path / "a").mkdir()
    r_a = FeaturePipeline(cfg_a).build(str(src))
    cfg_b = _fcfg(tmp_path / "b", encoding="wkb", lod_column=lod_column)
    (tmp_path / "b").mkdir()
    r_b = FeaturePipeline(cfg_b).build(str(src))
    return cfg_a, r_a, cfg_b, r_b


@_BOTH_MODES
class TestPointWKBBuildIsReproducible:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points, lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_wkb(
            tmp_path, geoparquet_points, lod_column)
        pb_a = cfg_a.out_parquet.read_bytes()
        pb_b = cfg_b.out_parquet.read_bytes()
        assert pb_a == pb_b

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points,
                                                 lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_wkb(
            tmp_path, geoparquet_points, lod_column)
        m_a = Manifest.read(str(cfg_a.out_manifest))
        m_b = Manifest.read(str(cfg_b.out_manifest))
        assert len(m_a.layers) == len(m_b.layers)
        assert len(m_a.layers) >= 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom")
        for i, (la, lb) in enumerate(zip(m_a.layers, m_b.layers)):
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
    cfg = _fcfg(tmp_path, encoding="wkb")
    result = FeaturePipeline(cfg).build(geoparquet_points)

    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    rows = con.execute(f"""
        SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
        FROM read_parquet('{result.parquet}')
        GROUP BY 1 ORDER BY 1
    """).fetchall()
    assert any(t == "POINT" for t, _n in rows)



# ---------------------------------------------------------------------------
# 6. Task 18: Hilbert-tie sort stability. `build/feature.py`'s np.lexsort is
#    stable (ties keep source order); `build/density_builder.py`'s DuckDB ORDER BY was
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
#    reproducibility check, even when two builds genuinely disagree on which
#    physical row lands first - two rows with identical geometry and no other
#    column produce identical bytes at that position regardless of which one
#    DuckDB put there. A distinguishing per-row attribute (`fid` below) is
#    what makes a tie-break disagreement show up as differing bytes at all.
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
    assert surplus == len(_HILBERT_TIE_PAIRS), (
        f"expected exactly {len(_HILBERT_TIE_PAIRS)} surplus rows from "
        f"{len(_HILBERT_TIE_PAIRS)} deliberate duplicate pairs, got {surplus} - "
        "either a pair collapsed onto an existing point by chance, or the "
        "fixture stopped producing genuine ties"
    )
    for src_i, tgt_i in _HILBERT_TIE_PAIRS:
        assert h[src_i] == h[tgt_i], f"pair ({src_i}, {tgt_i}) did not collide"


@_BOTH_MODES
class TestPointBuildIsReproducibleWithHilbertTies:
    """The same reproducibility contract as TestPointGeoArrowBuildIsReproducible,
    but on a fixture with genuine Hilbert ties - the case that fixture, and the
    plain `geoparquet_points` fixture, cannot exercise at all: DuckDB's `ORDER
    BY` must break a tie the same way on every run, not just produce output
    that merely looks plausible."""

    def test_parquet_bytes_are_identical(self, tmp_path,
                                         geoparquet_points_with_hilbert_ties, lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_geoarrow(
            tmp_path, geoparquet_points_with_hilbert_ties, lod_column)
        pb_a = cfg_a.out_parquet.read_bytes()
        pb_b = cfg_b.out_parquet.read_bytes()
        first_diff = next((i for i, (a, b) in enumerate(zip(pb_a, pb_b)) if a != b), None)
        assert pb_a == pb_b, (
            f"GeoArrow Parquet bytes differ with Hilbert ties present between two "
            f"builds of the same input: {len(pb_a)} B vs {len(pb_b)} B, first "
            f"differing byte {first_diff} - DuckDB's ORDER BY broke a tie "
            f"differently across the two builds")

    def test_manifest_layer_arrays_are_identical(self, tmp_path,
                                                 geoparquet_points_with_hilbert_ties,
                                                 lod_column):
        cfg_a, r_a, cfg_b, r_b = _build_twice_geoarrow(
            tmp_path, geoparquet_points_with_hilbert_ties, lod_column)
        m_a = Manifest.read(str(cfg_a.out_manifest))
        m_b = Manifest.read(str(cfg_b.out_manifest))
        assert len(m_a.layers) == len(m_b.layers)

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "num_values")
        for i, (la, lb) in enumerate(zip(m_a.layers, m_b.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"
