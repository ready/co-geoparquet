"""Task 7: extend WKB output to the three build paths that previously raised
NotImplementedError - VertexPipeline in-memory, VertexPipeline streaming, and
FeaturePipeline streaming (the point path).

Mirrors `tests/test_encodings.py` (the non-streaming point path's WKB tests)
and `tests/test_vertex_streaming_byte_identity.py` (the streaming/in-memory
byte-identity contract) rather than inventing a new test style.
"""
from pathlib import Path
import json

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import _DILATED_FIELDS_02, _FIELDS_02, read_manifest
from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline, VertexConfig, VertexPipeline

#: A committed 35,000-row slice of real building footprints (60 of them MultiPolygon, so the
#: depth-3 path is exercised). Small enough to live in the repo, which is what lets this file
#: run anywhere -- CI included -- rather than against a path on one machine.
BUILDINGS_LA = str(Path(__file__).parent / "data" / "buildings_la_sample.parquet")


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture(scope="module")
def la_buildings_geoparquet(tmp_path_factory):
    """A real slice of LA building footprints (depth-3 MultiPolygon), written
    as GeoParquet (`geometry` column + `geo` metadata) - the shape both the
    in-memory and streaming VertexPipeline paths need."""
    p = tmp_path_factory.mktemp("wkb_geom") / "la_slice.parquet"
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; SET enable_geoparquet_conversion=false;")
    con.execute(f"""
        COPY (SELECT wkb AS geometry FROM read_parquet('{BUILDINGS_LA}') LIMIT 20000)
        TO '{p}' (FORMAT PARQUET)
    """)
    t = pq.read_table(p)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


@pytest.fixture
def geoparquet_points(tmp_path):
    """Same shape as conftest.py's fixture of the same name, duplicated here
    with a smaller N so streaming-point tests run quickly."""
    from shapely import Point, to_wkb
    rng = np.random.default_rng(7)
    n = 20_000
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    p = tmp_path / "pts.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


def _vcfg(tmp_path, **kw):
    defaults = dict(row_group_size=2_000, target_bytes=131_072,
                    n_feature_levels=4, selector="area")
    defaults.update(kw)
    return VertexConfig(out_parquet=tmp_path / "g.parquet", out_manifest=tmp_path / "g.gpqm",
                        **defaults)


def _fcfg(tmp_path, **kw):
    return FeatureConfig(out_parquet=tmp_path / "p.parquet", out_manifest=tmp_path / "p.gpqm",
                         row_group_size=2_000, **kw)


# ---------------------------------------------------------------------------
# 1. In-memory vertex path
# ---------------------------------------------------------------------------

class TestVertexInMemoryWKB:
    def test_wkb_works_and_has_a_single_binary_geometry_leaf(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb")
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
        assert result.parquet.exists()
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        assert str(s.field("geometry").type) in ("binary", "large_binary")
        assert "x" not in s.names and "y" not in s.names

    def test_manifest_has_the_dilated_02_fields_and_round_trips(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb")
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
        m = read_manifest(str(result.manifest))
        assert m.header["fields"] == [n for n, _ in _DILATED_FIELDS_02]
        assert "byte_offset_geom" in m.header["fields"]
        assert "byte_offset_x" not in m.header["fields"]
        assert "byte_offset_y" not in m.header["fields"]
        assert m.header["encoding"] == "wkb"
        for layer in m.layers:
            assert layer.has_geom_field()
            assert len(layer.hilbert_start) == len(layer.row_count) + 1

    def test_geo_metadata_says_wkb(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb")
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        geo = json.loads(meta[b"geo"])
        assert geo["columns"]["geometry"]["encoding"] == "WKB"


# ---------------------------------------------------------------------------
# 2. Streaming vertex path
# ---------------------------------------------------------------------------

class TestVertexStreamingWKB:
    def test_wkb_works_streaming(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb", streaming=True, batch_size=5_000)
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
        assert result.parquet.exists()
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        assert str(s.field("geometry").type) in ("binary", "large_binary")
        assert "x" not in s.names and "y" not in s.names

    def test_manifest_has_the_dilated_02_fields(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb", streaming=True, batch_size=5_000)
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
        m = read_manifest(str(result.manifest))
        assert m.header["fields"] == [n for n, _ in _DILATED_FIELDS_02]
        assert "byte_offset_x" not in m.header["fields"]
        for layer in m.layers:
            assert layer.has_geom_field()


# ---------------------------------------------------------------------------
# 3. Streaming point path
# ---------------------------------------------------------------------------

class TestPointStreamingWKB:
    def test_wkb_works_streaming(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb", streaming=True)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        assert result.parquet.exists()
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        assert str(s.field("geometry").type) in ("binary", "large_binary")
        assert "x" not in s.names and "y" not in s.names

    def test_manifest_has_the_base_02_fields(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb", streaming=True)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        m = read_manifest(str(result.manifest))
        assert m.header["fields"] == [n for n, _ in _FIELDS_02]
        assert "byte_offset_x" not in m.header["fields"]
        assert "byte_offset_y" not in m.header["fields"]
        for layer in m.layers:
            assert layer.has_geom_field()
            assert len(layer.hilbert_start) == len(layer.row_count) + 1

    def test_geo_metadata_says_wkb(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb", streaming=True)
        result = FeaturePipeline(cfg).build(geoparquet_points)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        assert b"geo" in meta
        geo = json.loads(meta[b"geo"])
        assert geo["columns"]["geometry"]["encoding"] == "WKB"


# ---------------------------------------------------------------------------
# 5. Streaming and in-memory WKB byte identity (the same property GeoArrow
#    already has, per test_vertex_streaming_byte_identity.py).
# ---------------------------------------------------------------------------

def _build_both_wkb(tmp_path, src):
    cfg_mem = _vcfg(tmp_path / "mem", encoding="wkb")
    (tmp_path / "mem").mkdir()
    r_mem = VertexPipeline(cfg_mem).build(str(src))
    cfg_stream = _vcfg(tmp_path / "stream", encoding="wkb", streaming=True, batch_size=5_000)
    (tmp_path / "stream").mkdir()
    r_stream = VertexPipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


class TestVertexWKBStreamingIsByteIdenticalToInMemory:
    def test_parquet_and_manifest_layers_identical(self, tmp_path, la_buildings_geoparquet):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_wkb(tmp_path, la_buildings_geoparquet)

        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream, (
            f"WKB Parquet bytes differ: in-memory {len(pb_mem)} B vs streaming "
            f"{len(pb_stream)} B")

        md_mem = pq.ParquetFile(cfg_mem.out_parquet).metadata
        md_stream = pq.ParquetFile(cfg_stream.out_parquet).metadata
        assert md_mem.num_row_groups == md_stream.num_row_groups
        assert md_mem.num_row_groups > 5, "fixture too coarse to exercise the byte cap"

        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        assert len(m_mem.layers) > 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "max_extent")
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"


# ---------------------------------------------------------------------------
# 6. GeoArrow output unchanged sanity check (belt-and-suspenders alongside the
#    full existing suite, which must still pass unmodified).
# ---------------------------------------------------------------------------

def test_vertex_geoarrow_default_still_uses_dilated_fields(tmp_path, la_buildings_geoparquet):
    cfg = _vcfg(tmp_path)
    result = VertexPipeline(cfg).build(la_buildings_geoparquet)
    m = read_manifest(str(result.manifest))
    assert m.header["fields"] == [n for n, _ in _DILATED_FIELDS_02]
    assert m.header["encoding"] == "geoarrow"


def test_point_streaming_geoarrow_default_carries_encoding_header(tmp_path, geoparquet_points):
    """streaming=True, encoding left at its "geoarrow" default: build_streaming's
    manifest header MUST carry `encoding == "geoarrow"`, matching build/feature.py's
    in-memory path (see docs/FORMAT.md's backward-compatibility rule: an absent
    `encoding` key tells a reader to decode the Parquet's coordinate columns as
    the legacy quantized `x: int32, y: int32` layout, which is not what this
    GeoArrow-native `struct<x: double, y: double>` payload is). The manifest
    field set - one `_FIELDS_02` set for both encodings since 0.2 - is
    unaffected by this."""
    cfg = _fcfg(tmp_path, streaming=True)
    result = FeaturePipeline(cfg).build(geoparquet_points)
    m = read_manifest(str(result.manifest))
    assert m.header["encoding"] == "geoarrow"
    assert m.header["fields"] == [n for n, _ in _FIELDS_02]


@pytest.mark.parametrize("grain,streaming,encoding", [
    ("feature", False, "geoarrow"),
    ("feature", True, "geoarrow"),
    ("feature", True, "wkb"),
    ("vertex", False, "geoarrow"),
    ("vertex", True, "geoarrow"),
])
def test_manifest_encoding_header_never_absent(tmp_path, geoparquet_points,
                                                la_buildings_geoparquet, grain, streaming, encoding):
    """Table-driven guard: every grain/streaming/encoding combination this
    package can build must carry a non-absent `encoding` header key, so a
    future path cannot silently omit it the way build_streaming's GeoArrow
    branch used to (see docs/FORMAT.md's backward-compatibility rule)."""
    if grain == "feature":
        cfg = _fcfg(tmp_path, streaming=streaming, encoding=encoding)
        result = FeaturePipeline(cfg).build(geoparquet_points)
    else:
        cfg = _vcfg(tmp_path, streaming=streaming, encoding=encoding)
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)
    m = read_manifest(str(result.manifest))
    assert "encoding" in m.header, f"{grain}/streaming={streaming}/{encoding}: no encoding key"
    assert m.header["encoding"] == encoding


def test_streaming_and_in_memory_point_manifests_agree_on_shared_header_keys(
        tmp_path, geoparquet_points):
    """Streaming and in-memory point builds must agree on every header key
    they both carry - in particular `encoding`, which build_streaming's
    GeoArrow branch used to omit entirely rather than disagree on."""
    cfg_mem = _fcfg(tmp_path / "mem")
    (tmp_path / "mem").mkdir()
    r_mem = FeaturePipeline(cfg_mem).build(str(geoparquet_points))
    cfg_stream = _fcfg(tmp_path / "stream", streaming=True)
    (tmp_path / "stream").mkdir()
    r_stream = FeaturePipeline(cfg_stream).build(str(geoparquet_points))

    m_mem = read_manifest(str(cfg_mem.out_manifest))
    m_stream = read_manifest(str(cfg_stream.out_manifest))
    shared = set(m_mem.header) & set(m_stream.header)
    assert "encoding" in shared
    for key in shared:
        assert m_mem.header[key] == m_stream.header[key], (
            f"header[{key!r}] differs: in-memory={m_mem.header[key]!r} "
            f"streaming={m_stream.header[key]!r}")


# ---------------------------------------------------------------------------
# 7. WKB is valid GeoParquet: DuckDB core `spatial` reads it directly.
# ---------------------------------------------------------------------------

class TestDuckDBReadsWKBOutput:
    def test_duckdb_core_spatial_reads_streaming_point_wkb(self, tmp_path, geoparquet_points):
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

    def test_duckdb_core_spatial_reads_vertex_wkb(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb")
        result = VertexPipeline(cfg).build(la_buildings_geoparquet)

        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{result.parquet}')
            GROUP BY 1 ORDER BY 1
        """).fetchall()
        print("DuckDB ST_GeometryType (vertex WKB):", rows)
        assert len(rows) > 0


# ---------------------------------------------------------------------------
# 8. Degenerate geometry excluded from manifest layers in WKB mode, exactly
#    as in GeoArrow mode.
# ---------------------------------------------------------------------------

def _degenerate_geoparquet(tmp_path):
    """A handful of real building footprints plus NaN/empty/1-vertex rows
    spliced in, mirroring test_vertex_streaming_byte_identity.py's fixture."""
    import struct

    def _polygon_wkb(rings):
        body = struct.pack("<BI", 1, 3)
        body += struct.pack("<I", len(rings))
        for ring in rings:
            body += struct.pack("<I", len(ring))
            for x, y in ring:
                body += struct.pack("<dd", x, y)
        return body

    def _square(cx, cy, s):
        return _polygon_wkb([[(cx, cy), (cx, cy + s), (cx + s, cy + s), (cx + s, cy), (cx, cy)]])

    def _nonfinite(cx, cy, s):
        return _polygon_wkb([[(cx, cy), (float("nan"), cy + s), (cx + s, cy + s),
                              (cx + s, cy), (cx, cy)]])

    wkb = [_square(-118.2 + i * 0.001, 34.0 + i * 0.001, 0.0005) for i in range(20)]
    mid = len(wkb) // 2
    wkb = (wkb[:mid] + [_polygon_wkb([[(-118.25, 34.05)]])] + [_polygon_wkb([])]
           + [_nonfinite(-118.20, 34.02, 1e-3)] + wkb[mid:])

    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    p = tmp_path / "degenerate.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p, len(wkb)


class TestDegenerateGeometryExcludedInWKBMode:
    def test_in_memory_vertex_wkb_excludes_degenerate_rows(self, tmp_path):
        src, n = _degenerate_geoparquet(tmp_path)
        cfg = _vcfg(tmp_path, encoding="wkb", row_group_size=100, target_bytes=1 << 30)
        result = VertexPipeline(cfg).build(src)
        assert result.rows == n
        m = read_manifest(str(result.manifest))
        rows_in_layers = sum(int(l.row_count.sum()) for l in m.layers)
        assert rows_in_layers == n - 3

    def test_streaming_vertex_wkb_excludes_degenerate_rows_same_as_in_memory(self, tmp_path):
        src, n = _degenerate_geoparquet(tmp_path)
        cfg_mem = _vcfg(tmp_path / "mem", encoding="wkb", row_group_size=100, target_bytes=1 << 30)
        (tmp_path / "mem").mkdir()
        r_mem = VertexPipeline(cfg_mem).build(str(src))
        cfg_stream = _vcfg(tmp_path / "stream", encoding="wkb", streaming=True,
                           row_group_size=100, target_bytes=1 << 30)
        (tmp_path / "stream").mkdir()
        r_stream = VertexPipeline(cfg_stream).build(str(src))

        assert r_mem.rows == n
        assert r_stream.rows == n
        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        rows_mem = sum(int(l.row_count.sum()) for l in m_mem.layers)
        rows_stream = sum(int(l.row_count.sum()) for l in m_stream.layers)
        assert rows_mem == n - 3
        assert rows_stream == rows_mem
