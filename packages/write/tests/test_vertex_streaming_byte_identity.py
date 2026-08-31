"""Task 5 acceptance test: streaming is an implementation strategy, not a
different artifact.

`build/vertex.py` (in-memory) and `build/vertex_stream.py` (streaming) must
produce the exact same cloud-optimized artifact for the same input -- same
Parquet bytes, same manifest layer arrays -- not merely a similar-looking one.
This is the test the whole streaming-vertex plan (sidecar, level assignment,
spilling sort, byte-bounded streaming write) exists to satisfy.

`TestStreamingIsByteIdenticalWithDegenerateGeometry` (fix round 1) extends
this to a file that also contains degenerate geometry (a 1-vertex ring, an
empty polygon, a non-finite coordinate) -- the case that originally exposed a
real divergence (task-5-report.md, "Fix round 1"): the streaming path did not
exclude unrenderable features from manifest layers the way the in-memory path
does, which byte-identity on clean data alone could never have caught.
"""
import json
import struct

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from cogp.manifest.format import read_manifest
from cogp.pipeline import VertexConfig, VertexPipeline

#: Real LA building footprints (READ-ONLY -- never written to).
BUILDINGS_LA = "/Users/majid/src/geoparquet-tiling/data/buildings_la.parquet"

#: Every field write_manifest's `_DILATED_FIELDS` writes for a geometry build,
#: plus `hilbert_start` (written separately, outside `fields=`) -- see
#: manifest/format.py's Layer dataclass and write_manifest().
_LAYER_FIELDS = ("hilbert_start", "row_start", "row_count", "byte_offset_x",
                  "byte_length_x", "byte_offset_y", "byte_length_y", "max_extent")


@pytest.fixture(scope="module")
def la_slice_geoparquet(tmp_path_factory):
    """30,000 real LA building footprints, written out as real GeoParquet (a
    `geometry` column + `geo` metadata) so both the in-memory path (which
    reads via `read_geoparquet`, requiring that shape) and the streaming path
    can build from the same file.

    30,000 rows is the smallest scale confirmed (by hand, before this test
    existed) to bind the byte-based row-group cap for this dataset -- most
    row groups close on `target_bytes`, not row count or level alone -- which
    is exactly the case this test needs to exercise: if row-group boundaries
    were decided by row count only, two independently-implemented planners
    could agree by accident.
    """
    p = tmp_path_factory.mktemp("byte_identity") / "la30k.parquet"
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; SET enable_geoparquet_conversion=false;")
    con.execute(f"""
        COPY (SELECT wkb AS geometry FROM read_parquet('{BUILDINGS_LA}') LIMIT 30000)
        TO '{p}' (FORMAT PARQUET)
    """)
    t = pq.read_table(p)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


def _build_both(tmp_path, src, **overrides):
    common = dict(row_group_size=10_000, target_bytes=262_144, oversize_span=2**31 // 64,
                  n_feature_levels=4, selector="area")
    common.update(overrides)
    cfg_mem = VertexConfig(out_parquet=tmp_path / "mem.parquet", out_manifest=tmp_path / "mem.gpqm",
                           streaming=False, **common)
    r_mem = VertexPipeline(cfg_mem).build(str(src))
    cfg_stream = VertexConfig(out_parquet=tmp_path / "stream.parquet",
                              out_manifest=tmp_path / "stream.gpqm",
                              streaming=True, batch_size=100_000, **common)
    r_stream = VertexPipeline(cfg_stream).build(str(src))
    return cfg_mem, r_mem, cfg_stream, r_stream


class TestStreamingIsByteIdenticalToInMemory:
    """streaming=False and streaming=True over the same real input must
    produce byte-identical Parquet and value-identical manifest layers."""

    def test_parquet_bytes_and_manifest_layers_are_identical(self, tmp_path, la_slice_geoparquet):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both(tmp_path, la_slice_geoparquet)

        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream, (
            f"Parquet bytes differ: in-memory {len(pb_mem)} B vs streaming "
            f"{len(pb_stream)} B -- streaming must produce the SAME artifact, "
            "not merely a similar one.")

        md_mem = pq.ParquetFile(cfg_mem.out_parquet).metadata
        md_stream = pq.ParquetFile(cfg_stream.out_parquet).metadata
        assert md_mem.num_row_groups == md_stream.num_row_groups
        # Sanity: the fixture must actually exercise multiple row groups, or
        # this test proves nothing about row-group boundary agreement.
        assert md_mem.num_row_groups > 5, "fixture too coarse to exercise the byte cap"

        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        assert len(m_mem.layers) > 1, "fixture too coarse to exercise multiple LOD layers"

        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in _LAYER_FIELDS:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), (
                    f"layer {i} field {field!r} differs between in-memory and "
                    f"streaming builds:\n  in-memory: {va}\n  streaming:  {vb}")


def _polygon_wkb(rings):
    """Hand-built little-endian WKB Polygon, bypassing shapely's geometry
    validation so genuinely degenerate/invalid shapes can be constructed."""
    body = struct.pack("<BI", 1, 3)  # byteOrder=little-endian, wkbType=3 Polygon
    body += struct.pack("<I", len(rings))
    for ring in rings:
        body += struct.pack("<I", len(ring))
        for x, y in ring:
            body += struct.pack("<dd", x, y)
    return body


def _square(cx, cy, s):
    return _polygon_wkb([[(cx, cy), (cx, cy + s), (cx + s, cy + s), (cx + s, cy), (cx, cy)]])


def _nonfinite_polygon(cx, cy, s):
    return _polygon_wkb([[(cx, cy), (float("nan"), cy + s), (cx + s, cy + s),
                          (cx + s, cy), (cx, cy)]])


@pytest.fixture(scope="module")
def real_geometry_with_degenerate_rows(tmp_path_factory):
    """60 real LA building footprints (READ-ONLY source) plus three hand-built
    degenerate rows spliced in among them -- a 1-vertex ring, an empty
    polygon, and a polygon with one non-finite coordinate. This is the
    fixture shape that originally caught the divergence: clean real data
    alone never exercises the NULL_LEVEL path at all.
    """
    p = tmp_path_factory.mktemp("byte_identity_degenerate") / "la_degenerate.parquet"
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; SET enable_geoparquet_conversion=false;")
    real = con.execute(
        f"SELECT wkb FROM read_parquet('{BUILDINGS_LA}') LIMIT 60"
    ).fetchnumpy()["wkb"].tolist()

    wkb = list(real)
    # Spliced into the middle, not just appended, so the sort/join machinery
    # can't rely on degenerate rows already being at the tail of the SOURCE
    # file -- only the fix's sort order should put them there.
    mid = len(wkb) // 2
    wkb = (wkb[:mid]
           + [_polygon_wkb([[(-118.25, 34.05)]])]         # 1-vertex ring
           + [_polygon_wkb([])]                            # empty polygon
           + [_nonfinite_polygon(-118.20, 34.02, 1e-3)]    # NaN coordinate
           + wkb[mid:])

    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


class TestStreamingIsByteIdenticalWithDegenerateGeometry:
    """The same byte-identity contract, but on a file containing degenerate
    geometry -- the case clean-data byte-identity alone cannot catch."""

    def test_parquet_bytes_and_manifest_layers_are_identical(
            self, tmp_path, real_geometry_with_degenerate_rows):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both(
            tmp_path, real_geometry_with_degenerate_rows,
            row_group_size=100, target_bytes=1 << 30)

        assert r_mem.rows == 63
        assert r_stream.rows == 63

        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        assert pb_mem == pb_stream, (
            f"Parquet bytes differ with degenerate geometry present: "
            f"in-memory {len(pb_mem)} B vs streaming {len(pb_stream)} B")

        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        rows_in_layers_mem = sum(int(l.row_count.sum()) for l in m_mem.layers)
        rows_in_layers_stream = sum(int(l.row_count.sum()) for l in m_stream.layers)
        assert rows_in_layers_mem == 60, (
            "sanity: in-memory path should exclude exactly the 3 degenerate rows")
        assert rows_in_layers_stream == rows_in_layers_mem, (
            f"streaming manifest layers cover {rows_in_layers_stream} rows, "
            f"in-memory covers {rows_in_layers_mem}")

        assert len(m_mem.layers) == len(m_stream.layers)
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in _LAYER_FIELDS:
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), (
                    f"layer {i} field {field!r} differs between in-memory and "
                    f"streaming builds with degenerate geometry present:\n"
                    f"  in-memory: {va}\n  streaming:  {vb}")
