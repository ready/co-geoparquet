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
from pathlib import Path
import json
import struct

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import read_manifest
from co_geoparquet.pipeline import VertexConfig, VertexPipeline

#: A committed 35,000-row slice of real building footprints (60 of them MultiPolygon, so the
#: depth-3 path is exercised). Small enough to live in the repo, which is what lets this file
#: run anywhere -- CI included -- rather than against a path on one machine.
BUILDINGS_LA = str(Path(__file__).parent / "data" / "buildings_la_sample.parquet")

#: Every field write_manifest's `_DILATED_FIELDS_02` writes for a geometry build,
#: plus `hilbert_start` (written separately, outside `fields=`) -- see
#: manifest/format.py's Layer dataclass and write_manifest().
_LAYER_FIELDS = ("hilbert_start", "row_start", "row_count", "byte_offset_geom",
                  "byte_length_geom", "num_values", "max_extent")
#: With `vertex_err=True` the manifest declares one more array, and it has to be
#: identical too: it is a compressed chunk SIZE, so it only matches if both paths
#: computed the same per-vertex bytes AND handed pyarrow the same column.
_VERR_LAYER_FIELDS = _LAYER_FIELDS + ("byte_length_verr",)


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


#: Both `lod_column` modes. The streaming path carries the level through its sort
#: as a hidden `_lv` column and projects it into the output only when asked
#: (build/vertex_stream.py), while the in-memory path appends it from a numpy
#: array -- two different routes to the same column, so byte-identity has to hold
#: with it and without it. Off is the default and the shipped shape.
#:
#: Crossed with both `vertex_err` modes, for a sharper version of the same
#: argument: the in-memory path computes the per-vertex errors ONCE over the whole
#: sorted file, the streaming path computes them per flushed batch from that
#: batch's own decoded geometry. Those are genuinely different traversals of
#: different arrays, and the column they produce is compared here by the only
#: measure that cannot be fudged -- the compressed bytes of the file.
_BOTH_MODES = pytest.mark.parametrize("lod_column", [False, True])
_VERR_MODES = pytest.mark.parametrize("vertex_err", [False, True])


def _fields_for(vertex_err):
    return _VERR_LAYER_FIELDS if vertex_err else _LAYER_FIELDS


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


@_VERR_MODES
@_BOTH_MODES
class TestStreamingIsByteIdenticalToInMemory:
    """streaming=False and streaming=True over the same real input must
    produce byte-identical Parquet and value-identical manifest layers."""

    def test_parquet_bytes_and_manifest_layers_are_identical(self, tmp_path,
                                                             la_slice_geoparquet,
                                                             lod_column, vertex_err):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both(tmp_path, la_slice_geoparquet,
                                                           lod_column=lod_column,
                                                           vertex_err=vertex_err)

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
            for field in _fields_for(vertex_err):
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


@_VERR_MODES
@_BOTH_MODES
class TestStreamingIsByteIdenticalWithDegenerateGeometry:
    """The same byte-identity contract, but on a file containing degenerate
    geometry -- the case clean-data byte-identity alone cannot catch. With
    `vertex_err=True` it also pins the per-vertex column's own degenerate rules:
    a 1-vertex ring, an empty polygon, and a ring carrying a NaN coordinate."""

    def test_parquet_bytes_and_manifest_layers_are_identical(
            self, tmp_path, real_geometry_with_degenerate_rows, lod_column,
            vertex_err):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both(
            tmp_path, real_geometry_with_degenerate_rows,
            row_group_size=100, target_bytes=1 << 30, lod_column=lod_column,
            vertex_err=vertex_err)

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
            for field in _fields_for(vertex_err):
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), (
                    f"layer {i} field {field!r} differs between in-memory and "
                    f"streaming builds with degenerate geometry present:\n"
                    f"  in-memory: {va}\n  streaming:  {vb}")


# ---------------------------------------------------------------------------
# Task 18: Hilbert-tie sort stability, vertex path. `build/vertex.py`'s
# in-memory path sorts via `np.lexsort((h, level))`, stable; the streaming
# path's `stream_sorted` (build/vertex_stream.py) already carries an explicit
# `s.feature_index` tie-break in its `ORDER BY` (see that function's
# docstring) precisely to match that stability - this fixture is a direct
# test of that claim, not a fix. Two features here get the exact same
# quantized bbox center (hence the same Hilbert index, via `cx`/`cy` in
# `assign_levels`) by being exact WKB duplicates of one another, and the
# smallest-area buildings in the dataset are picked as duplication sources so
# both twins fall to the same LOD level (the "no explicit level, in the
# oversize_span- and target-based ranking" fallback bucket) regardless of how
# `levels_by_area`'s stable-argsort tie-break lands - see that function's
# `np.argsort(-areas, kind="stable")` call, which would otherwise risk
# splitting a duplicate pair across two DIFFERENT levels if their area
# happened to straddle a target-count cutoff, which would make this fixture
# prove nothing about the (lod_level, hilbert) tie-break at all.
# ---------------------------------------------------------------------------

#: (source_index, target_index) pairs into a 300-row, smallest-area-first
#: slice of BUILDINGS_LA: the feature at source_index is duplicated onto
#: target_index, scattered far from it, so nothing about array adjacency
#: does the tie-break's job by accident.
_VERTEX_HILBERT_TIE_PAIRS = [(0, 210), (1, 260), (2, 5), (3, 240), (4, 20), (5, 290)]


def _make_la_wkb_with_ties(n=300, pairs=_VERTEX_HILBERT_TIE_PAIRS):
    """`n` real LA building footprints, smallest-area-first (so duplicated
    features are guaranteed to rank outside any `levels_by_area` target
    bucket -- see the module comment above), with `pairs` duplicated at
    scattered positions. Returns the WKB list AND a parallel `fid` list (a
    distinguishing attribute -- geometry alone can't reveal a tie-break
    disagreement between two rows that are otherwise byte-identical twins).
    """
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; SET enable_geoparquet_conversion=false;")
    wkb = con.execute(f"""
        SELECT wkb FROM read_parquet('{BUILDINGS_LA}')
        ORDER BY ST_Area(ST_GeomFromWKB(wkb)) ASC LIMIT {n}
    """).fetchnumpy()["wkb"].tolist()

    fid = list(range(len(wkb)))
    # Insert duplicates from highest target index to lowest so earlier
    # insertions don't shift the positions later ones are meant to land at.
    for src_i, tgt_i in sorted(pairs, key=lambda p: -p[1]):
        wkb.insert(tgt_i, wkb[src_i])
        fid.insert(tgt_i, fid[src_i])
    return wkb, fid


@pytest.fixture(scope="module")
def la_slice_with_hilbert_ties(tmp_path_factory):
    """300 of the smallest-area real LA building footprints, with 6 exact
    duplicate features spliced in at scattered positions (see
    `_VERTEX_HILBERT_TIE_PAIRS`) plus a per-row `fid` attribute column."""
    p = tmp_path_factory.mktemp("vertex_hilbert_ties") / "la_ties.parquet"
    wkb, fid = _make_la_wkb_with_ties()
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary()),
                  "fid": pa.array(fid, type=pa.int64())})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


def test_vertex_fixture_actually_creates_hilbert_ties():
    """Prove the fixture's collisions are real -- and land in the same LOD
    level -- before trusting it as a test, exactly as
    test_fixture_actually_creates_hilbert_ties does for the point path."""
    from co_geoparquet.build.vertex_stream import assign_levels

    wkb, fid = _make_la_wkb_with_ties()
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        p = f"{d}/la_ties.parquet"
        pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
        lut = assign_levels(p, selector="area")

    level = np.asarray(lut.column("lod_level").to_pylist())
    hilbert = np.asarray(lut.column("hilbert").to_pylist())
    fid_arr = np.asarray(fid)

    # Locate each duplicated pair by matching fid values (fid is duplicated
    # in lockstep with the geometry it was spliced next to).
    surplus = 0
    for value, count in zip(*np.unique(fid_arr, return_counts=True)):
        if count > 1:
            idxs = np.flatnonzero(fid_arr == value)
            assert len(set(hilbert[idxs].tolist())) == 1, (
                f"fid {value}'s duplicated rows do not share a Hilbert index")
            assert len(set(level[idxs].tolist())) == 1, (
                f"fid {value}'s duplicated rows do not share an LOD level -- "
                "the fixture's duplicated features must be small enough to "
                "all land in the same fallback level, see module comment"
            )
            surplus += count - 1
    print(f"vertex hilbert ties: surplus rows = {surplus}")
    assert surplus == len(_VERTEX_HILBERT_TIE_PAIRS), (
        f"expected exactly {len(_VERTEX_HILBERT_TIE_PAIRS)} surplus rows, got {surplus}")


@_VERR_MODES
@_BOTH_MODES
class TestVertexStreamingIsByteIdenticalWithHilbertTies:
    """The same byte-identity contract as
    TestStreamingIsByteIdenticalToInMemory, but on a fixture with genuine
    (lod_level, hilbert) ties -- confirms `stream_sorted`'s existing
    `s.feature_index` tie-break (build/vertex_stream.py) actually holds,
    rather than merely being asserted in a docstring."""

    def test_parquet_bytes_and_manifest_layers_are_identical(
            self, tmp_path, la_slice_with_hilbert_ties, lod_column, vertex_err):
        cfg_mem, r_mem, cfg_stream, r_stream = _build_both(
            tmp_path, la_slice_with_hilbert_ties,
            row_group_size=50, target_bytes=1 << 30, lod_column=lod_column,
            vertex_err=vertex_err)

        pb_mem = cfg_mem.out_parquet.read_bytes()
        pb_stream = cfg_stream.out_parquet.read_bytes()
        first_diff = next((i for i, (a, b) in enumerate(zip(pb_mem, pb_stream)) if a != b), None)
        assert pb_mem == pb_stream, (
            f"Parquet bytes differ with Hilbert ties present: in-memory "
            f"{len(pb_mem)} B vs streaming {len(pb_stream)} B, first differing "
            f"byte {first_diff}")

        m_mem = read_manifest(str(cfg_mem.out_manifest))
        m_stream = read_manifest(str(cfg_stream.out_manifest))
        assert len(m_mem.layers) == len(m_stream.layers)
        for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
            for field in _fields_for(vertex_err):
                va, vb = getattr(la, field), getattr(lb, field)
                assert np.array_equal(va, vb), (
                    f"layer {i} field {field!r} differs between in-memory and "
                    f"streaming builds with Hilbert ties present")
