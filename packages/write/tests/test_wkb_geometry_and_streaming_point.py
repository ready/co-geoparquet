"""Task 7: extend WKB output to the build paths that previously raised
NotImplementedError - GeometryPipeline (lines/polygons) and PointPipeline
(points). GeometryPipeline had an in-memory variant at the time; it no longer
exists, so this file now covers the one streaming path each pipeline has.

Mirrors `tests/test_encodings.py` (the point path's WKB tests) and
`tests/test_pinned_output.py` (the pinned-digest reproducibility contract)
rather than inventing a new test style.
"""
from pathlib import Path
import json

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import FieldSet, Manifest
from co_geoparquet.pipeline import PointConfig, PointPipeline, GeometryConfig, GeometryPipeline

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
    as GeoParquet (`geometry` column + `geo` metadata) - the shape
    `GeometryPipeline` needs."""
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
    return GeometryConfig(out_parquet=tmp_path / "g.parquet", out_manifest=tmp_path / "g.gpqm",
                        **defaults)


def _fcfg(tmp_path, **kw):
    return PointConfig(out_parquet=tmp_path / "p.parquet", out_manifest=tmp_path / "p.gpqm",
                         row_group_size=2_000, **kw)


# ---------------------------------------------------------------------------
# 2. Streaming vertex path
# ---------------------------------------------------------------------------

class TestVertexStreamingWKB:
    def test_wkb_works_streaming(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb", batch_size=5_000)
        result = GeometryPipeline(cfg).build(la_buildings_geoparquet)
        assert result.parquet.exists()
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        assert str(s.field("geometry").type) in ("binary", "large_binary")
        assert "x" not in s.names and "y" not in s.names

    def test_manifest_has_the_dilated_02_fields(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb", batch_size=5_000)
        result = GeometryPipeline(cfg).build(la_buildings_geoparquet)
        m = Manifest.read(str(result.manifest))
        assert m.header["fields"] == FieldSet.for_artifact(extent=True).names
        assert "byte_offset_x" not in m.header["fields"]
        assert "byte_offset_y" not in m.header["fields"]
        assert m.header["encoding"] == "wkb"
        for layer in m.layers:
            assert layer.has_geom_field()
            assert len(layer.hilbert_start) == len(layer.row_count) + 1

    def test_geo_metadata_says_wkb(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb", batch_size=5_000)
        result = GeometryPipeline(cfg).build(la_buildings_geoparquet)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        geo = json.loads(meta[b"geo"])
        assert geo["columns"]["geometry"]["encoding"] == "WKB"


# ---------------------------------------------------------------------------
# 3. Streaming point path
# ---------------------------------------------------------------------------

class TestPointStreamingWKB:
    def test_wkb_works_streaming(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb")
        result = PointPipeline(cfg).build(geoparquet_points)
        assert result.parquet.exists()
        s = pq.ParquetFile(result.parquet).schema_arrow
        assert "geometry" in s.names
        assert str(s.field("geometry").type) in ("binary", "large_binary")
        assert "x" not in s.names and "y" not in s.names

    def test_manifest_has_the_base_02_fields(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb")
        result = PointPipeline(cfg).build(geoparquet_points)
        m = Manifest.read(str(result.manifest))
        assert m.header["fields"] == FieldSet.base().names
        assert "byte_offset_x" not in m.header["fields"]
        assert "byte_offset_y" not in m.header["fields"]
        for layer in m.layers:
            assert layer.has_geom_field()
            assert len(layer.hilbert_start) == len(layer.row_count) + 1

    def test_geo_metadata_says_wkb(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb")
        result = PointPipeline(cfg).build(geoparquet_points)
        meta = pq.ParquetFile(result.parquet).metadata.metadata
        assert b"geo" in meta
        geo = json.loads(meta[b"geo"])
        assert geo["columns"]["geometry"]["encoding"] == "WKB"


# ---------------------------------------------------------------------------
# 5. The streaming WKB build is deterministic: the same input, built twice,
#    produces byte-identical Parquet and manifest layers. (There is only one
#    build path now - `GeometryPipeline.build` is an unconditional
#    `GeometryBuilder` build - so this is no longer a streaming-vs-in-memory
#    comparison; it is a reproducibility check on that one path.)
# ---------------------------------------------------------------------------

def _build_twice(tmp_path, src):
    """Build the same input twice, to two different output paths, with an
    otherwise identical config."""
    cfg_a = _vcfg(tmp_path / "a", encoding="wkb", batch_size=5_000)
    (tmp_path / "a").mkdir()
    r_a = GeometryPipeline(cfg_a).build(str(src))
    cfg_b = _vcfg(tmp_path / "b", encoding="wkb", batch_size=5_000)
    (tmp_path / "b").mkdir()
    r_b = GeometryPipeline(cfg_b).build(str(src))
    return cfg_a, r_a, cfg_b, r_b


class TestVertexStreamingWKBBuildIsDeterministic:
    def test_parquet_and_manifest_layers_identical_across_two_builds(
            self, tmp_path, la_buildings_geoparquet):
        cfg_a, r_a, cfg_b, r_b = _build_twice(tmp_path, la_buildings_geoparquet)

        pb_a = cfg_a.out_parquet.read_bytes()
        pb_b = cfg_b.out_parquet.read_bytes()
        assert pb_a == pb_b, (
            f"two builds of the same input produced different WKB Parquet bytes: "
            f"{len(pb_a)} B vs {len(pb_b)} B")

        md_a = pq.ParquetFile(cfg_a.out_parquet).metadata
        md_b = pq.ParquetFile(cfg_b.out_parquet).metadata
        assert md_a.num_row_groups == md_b.num_row_groups
        assert md_a.num_row_groups > 5, "fixture too coarse to exercise the byte cap"

        m_a = Manifest.read(str(cfg_a.out_manifest))
        m_b = Manifest.read(str(cfg_b.out_manifest))
        assert len(m_a.layers) == len(m_b.layers)
        assert len(m_a.layers) > 1

        fields = ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "max_extent")
        for i, (la, lb) in enumerate(zip(m_a.layers, m_b.layers)):
            for field in fields:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), (
                    f"layer {i} field {field!r} differs between two builds of "
                    "the same input")


# ---------------------------------------------------------------------------
# 6. GeoArrow output unchanged sanity check (belt-and-suspenders alongside the
#    full existing suite, which must still pass unmodified).
# ---------------------------------------------------------------------------

def test_vertex_geoarrow_default_still_uses_dilated_fields(tmp_path, la_buildings_geoparquet):
    cfg = _vcfg(tmp_path)
    result = GeometryPipeline(cfg).build(la_buildings_geoparquet)
    m = Manifest.read(str(result.manifest))
    assert m.header["fields"] == FieldSet.for_artifact(extent=True).names
    assert m.header["encoding"] == "geoarrow"


def test_point_streaming_geoarrow_default_carries_encoding_header(tmp_path, geoparquet_points):
    """Encoding left at its "geoarrow" default: the manifest header MUST carry
    `encoding == "geoarrow"` (see docs/FORMAT.md's backward-compatibility rule:
    an absent `encoding` key tells a reader to decode the Parquet's coordinate
    columns as the legacy quantized `x: int32, y: int32` layout, which is not
    what this GeoArrow-native `struct<x: double, y: double>` payload is)."""
    cfg = _fcfg(tmp_path)
    result = PointPipeline(cfg).build(geoparquet_points)
    m = Manifest.read(str(result.manifest))
    assert m.header["encoding"] == "geoarrow"
    assert m.header["fields"] == FieldSet.base().names


@pytest.mark.parametrize("grain,encoding", [
    ("feature", "geoarrow"),
    ("feature", "wkb"),
    ("vertex", "geoarrow"),
])
def test_manifest_encoding_header_never_absent(tmp_path, geoparquet_points,
                                                la_buildings_geoparquet, grain, encoding):
    """Table-driven guard: every grain/encoding combination this package can
    build must carry a non-absent `encoding` header key, so a future path
    cannot silently omit it the way PointBuilder's GeoArrow branch used to
    (see docs/FORMAT.md's backward-compatibility rule)."""
    if grain == "feature":
        cfg = _fcfg(tmp_path, encoding=encoding)
        result = PointPipeline(cfg).build(geoparquet_points)
    else:
        cfg = _vcfg(tmp_path, encoding=encoding)
        result = GeometryPipeline(cfg).build(la_buildings_geoparquet)
    m = Manifest.read(str(result.manifest))
    assert "encoding" in m.header, f"{grain}/{encoding}: no encoding key"
    assert m.header["encoding"] == encoding


# ---------------------------------------------------------------------------
# 7. WKB is valid GeoParquet: DuckDB core `spatial` reads it directly.
# ---------------------------------------------------------------------------

class TestDuckDBReadsWKBOutput:
    def test_duckdb_core_spatial_reads_streaming_point_wkb(self, tmp_path, geoparquet_points):
        cfg = _fcfg(tmp_path, encoding="wkb")
        result = PointPipeline(cfg).build(geoparquet_points)

        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{result.parquet}')
            GROUP BY 1 ORDER BY 1
        """).fetchall()
        assert any(t == "POINT" for t, _n in rows)

    def test_duckdb_core_spatial_reads_vertex_wkb(self, tmp_path, la_buildings_geoparquet):
        cfg = _vcfg(tmp_path, encoding="wkb")
        result = GeometryPipeline(cfg).build(la_buildings_geoparquet)

        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial;")
        rows = con.execute(f"""
            SELECT DISTINCT ST_GeometryType(geometry)::VARCHAR AS t, count(*) AS n
            FROM read_parquet('{result.parquet}')
            GROUP BY 1 ORDER BY 1
        """).fetchall()
        assert len(rows) > 0


# ---------------------------------------------------------------------------
# 8. Degenerate geometry excluded from manifest layers in WKB mode, exactly
#    as in GeoArrow mode.
# ---------------------------------------------------------------------------

def _degenerate_geoparquet(tmp_path):
    """A handful of real building footprints plus NaN/empty/1-vertex rows
    spliced in, mirroring test_vertex_streaming_degenerate.py's fixture."""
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
    def test_degenerate_rows_excluded_from_layers(self, tmp_path):
        src, n = _degenerate_geoparquet(tmp_path)
        cfg = _vcfg(tmp_path, encoding="wkb", row_group_size=100, target_bytes=1 << 30)
        result = GeometryPipeline(cfg).build(src)
        assert result.rows == n
        m = Manifest.read(str(result.manifest))
        rows_in_layers = sum(int(l.row_count.sum()) for l in m.layers)
        assert rows_in_layers == n - 3
