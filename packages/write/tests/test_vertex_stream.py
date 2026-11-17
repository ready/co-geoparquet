"""Stages 2-3 of the streaming vertex build path: level assignment over the
Stage 1 sidecar, then the spilling external sort that joins it back to the
source and streams out Arrow batches ordered (lod_level, hilbert) - where the
level rides through the sort as the hidden `_lv` column (`io.writer.LEVEL_COLUMN`),
so a source column actually named `lod_level` stays a passthrough attribute.

Two of the tests below check Stage 2 (this file, DuckDB-based) against
`GeoArrowGeometry`'s primitives (`feature_stats()`, still used by Stage 4's
per-batch write - see `build/geometry_builder.py`'s `_prepare_batch`), since the
two independently compute the same quantities (Hilbert key, level
distribution) and must agree for the sort/write to stay consistent with the
level assignment that decided it.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.io.geometry import GeoArrowGeometry
from co_geoparquet.io.writer import LEVEL_COLUMN as _LEVEL
from co_geoparquet.build.stages import (assign_levels, spilling_sort,
                                               stream_sorted)
from co_geoparquet.io.reader import feature_metadata
from co_geoparquet.pipeline import GeometryConfig, GeometryPipeline

ROAD_CLASSES = ("motorway", "trunk", "primary", "secondary", "tertiary", "residential",
                "unclassified", "living_street", "service", "pedestrian", "footway",
                "path", "track", "cycleway", "steps", "unknown")


def _square_wkb(cx, cy, size):
    from shapely import Polygon, to_wkb
    return to_wkb(Polygon([(cx, cy), (cx, cy + size), (cx + size, cy + size),
                           (cx + size, cy), (cx, cy)]))


def _sliver_wkb(cx, cy, lon_span, lat_span):
    """A tiny-area, huge-extent polygon: exercises the oversize_span rule
    independently of the area ranking (area is negligible, extent is not)."""
    from shapely import Polygon, to_wkb
    return to_wkb(Polygon([(cx, cy), (cx + lon_span, cy),
                           (cx + lon_span, cy + lat_span), (cx, cy + lat_span)]))


@pytest.fixture
def buildings(tmp_path):
    """400 random LA-area building footprints, `wkb`-named column, no `geo`
    metadata - the plain-Parquet convention this package's own tests use."""
    rng = np.random.default_rng(11)
    wkb, cls = [], []
    for i in range(400):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(_square_wkb(cx, cy, s))
        cls.append(ROAD_CLASSES[i % len(ROAD_CLASSES)])
    p = tmp_path / "b.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary()),
                             "class": pa.array(cls)}), p)
    return p


@pytest.fixture
def buildings_geoparquet(tmp_path):
    """Same 400 buildings, but real GeoParquet (`geometry` column + `geo`
    metadata). Used for `test_level_distribution_matches_the_written_artifact`,
    below."""
    rng = np.random.default_rng(11)
    wkb = []
    for i in range(400):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(_square_wkb(cx, cy, s))
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
    t = t.replace_schema_metadata({"geo": json.dumps(meta)})
    p = tmp_path / "b_geo.parquet"
    pq.write_table(t, p)
    return p


@pytest.fixture
def many_buildings(tmp_path):
    """2,000 buildings - enough rows that a small batch_size forces several
    Arrow batches out of Stage 3, so ordering can be checked ACROSS batch
    boundaries, not just within one."""
    rng = np.random.default_rng(7)
    wkb = []
    for i in range(2_000):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(_square_wkb(cx, cy, s))
    p = tmp_path / "many.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary())}), p)
    return p


def test_streamed_output_is_ordered_across_batch_boundaries(many_buildings):
    """A per-batch-only ordering check would pass even if whole batches came
    back out of order relative to each other - that is the failure that
    matters, so concatenate every batch before checking monotonicity."""
    lut = assign_levels(many_buildings, selector="area")
    batches = list(stream_sorted(many_buildings, lut, batch_size=200))
    assert len(batches) > 1, "fixture too small to force multiple batches"

    levels, hilberts = [], []
    for b in batches:
        levels.append(np.asarray(b.column(_LEVEL)))
        hilberts.append(np.asarray(b.column("hilbert")))
    levels = np.concatenate(levels)
    hilberts = np.concatenate(hilberts)

    keys = list(zip(levels.tolist(), hilberts.tolist()))
    assert keys == sorted(keys)


def test_every_feature_appears_exactly_once(many_buildings):
    lut = assign_levels(many_buildings, selector="area")
    batches = list(stream_sorted(many_buildings, lut, batch_size=333))
    n = pq.ParquetFile(many_buildings).metadata.num_rows

    ids = []
    for b in batches:
        ids.extend(np.asarray(b.column("feature_index")).tolist())
    assert len(ids) == n
    assert sorted(ids) == list(range(n))  # multiset identity, not just a count


def test_level_distribution_matches_the_written_artifact(buildings_geoparquet):
    """`.build()`'s written `lod_level` column (post oversize_span override) must
    have the same per-level counts as a direct `assign_levels` call for the same
    input - `.build()` calls `assign_levels` internally, so a mismatch here would
    mean the write stage is losing or reordering the level assignment somewhere
    between Stage 2 and the manifest.

    Both sides pass the same explicit `level_bytes`: these 400 five-vertex
    buildings are 32 KB in total, so the 2 MiB default would put every one of
    them in level 0 and a per-level comparison would compare nothing.
    """
    lut = assign_levels(buildings_geoparquet, selector="area", level_bytes=800)
    got = np.bincount(np.asarray(lut.column("lod_level")), minlength=5)
    assert (got > 0).sum() > 1, "fixture/level_bytes too coarse to spread levels"

    cfg = GeometryConfig(out_parquet=buildings_geoparquet.parent / "ref.parquet",
                       out_manifest=buildings_geoparquet.parent / "ref.gpqm",
                       level_bytes=800, lod_column=True)
    GeometryPipeline(cfg).build(buildings_geoparquet)
    written = pq.read_table(cfg.out_parquet).column("lod_level")
    want = np.bincount(np.asarray(written, dtype=np.int64), minlength=5)

    assert got.tolist() == want.tolist()


def test_class_selector_works(buildings):
    lut = assign_levels(buildings, selector="class", class_column="class",
                        class_order=list(ROAD_CLASSES))
    n = pq.ParquetFile(buildings).metadata.num_rows
    assert lut.num_rows == n
    levels = np.asarray(lut.column("lod_level"))
    assert levels.min() >= 0
    assert levels.max() <= len(ROAD_CLASSES)

    batches = list(stream_sorted(buildings, lut, batch_size=97))
    ids = sorted(x for b in batches for x in np.asarray(b.column("feature_index")).tolist())
    assert ids == list(range(n))


def test_geometry_survives_the_sort_unchanged(buildings):
    """A join that silently mismatches rows would still pass ordering/dedup
    checks - this is the check that catches it: every feature's WKB bytes must
    be byte-identical to the source after the join and sort."""
    src_wkb = pq.read_table(buildings).column("wkb").to_pylist()

    lut = assign_levels(buildings, selector="area")
    batches = list(stream_sorted(buildings, lut, batch_size=50))

    seen = {}
    for b in batches:
        fids = np.asarray(b.column("feature_index")).tolist()
        wkbs = b.column("wkb").to_pylist()
        for fid, wkb in zip(fids, wkbs):
            seen[fid] = wkb

    assert len(seen) == len(src_wkb)
    for i, want in enumerate(src_wkb):
        assert seen[i] == want, f"feature {i} geometry changed across the join/sort"


def test_oversize_span_forces_a_huge_thin_feature_to_level_0(tmp_path):
    """A thin sliver spanning ~10 degrees of longitude has negligible area (so
    area-ranking alone would push it to the finest level) but an extent far
    past the default oversize_span - that rule must still win."""
    wkb = [_sliver_wkb(-119.0, 34.0, 10.0, 1e-6)]
    for _ in range(50):
        wkb.append(_square_wkb(-118.3, 34.0, 1e-3))
    p = tmp_path / "sliver.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary())}), p)

    lut = assign_levels(p, selector="area")
    levels = np.asarray(lut.column("lod_level"))
    assert levels[0] == 0


def test_stage2_hilbert_matches_feature_stats_for_an_ASYMMETRIC_polygon(tmp_path):
    """Stage 2 (this file, over the DuckDB sidecar's `cx`/`cy`) and Stage 4's
    per-batch write (`GeoArrowGeometry.feature_stats`, called from
    `_prepare_batch`) must Hilbert-index the SAME point for the SAME feature:
    the quantized bounding-box CENTER, not a true centroid (ST_Centroid) -- a
    different point for any asymmetric feature. A mismatch here would mean the
    row order Stage 3's sort commits to and the order Stage 4 later measures
    against disagree.

    The fixture MUST be asymmetric -- a long, thin right triangle, where the
    true centroid (near one corner) and the bbox center (the rectangle's
    middle) are visibly different points. A symmetric polygon (e.g. a square)
    would pass under EITHER definition and prove nothing.
    """
    from shapely import Polygon, to_wkb

    lon0, lat0 = -118.30, 34.00
    tri = Polygon([(lon0, lat0), (lon0 + 0.01, lat0), (lon0, lat0 + 0.001)])
    wkb = to_wkb(tri)
    p = tmp_path / "tri.parquet"
    pq.write_table(pa.table({"wkb": pa.array([wkb], type=pa.binary())}), p)

    lut = assign_levels(p, selector="area")
    stage2_hilbert = lut.column("hilbert").to_pylist()[0]

    wkb_arr = np.asarray([wkb], dtype=object)
    feature_stats_hilbert, _ext, _keep, _lon, _lat, _finite = (
        GeoArrowGeometry.from_wkb(wkb_arr).feature_stats())

    assert stage2_hilbert == int(feature_stats_hilbert[0])


def test_spilling_sort_combines_all_three_stages(many_buildings):
    """The convenience entry point (feature_metadata -> assign_levels ->
    stream_sorted) produces the same ordered, deduplicated result as calling
    the stages by hand."""
    batches = list(spilling_sort(many_buildings, selector="area", batch_size=250))
    n = pq.ParquetFile(many_buildings).metadata.num_rows

    ids, levels, hilberts = [], [], []
    for b in batches:
        ids.extend(np.asarray(b.column("feature_index")).tolist())
        levels.extend(np.asarray(b.column(_LEVEL)).tolist())
        hilberts.extend(np.asarray(b.column("hilbert")).tolist())

    assert sorted(ids) == list(range(n))
    keys = list(zip(levels, hilberts))
    assert keys == sorted(keys)
