"""The line/polygon LOD ladder is cut by cumulative geometry BYTES, not by
feature counts.

The reader always fetches all of level 0 for whatever is on screen, so L0's byte
size IS the first paint. The count ladder chose L0 as a fraction of the feature
count (n/256 for the area count ladder) or as whole road classes, which measured
20.2 MB for California buildings and 31.5 MB for California road segments
against the point pipeline's 1.3 MB - 15-25x, entirely because a building
averages 25 vertices and a segment 8 while the count ladder cannot see vertices
at all.

`tests/test_flod.py` covers the cut itself over arrays. This module covers what
only a real build can show: that the manifest's L0 really does stay inside the
budget end to end, and that the sidecar's `ST_NPoints` (what the ladder charges
the budget against) counts the same vertices the written geometry's nested-list
walk does (`GeoArrowGeometry.counts`) - a mismatch there would
cut the ladder at a different feature than the one actually written to level 0.
"""
import json
import struct

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.io.geometry import GeoArrowGeometry
from co_geoparquet.build.stages import assign_levels
from co_geoparquet.io.reader import GeoParquetReader
from co_geoparquet import lod
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import GeometryConfig, GeometryPipeline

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
    return GeometryConfig(out_parquet=tmp_path / f"{name}.parquet",
                        out_manifest=tmp_path / f"{name}.gpqm", **kw)


def _levels(cfg, src):
    """`GeometryPipeline` has no direct level-assignment entry point - `assign_levels`
    (Stage 2) is what `.build()` itself calls, over the same config fields
    `pipeline.py`'s `GeometryPipeline._builder` passes it. That does NOT include
    `assign_levels`'s `ratio` parameter (the count ladder's own ratio, distinct
    from `level_ratio`) - `GeometryPipeline._builder` never wires `cfg.level_ratio`
    through to it either, so both leave it at its default."""
    class_column = "class" if cfg.selector == "class" else None
    lut = assign_levels(str(src), selector=cfg.selector, class_column=class_column,
                        n_levels=cfg.n_feature_levels, class_order=cfg.class_order,
                        level_bytes=cfg.level_bytes, level_ratio=cfg.level_ratio,
                        oversize_span=cfg.oversize_span,
                        threads=cfg.threads, memory_limit=cfg.memory_limit)
    return np.asarray(lut.column("lod_level").to_pylist(), dtype=np.uint8)


# ---------------------------------------------------------------------------
# 1. ST_NPoints is the same count the GeoArrow storage carries
# ---------------------------------------------------------------------------

def test_st_npoints_equals_the_geoarrow_vertex_count(multipolygons_with_holes):
    """The ladder charges its byte budget against the sidecar's `ST_NPoints`,
    but the bytes actually written come from the GeoArrow storage's own vertex
    count (`GeoArrowGeometry.counts`). Those are two independent counts of the
    same vertices, and a mismatch between them would cut the ladder at a
    different feature than the one actually written to level 0 - so this is
    asserted rather than assumed: ring-closing vertices and hole rings are
    counted by both.
    """
    with GeoParquetReader(multipolygons_with_holes) as r:
        sidecar = r.sidecar(selector="area")
    got = np.asarray(sidecar.column("npoints").to_pylist(), dtype=np.int64)

    wkb = np.asarray(pq.read_table(multipolygons_with_holes)
                     .column("geometry").to_pylist(), dtype=object)
    want = GeoArrowGeometry.from_wkb(wkb).counts

    assert np.array_equal(got, want)
    assert got[0] == 20, "fixture: 4 rings x 5 stored vertices"


def test_sidecar_npoints_matches_st_npoints_on_simple_polygons(
        polygons_with_known_vertex_counts):
    src, npoints = polygons_with_known_vertex_counts
    with GeoParquetReader(src) as r:
        sidecar = r.sidecar(selector="area")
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
    pipeline = GeometryPipeline(cfg)

    lv = _levels(cfg, src)
    result = pipeline.build(src)
    m = Manifest.read(str(result.manifest))
    assert len(m.layers) > 1, "fixture too coarse to exercise more than one layer"

    l0 = m.layers[0]
    on_disk = int(l0.byte_length_geom.sum())
    assert on_disk <= level_bytes, (
        f"level 0 fetches {on_disk} B against a {level_bytes} B budget")
    assert int(l0.row_count.sum()) == int((lv == 0).sum())

    raw = int(npoints[lv == 0].sum()) * lod.BYTES_PER_VERTEX
    assert raw <= level_bytes + int(npoints.max()) * lod.BYTES_PER_VERTEX


def test_the_default_budget_puts_a_small_file_entirely_in_level_zero(
        tmp_path, polygons_with_known_vertex_counts):
    """A 2 MiB L0 is bigger than most test fixtures, so the default ladder is
    one layer here - stated as a test because it is exactly why several existing
    tests now pass an explicit small `level_bytes`."""
    src, npoints = polygons_with_known_vertex_counts
    assert int(npoints.sum()) * lod.BYTES_PER_VERTEX < lod.LEVEL_BYTES
    result = GeometryPipeline(_cfg(tmp_path)).build(src)
    assert len(Manifest.read(str(result.manifest)).layers) == 1


# ---------------------------------------------------------------------------
# 3. Configuration surface
# ---------------------------------------------------------------------------

def test_level_bytes_none_restores_the_count_ladder(
        tmp_path, polygons_with_known_vertex_counts):
    """Anyone who needs the count-based cut - e.g. unpunctured road classes -
    sets `level_bytes=None` and gets it back unchanged."""
    from shapely import area, from_wkb

    src, _npoints = polygons_with_known_vertex_counts
    lv = _levels(_cfg(tmp_path, level_bytes=None), src)
    wkb = np.asarray(pq.read_table(src).column("geometry").to_pylist(), dtype=object)
    # The count ladder, by hand: largest area first, cut at `n // 4**(4 - L)`.
    order = np.argsort(-area(from_wkb(wkb)), kind="stable")
    targets = lod.count_targets(len(order), n_levels=4, ratio=4)
    want = np.empty(len(order), dtype=np.uint8)
    want[order] = np.searchsorted(targets, np.arange(len(order)), side="right")
    assert np.array_equal(lv, want)


def test_default_l0_is_two_mebibytes_with_geometry_specific_spacing(tmp_path):
    cfg = _cfg(tmp_path)
    assert cfg.level_bytes == lod.LEVEL_BYTES == 2 * 2**20
    assert cfg.level_ratio is None


def test_the_header_records_how_the_ladder_was_cut(
        tmp_path, polygons_with_known_vertex_counts):
    """`level_bytes`/`level_ratio` are the geometry pipeline's counterpart of the
    point pipeline's `alpha`/`targets`: without them a reader (or `co-geoparquet inspect`)
    cannot tell how L0 was chosen."""
    src, _npoints = polygons_with_known_vertex_counts
    cfg = _cfg(tmp_path, level_bytes=4_096, level_ratio=2)
    result = GeometryPipeline(cfg).build(src)
    header = Manifest.read(str(result.manifest)).header
    assert header["level_bytes"] == 4_096
    assert header["level_ratio"] == 2


def test_the_header_says_null_level_bytes_for_the_count_ladder(
        tmp_path, polygons_with_known_vertex_counts):
    src, _npoints = polygons_with_known_vertex_counts
    result = GeometryPipeline(_cfg(tmp_path, level_bytes=None)).build(src)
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
# 4. The class selector's length tie-break, through the pipeline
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
    lv = _levels(cfg, src)

    assert (lv == 0).sum() == 4
    assert set(np.flatnonzero(lv == 0).tolist()) == {39, 38, 37, 36}, (
        "the four longest segments, not an arbitrary subset")
    order = np.argsort(-lengths, kind="stable")
    assert np.all(np.diff(lv[order].astype(int)) >= 0)


def test_the_area_selector_warns_on_lines(tmp_path, segments_one_class):
    src, _ = segments_one_class
    with pytest.warns(UserWarning, match="selector='area' on an input with no area"):
        _levels(_cfg(tmp_path, selector="area", level_bytes=128), src)


def test_the_area_selector_stays_quiet_on_polygons(tmp_path):
    from shapely import box, to_wkb
    import warnings
    src = _write_geoparquet(tmp_path / "poly.parquet",
                            [to_wkb(box(-118.3, 34.0, -118.29, 34.01))] * 3, {})
    with warnings.catch_warnings():
        warnings.simplefilter("error", UserWarning)
        _levels(_cfg(tmp_path, selector="area", level_bytes=128), src)


def test_the_stroke_selector_caps_vertex_err_and_records_level_codes(tmp_path):
    """Three collinear segments chain into one stroke; every vertex code is capped at the
    stroke's code, and the header says so."""
    from shapely import LineString, to_wkb
    from co_geoparquet.manifest.format import Manifest
    wkb = [to_wkb(LineString([(-118.30 + 0.01 * i, 34.0), (-118.295 + 0.01 * i, 34.001),
                              (-118.29 + 0.01 * i, 34.0)])) for i in range(3)]
    wkb.append(to_wkb(LineString([(-117.0, 33.0), (-117.0, 33.0001)])))   # short, alone
    src = _write_geoparquet(tmp_path / "strokes.parquet", wkb)
    cfg = _cfg(tmp_path, selector="stroke", vertex_err=True)
    GeometryPipeline(cfg).build(str(src))

    header = Manifest.read(cfg.out_manifest).header
    assert header["vertex_err"]["feature_cap"] is True
    codes = header["level_codes"]
    assert all(lo <= hi for lo, hi in codes)
    schema = pq.read_schema(cfg.out_parquet)
    assert schema.field("vertex_err").type == pa.list_(pa.field("element", pa.uint8(),
                                                                nullable=False)), (
        "capping must keep the column's exact type: readers depend on the required leaf")
    verr = pq.read_table(cfg.out_parquet, columns=["vertex_err"]).column(0).to_pylist()
    maxes = sorted(max(v) for v in verr)
    assert 255 not in maxes, "endpoints are capped too"
    assert maxes[:1] != maxes[1:2] and len(set(maxes[1:])) == 1, (
        "the three chained segments share one stroke code; the lone one has its own")



def test_auto_sidecar_uses_the_same_line_strokes_as_a_direct_scan(tmp_path):
    from shapely import LineString, to_wkb

    lines = [LineString([(i / 100, 0), ((i + 1) / 100, 0)]) for i in range(3)]
    lines.append(LineString([(0.1, 0), (0.1001, 0)]))
    src = _write_geoparquet(tmp_path / "lines.parquet", [to_wkb(line) for line in lines])
    options = dict(selector="auto", level_bytes=32, oversize_span=None)
    direct = assign_levels(src, **options)
    with GeoParquetReader(src) as reader:
        sidecar = reader.sidecar(selector="auto")
    reused = assign_levels(sidecar=sidecar, **options)

    assert direct["lod_level"].to_pylist() == [0, 0, 0, 1]
    assert reused.equals(direct, check_metadata=True)


@pytest.mark.parametrize("selector", ["area-grid", "area-density"])
def test_grid_selectors_rank_negative_area_after_positive_area(tmp_path, selector):
    from shapely import Polygon, box, to_wkb

    # The malformed feature has a hole larger than its shell and a finite, negative area.
    malformed = Polygon(box(0, 0, 0.1, 0.1).exterior.coords,
                        [box(0, 0, 0.2, 0.2).exterior.coords])
    src = _write_geoparquet(tmp_path / "negative-area.parquet",
                            [to_wkb(box(0, 0, 1, 1)), to_wkb(malformed)])
    levels = _levels(_cfg(tmp_path, selector=selector, level_bytes=80, oversize_span=None), src)
    assert levels[0] == 0 < levels[1]


def test_spatial_area_selectors_spread_first_picks_before_weighting_density(tmp_path):
    from shapely import Polygon, to_wkb

    polygons = []
    populations = [64, 16, 8, 8]
    for cell, population in enumerate(populations):
        for i in range(population):
            cx = -118 + cell % 2 * 0.2 + i * 0.00001
            cy = 34 + cell // 2 * 0.2
            radius = 0.0001 * (1 + cell + i / population)
            polygons.append(to_wkb(Polygon(_ring(cx, cy, radius, 4))))
    path = _write_geoparquet(tmp_path / "four-clusters.parquet", polygons)
    picks = {}
    for selector in ("area-grid", "area-density"):
        levels = _levels(_cfg(tmp_path, selector=selector, level_bytes=16 * 5 * 16), path)
        groups = np.split(levels, np.cumsum(populations)[:-1])
        picks[selector] = [int((g == 0).sum()) for g in groups]
        assert sum(picks[selector]) == 16
        assert min(picks[selector]) >= 1
    assert picks["area-grid"] == [4, 4, 4, 4]
    assert picks["area-density"][0] > picks["area-density"][-1]


@pytest.mark.parametrize("count_ladder", [False, True])
def test_automatic_polygon_lod_spreads_equal_footprints(tmp_path, count_ladder):
    from shapely import box, to_wkb

    # Source-order ties would put an entire overview along the west edge.
    polygons = [to_wkb(box(x, y, x + 0.125, y + 0.125))
                for x in np.arange(32) * 0.125 for y in np.arange(32) * 0.125]
    src = _write_geoparquet(tmp_path / "grid.parquet", polygons)
    options = dict(level_bytes=None, n_feature_levels=1) if count_ladder else dict(level_bytes=80 * 32)
    def levels(selector):
        return _levels(_cfg(tmp_path, selector=selector, **options), src)

    default = levels(None)
    assert not np.array_equal(default, levels("area"))
    np.testing.assert_array_equal(default, levels("area-grid"))


def test_auto_keeps_the_large_buildings_and_reuses_area_prefix(tmp_path):
    from shapely import Polygon, box, to_wkb

    # Small buildings span the map. Large footprints of varying costs cluster in the west.
    big = [to_wkb(Polygon(_ring(-118.5 + i * 0.001, 34, .003, 8 + i % 4))) for i in range(60)]
    small = [to_wkb(box(-118.3 + i * .002, 34 + j * .002,
                        -118.2999 + i * .002, 34.0001 + j * .002))
             for i in range(20) for j in range(20)]
    src = _write_geoparquet(tmp_path / "footprints.parquet", big + small)
    cfg = dict(level_bytes=3057, oversize_span=None)
    result = _levels(_cfg(tmp_path, selector=None, **cfg), src)
    np.testing.assert_array_equal(result, _levels(_cfg(tmp_path, selector="area", **cfg), src))
    assert not np.array_equal(result, _levels(_cfg(tmp_path, selector="area-grid", **cfg), src))


def test_auto_checks_the_interior_when_corner_features_fill_the_bbox(tmp_path):
    from shapely import box, to_wkb

    centers = [(0, 0), (0, 15), (15, 0), (15, 15)]
    centers += [(0, 0)] * 128
    centers += [(x, y) for x in range(16) for y in range(16)]
    geom = [to_wkb(box(x, y, x + 0.125, y + 0.125)) for x, y in centers]
    src = _write_geoparquet(tmp_path / "corners.parquet", geom)

    def overview(selector):
        cfg = _cfg(tmp_path, selector=selector, level_bytes=80 * 128)
        return np.flatnonzero(_levels(cfg, src) == 0)

    area, auto = overview("area"), overview(None)
    assert set(range(4)).issubset(area)
    assert len({centers[i] for i in auto}) > 4 * len({centers[i] for i in area})
    np.testing.assert_array_equal(auto, overview("area-grid"))


def test_default_line_coverage_cuts_whole_strokes_and_keeps_the_same_l0(tmp_path):
    from shapely import LineString, to_wkb

    rows = [to_wkb(LineString([(x, i / 100), (x + 0.5, i / 100)]))
            for i in range(100) for x in (0, 0.5)]
    src = _write_geoparquet(tmp_path / "network.parquet", rows)
    cfg = _cfg(tmp_path, level_bytes=640, oversize_span=None)
    GeometryPipeline(cfg).build(src)
    manifest = Manifest.read(cfg.out_manifest)
    policy = manifest.header["line_lod"]
    grid = policy["vertex_grid"]
    cells = np.array(grid["counts"])
    assert cells.shape == (len(manifest.layers), grid["size"] ** 2)
    np.testing.assert_array_equal(cells.sum(axis=1).cumsum(), policy["cumulative_vertices"])
    assert policy["cumulative_vertices"] == np.cumsum(
        [sum(layer.num_values) for layer in manifest.layers]).tolist()
    assert 0 < policy["overview_level"] < len(manifest.layers) - 1
    levels = _levels(cfg, src)
    np.testing.assert_array_equal(levels[::2], levels[1::2])
    fixed = _cfg(tmp_path, level_bytes=640, level_ratio=4, oversize_span=None)
    old_levels = _levels(fixed, src)
    np.testing.assert_array_equal(levels == 0, old_levels == 0)
    assert len(np.unique(levels)) > len(np.unique(old_levels))
    GeometryPipeline(fixed).build(src)
    assert "line_lod" not in Manifest.read(fixed.out_manifest).header


def test_line_jump_larger_than_tolerance_gets_its_own_level():
    from co_geoparquet.line_coverage import boundaries

    hits = np.array([1] * 20 + [2] * 40 + [3] * 20 + [4] * 10 + [5] * 10)
    ends, overview = boundaries([hits], 1, 5)
    assert ends == [1, 2, 3, 4, 5]
    assert ends[overview] == 2


@pytest.mark.parametrize("stripe_width,expected_size", [(4, 16), (2, 32), (1, 64)])
def test_grid_refines_only_until_it_preserves_local_level_choices(stripe_width, expected_size):
    from co_geoparquet.line_grid import LineVertexGrid

    grid = LineVertexGrid([0, 0, 1, 1])
    stripes = np.indices((64, 64))[1] // stripe_width % 2
    grid.levels = {i: (stripes * count).ravel() for i, count in enumerate([1, 2, 4, 8, 16])}
    selected = grid.select(overview_level=0)
    assert selected["size"] == expected_size
    stride = 64 // expected_size
    expected = stripes.reshape(expected_size, stride, expected_size, stride).sum(axis=(1, 3))
    np.testing.assert_array_equal(selected["counts"][2], (expected * 4).ravel())
