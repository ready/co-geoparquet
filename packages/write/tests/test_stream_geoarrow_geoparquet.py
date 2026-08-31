"""Task 9: `cogp.build(src, out, streaming=True)` on point input with the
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

from cogp.manifest.format import read_manifest
from cogp.pipeline import FeatureConfig, FeaturePipeline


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

def _build_both_geoarrow(tmp_path, src):
    cfg_mem = _fcfg(tmp_path / "mem")
    (tmp_path / "mem").mkdir()
    r_mem = FeaturePipeline(cfg_mem).build(str(src))
    cfg_stream = _fcfg(tmp_path / "stream", streaming=True)
    (tmp_path / "stream").mkdir()
    r_stream = FeaturePipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


class TestPointGeoArrowStreamingIsByteIdenticalToInMemory:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(tmp_path, geoparquet_points)
        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream, (
            f"GeoArrow Parquet bytes differ: in-memory {len(pb_mem)} B vs streaming "
            f"{len(pb_stream)} B")

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_geoarrow(tmp_path, geoparquet_points)
        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        assert len(m_mem.layers) >= 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_x", "byte_length_x", "byte_offset_y", "byte_length_y")
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), f"layer {i} field {field!r} differs"


# ---------------------------------------------------------------------------
# 3. Same, for WKB - a regression guard (this direction already worked).
# ---------------------------------------------------------------------------

def _build_both_wkb(tmp_path, src):
    cfg_mem = _fcfg(tmp_path / "mem", encoding="wkb")
    (tmp_path / "mem").mkdir()
    r_mem = FeaturePipeline(cfg_mem).build(str(src))
    cfg_stream = _fcfg(tmp_path / "stream", encoding="wkb", streaming=True)
    (tmp_path / "stream").mkdir()
    r_stream = FeaturePipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


class TestPointWKBStreamingIsByteIdenticalToInMemory:
    def test_parquet_bytes_are_identical(self, tmp_path, geoparquet_points):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_wkb(tmp_path, geoparquet_points)
        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream

    def test_manifest_layer_arrays_are_identical(self, tmp_path, geoparquet_points):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both_wkb(tmp_path, geoparquet_points)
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
    from cogp.build.vertex import _write_geometry_artifact

    geometry = pa.array([], type=pa.list_(pa.field(
        "vertices", pa.struct([pa.field("x", pa.float64()), pa.field("y", pa.float64())]))))
    attrs = pa.table({})
    with pytest.raises(ValueError, match="geoarrow.*wkb|wkb.*geoarrow"):
        _write_geometry_artifact(attrs, geometry, "LineString", [], 0,
                                 str(tmp_path / "z.parquet"), str(tmp_path / "z.gpqm"),
                                 10_000, 2**31 // 64, encoding="shapefile")
