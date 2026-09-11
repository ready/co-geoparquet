"""The line/polygon LOD ladder is cut by cumulative geometry BYTES, not by
feature counts (docs/superpowers/specs/2026-09-03-byte-capped-lod-ladder-design.md).

The reader always fetches all of level 0 for whatever is on screen, so L0's byte
size IS the first paint. The count ladder chose L0 as a fraction of the feature
count (n/256 for the area count ladder) or as whole road classes, which measured
20.2 MB for California buildings and 31.5 MB for California road segments
against the point pipeline's 1.3 MB - 15-25x, entirely because a building
averages 25 vertices and a segment 8 while the count ladder cannot see vertices
at all.

`tests/test_flod.py` covers the cut itself over arrays. This module covers the
two things only a real build can show: that the manifest's L0 really does stay
inside the budget end to end, and that the streaming and in-memory paths cut the
ladder at exactly the same feature - which requires DuckDB's `ST_NPoints` to
count the same vertices `build/vertex.py`'s `_flatten_with_counts` walks.
"""
import json
import struct

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.io.prepare import flatten_with_counts
from co_geoparquet.build.vertex import _geoarrow_geometry
from co_geoparquet.build.vertex_stream import assign_levels
from co_geoparquet.io.sidecar import feature_metadata
from co_geoparquet.lod import AreaSelector, FeatureStats, Ladder
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import VertexConfig, VertexPipeline

_GEO_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _write_geoparquet(path, wkb, extra=None):
    columns = {"geometry": pa.array(wkb, type=pa.binary())}
    columns.update(extra or {})
    t = pa.table(columns).replace_schema_metadata({"geo": json.dumps(_GEO_META)})
    pq.write_table(t, path)
    return path


def _ring(cx, cy, s, n):
    """A closed ring of `n` distinct vertices (n + 1 stored, last == first) on a
    circle of radius `s` - the vertex count per feature is the whole point of
    these fixtures, so it is stated, not left to shapely."""
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    pts = [(cx + s * float(np.cos(a)), cy + s * float(np.sin(a))) for a in t]
    return pts + [pts[0]]


@pytest.fixture
def polygons_with_known_vertex_counts(tmp_path):
    """300 polygons whose vertex counts are KNOWN and whose areas are strictly
    decreasing, so the ladder's cut can be predicted from the fixture alone:
    feature i has `4 + i % 21` distinct vertices and the i-th largest area.

    Returns (path, npoints) where `npoints` is the stored vertex count per
    feature, in file order - what `ST_NPoints` must return and what the ladder
    charges 16 B against.
    """
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(20260903)
    wkb, npoints = [], []
    for i in range(300):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        n = 4 + i % 21
        ring = _ring(cx, cy, 0.01 * (1.0 - i / 400.0), n)
        wkb.append(to_wkb(Polygon(ring)))
        npoints.append(len(ring))
    return _write_geoparquet(tmp_path / "polys.parquet", wkb), np.asarray(npoints)


def _multipolygon_with_holes_wkb(cx, cy):
    """Hand-built MultiPolygon: two parts, each an exterior ring plus one hole.
    Written by hand rather than via shapely so the exact ring structure - and
    therefore the exact stored vertex count - is visible here: 4 rings of 5
    stored vertices each = 20.
    """
    def ring(x, y, s):
        pts = [(x, y), (x, y + s), (x + s, y + s), (x + s, y), (x, y)]
        return struct.pack("<I", len(pts)) + b"".join(
            struct.pack("<dd", px, py) for px, py in pts)

    parts = b""
    for dx in (0.0, 0.01):
        body = struct.pack("<BI", 1, 3) + struct.pack("<I", 2)   # Polygon, 2 rings
        body += ring(cx + dx, cy, 0.004)                          # exterior
        body += ring(cx + dx + 0.001, cy + 0.001, 0.001)          # hole
        parts += body
    return struct.pack("<BI", 1, 6) + struct.pack("<I", 2) + parts  # MultiPolygon


@pytest.fixture
def multipolygons_with_holes(tmp_path):
    """60 MultiPolygons, each 2 parts x (exterior + hole) x 5 stored vertices."""
    wkb = [_multipolygon_with_holes_wkb(-118.4 + 0.02 * (i % 10),
                                        33.9 + 0.02 * (i // 10)) for i in range(60)]
    return _write_geoparquet(tmp_path / "mp.parquet", wkb)


def _cfg(tmp_path, name="g", **kw):
    return VertexConfig(out_parquet=tmp_path / f"{name}.parquet",
                        out_manifest=tmp_path / f"{name}.gpqm", **kw)


# ---------------------------------------------------------------------------
# 1. ST_NPoints is the same count the GeoArrow storage carries
# ---------------------------------------------------------------------------

def test_st_npoints_equals_the_geoarrow_vertex_count(multipolygons_with_holes):
    """The two paths charge the ladder from two different vertex counts - the
    sidecar's `ST_NPoints` (streaming) and `_flatten_with_counts` over the
    nested GeoArrow storage (in-memory). A mismatch would cut the ladder at
    different features and break byte identity, so this is asserted rather than
    assumed: ring-closing vertices and hole rings are counted by both.
    """
    sidecar = feature_metadata(multipolygons_with_holes, selector="area")
    got = np.asarray(sidecar.column("npoints").to_pylist(), dtype=np.int64)

    wkb = np.asarray(pq.read_table(multipolygons_with_holes)
                     .column("geometry").to_pylist(), dtype=object)
    geometry, _ = _geoarrow_geometry(wkb)
    _, want = flatten_with_counts(geometry)

    assert np.array_equal(got, want)
    assert got[0] == 20, "fixture: 4 rings x 5 stored vertices"


def test_sidecar_npoints_matches_st_npoints_on_simple_polygons(
        polygons_with_known_vertex_counts):
    src, npoints = polygons_with_known_vertex_counts
    sidecar = feature_metadata(src, selector="area")
    assert np.array_equal(
        np.asarray(sidecar.column("npoints").to_pylist(), dtype=np.int64), npoints)


# ---------------------------------------------------------------------------
# 2. The manifest's L0 really does stay inside the budget
# ---------------------------------------------------------------------------

def test_level_zero_geometry_bytes_stay_within_level_bytes(
        tmp_path, polygons_with_known_vertex_counts):
    """End to end: the budget is in RAW bytes (16 B/vertex) and the manifest
    records COMPRESSED byte ranges, which measured 0.76-0.79x raw on both real
    CA artifacts - so the on-disk L0 must come in under the budget, and the
    layer's row count must be exactly the ladder's own cut."""
    src, npoints = polygons_with_known_vertex_counts
    level_bytes = 4_096
    cfg = _cfg(tmp_path, level_bytes=level_bytes, row_group_size=16)
    pipeline = VertexPipeline(cfg)

    lv = pipeline.levels(src)
    result = pipeline.build(src)
    m = Manifest.read(str(result.manifest))
    assert len(m.layers) > 1, "fixture too coarse to exercise more than one layer"

    l0 = m.layers[0]
    on_disk = int(l0.byte_length_geom.sum())
    assert on_disk <= level_bytes, (
        f"level 0 fetches {on_disk} B against a {level_bytes} B budget")
    assert int(l0.row_count.sum()) == int((lv == 0).sum())

    raw = int(npoints[lv == 0].sum()) * Ladder.BYTES_PER_VERTEX
    assert raw <= level_bytes + int(npoints.max()) * Ladder.BYTES_PER_VERTEX


def test_the_default_budget_puts_a_small_file_entirely_in_level_zero(
        tmp_path, polygons_with_known_vertex_counts):
    """A 2 MiB L0 is bigger than most test fixtures, so the default ladder is
    one layer here - stated as a test because it is exactly why several existing
    tests now pass an explicit small `level_bytes`."""
    src, npoints = polygons_with_known_vertex_counts
    assert int(npoints.sum()) * Ladder.BYTES_PER_VERTEX < Ladder.DEFAULT_LEVEL_BYTES
    result = VertexPipeline(_cfg(tmp_path)).build(src)
    assert len(Manifest.read(str(result.manifest)).layers) == 1


# ---------------------------------------------------------------------------
# 3. Both paths cut the ladder at the same feature
# ---------------------------------------------------------------------------

def test_streaming_and_in_memory_cut_the_byte_ladder_identically(
        tmp_path, multipolygons_with_holes):
    """A direct equality test on MultiPolygons with holes - the geometry family
    where the streaming path's `ST_NPoints` and the in-memory path's nested-list
    walk are most likely to disagree (ring closings, hole rings, parts)."""
    cfg = _cfg(tmp_path, level_bytes=1_024)
    in_memory = VertexPipeline(cfg).levels(multipolygons_with_holes)
    streaming = assign_levels(multipolygons_with_holes, selector="area",
                              level_bytes=1_024)
    assert np.array_equal(
        in_memory, np.asarray(streaming.column("lod_level").to_pylist(), dtype=np.uint8))
    assert len(np.unique(in_memory)) > 1, "fixture too coarse to split any level"


@pytest.mark.parametrize("lod_column", [False, True])
def test_streaming_and_in_memory_parquet_bytes_agree_under_the_byte_ladder(
        tmp_path, polygons_with_known_vertex_counts, lod_column):
    """Run in both `lod_column` modes: the column is opt-in, and the two paths
    reach it differently (a numpy append vs a projected sort column), so the
    byte-identity guarantee has to hold either way."""
    src, _npoints = polygons_with_known_vertex_counts
    common = dict(level_bytes=4_096, row_group_size=16, lod_column=lod_column)
    cfg_mem = _cfg(tmp_path, "mem", streaming=False, **common)
    cfg_stream = _cfg(tmp_path, "stream", streaming=True, **common)
    VertexPipeline(cfg_mem).build(src)
    VertexPipeline(cfg_stream).build(src)

    assert cfg_mem.out_parquet.read_bytes() == cfg_stream.out_parquet.read_bytes()
    m_mem = Manifest.read(str(cfg_mem.out_manifest))
    m_stream = Manifest.read(str(cfg_stream.out_manifest))
    assert len(m_mem.layers) == len(m_stream.layers) > 1
    for i, (la, lb) in enumerate(zip(m_mem.layers, m_stream.layers)):
        assert np.array_equal(la.row_count, lb.row_count), f"layer {i}"
        assert np.array_equal(la.byte_length_geom, lb.byte_length_geom), f"layer {i}"
        assert np.array_equal(la.num_values, lb.num_values), f"layer {i}"


# ---------------------------------------------------------------------------
# 4. Configuration surface
# ---------------------------------------------------------------------------

def test_level_bytes_none_restores_the_count_ladder(
        tmp_path, polygons_with_known_vertex_counts):
    """Anyone who needs the old cut - e.g. unpunctured road classes - sets
    `level_bytes=None` and gets it back unchanged."""
    from co_geoparquet.io.sources import areas_from_wkb

    src, _npoints = polygons_with_known_vertex_counts
    lv = VertexPipeline(_cfg(tmp_path, level_bytes=None)).levels(src)
    want = AreaSelector(Ladder(level_bytes=None, n_levels=4)).levels(
        FeatureStats(area=areas_from_wkb(src, wkb_col="geometry")))
    assert np.array_equal(lv, want)


def test_defaults_are_two_mebibytes_and_ratio_four(tmp_path):
    cfg = _cfg(tmp_path)
    assert cfg.level_bytes == Ladder.DEFAULT_LEVEL_BYTES == 2 * 2**20
    assert cfg.level_ratio == Ladder.DEFAULT_LEVEL_RATIO == 4


@pytest.mark.parametrize("streaming", [False, True])
def test_the_header_records_how_the_ladder_was_cut(
        tmp_path, polygons_with_known_vertex_counts, streaming):
    """`level_bytes`/`level_ratio` are the geometry pipeline's counterpart of the
    point pipeline's `alpha`/`targets`: without them a reader (or `co-geoparquet inspect`)
    cannot tell how L0 was chosen."""
    src, _npoints = polygons_with_known_vertex_counts
    cfg = _cfg(tmp_path, level_bytes=4_096, level_ratio=2, streaming=streaming)
    result = VertexPipeline(cfg).build(src)
    header = Manifest.read(str(result.manifest)).header
    assert header["level_bytes"] == 4_096
    assert header["level_ratio"] == 2


def test_the_header_says_null_level_bytes_for_the_count_ladder(
        tmp_path, polygons_with_known_vertex_counts):
    src, _npoints = polygons_with_known_vertex_counts
    result = VertexPipeline(_cfg(tmp_path, level_bytes=None)).build(src)
    assert Manifest.read(str(result.manifest)).header["level_bytes"] is None


def test_cli_exposes_the_budget(tmp_path, polygons_with_known_vertex_counts, capsys):
    from co_geoparquet.cli import main

    src, _npoints = polygons_with_known_vertex_counts
    out = tmp_path / "cli.parquet"
    assert main(["build", str(src), str(out), "--level-bytes", "4096",
                 "--level-ratio", "2"]) == 0
    header = Manifest.read(str(out.with_suffix(".gpqm"))).header
    assert (header["level_bytes"], header["level_ratio"]) == (4_096, 2)

    out2 = tmp_path / "cli_none.parquet"
    assert main(["build", str(src), str(out2), "--level-bytes", "none"]) == 0
    assert Manifest.read(str(out2.with_suffix(".gpqm"))).header["level_bytes"] is None

    out3 = tmp_path / "cli_zero.parquet"
    assert main(["build", str(src), str(out3), "--level-bytes", "0"]) == 0
    assert Manifest.read(str(out3.with_suffix(".gpqm"))).header["level_bytes"] is None


# ---------------------------------------------------------------------------
# 5. The class selector's length tie-break, through the pipeline
# ---------------------------------------------------------------------------

@pytest.fixture
def segments_one_class(tmp_path):
    """40 LineStrings, all in the same class, with strictly increasing length -
    so the byte cap must split the class and the split must keep the longest
    segments in the coarser level."""
    from shapely import LineString, to_wkb
    wkb, lengths = [], []
    for i in range(40):
        span = 0.001 * (i + 1)
        wkb.append(to_wkb(LineString([(-118.3, 34.0), (-118.3 + span, 34.0)])))
        lengths.append(span)
    src = _write_geoparquet(tmp_path / "seg.parquet", wkb,
                            {"class": pa.array(["motorway"] * 40)})
    return src, np.asarray(lengths)


def test_a_split_class_drops_the_short_segments_first(tmp_path, segments_one_class):
    src, lengths = segments_one_class
    # 2 vertices/segment = 32 B: a 128 B budget admits four of the forty.
    cfg = _cfg(tmp_path, selector="class", class_order=("motorway",),
               level_bytes=128, n_feature_levels=2, level_ratio=4)
    lv = VertexPipeline(cfg).levels(src)

    assert (lv == 0).sum() == 4
    assert set(np.flatnonzero(lv == 0).tolist()) == {39, 38, 37, 36}, (
        "the four longest segments, not an arbitrary subset")
    order = np.argsort(-lengths, kind="stable")
    assert np.all(np.diff(lv[order].astype(int)) >= 0)


def test_the_class_selector_agrees_between_both_paths(tmp_path, segments_one_class):
    src, _lengths = segments_one_class
    cfg = _cfg(tmp_path, selector="class", class_order=("motorway",),
               level_bytes=128, n_feature_levels=2)
    in_memory = VertexPipeline(cfg).levels(src)
    streaming = assign_levels(src, selector="class", class_column="class",
                              class_order=["motorway"], n_levels=2, level_bytes=128)
    assert np.array_equal(
        in_memory, np.asarray(streaming.column("lod_level").to_pylist(), dtype=np.uint8))
