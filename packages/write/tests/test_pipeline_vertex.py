import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import BuildResult, VertexConfig, VertexPipeline

# Overture road classes. Defined HERE, in the test, because it is test data —
# the library is format-agnostic and must not carry one provider's taxonomy.
ROAD_CLASSES = ("motorway", "trunk", "primary", "secondary", "tertiary", "residential",
                "unclassified", "living_street", "service", "pedestrian", "footway",
                "path", "track", "cycleway", "steps", "unknown")


@pytest.fixture
def buildings(tmp_path):
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(11)
    wkb, cls = [], []
    for i in range(400):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
        cls.append(ROAD_CLASSES[i % len(ROAD_CLASSES)])
    p = tmp_path / "b.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary()),
                             "class": pa.array(cls)}), p)
    return p


@pytest.fixture
def buildings_geoparquet(tmp_path):
    """The same 400 buildings as `buildings`, but as real GeoParquet: a `geometry`
    column plus `geo` file metadata, which is what `VertexPipeline.build()` now
    requires (it reads the path via `read_geoparquet`). `.levels()` still takes a
    raw `wkb`-named Parquet path directly, so `buildings` stays as it was for
    those tests."""
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(11)
    wkb, cls = [], []
    for i in range(400):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
        cls.append(ROAD_CLASSES[i % len(ROAD_CLASSES)])
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary()), "class": pa.array(cls)})
    t = t.replace_schema_metadata({"geo": json.dumps(meta)})
    p = tmp_path / "b_geo.parquet"
    pq.write_table(t, p)
    return p


def _config(tmp_path, **kw):
    return VertexConfig(out_parquet=tmp_path / "g.parquet",
                        out_manifest=tmp_path / "g.gpqm", **kw)


def test_defaults_carry_no_taxonomy_and_no_vertex_tolerances(tmp_path):
    """VertexConfig no longer has `tolerances`: there is no vertex-level decimation
    left to configure now that a feature is written whole, one row each."""
    cfg = _config(tmp_path)
    assert not hasattr(cfg, "tolerances")
    assert cfg.n_feature_levels == 4
    assert cfg.selector == "area"
    assert cfg.class_order is None      # no provider taxonomy baked in


def test_the_area_selector_assigns_one_level_per_feature(tmp_path, buildings):
    levels = VertexPipeline(_config(tmp_path)).levels(buildings)
    assert len(levels) == 400
    assert levels.min() >= 0
    assert levels.max() <= 4


def test_the_class_selector_uses_the_class_column(tmp_path, buildings):
    """`level_bytes` is explicit and small because the default budget is 2 MiB and
    these 400 five-vertex buildings are 32 KB in total - the whole fixture lands in
    level 0 under the default ladder, which would make the several-levels assertion
    below vacuous rather than wrong."""
    levels = VertexPipeline(_config(tmp_path, selector="class", level_bytes=800,
                                    class_order=ROAD_CLASSES)).levels(buildings)
    assert len(levels) == 400
    assert len(np.unique(levels)) > 1


def test_build_produces_an_artifact_and_a_versioned_manifest(tmp_path, buildings_geoparquet):
    result = VertexPipeline(_config(tmp_path)).build(buildings_geoparquet)
    assert isinstance(result, BuildResult)
    assert result.features == 400
    assert result.parquet.exists()
    assert result.manifest.exists()
    m = Manifest.read(str(result.manifest))
    assert m.header["version"] == "0.2"
    assert m.header["kind"] == "geometry"
    assert "layout" not in m.header


def test_unknown_selector_is_rejected(tmp_path, buildings):
    with pytest.raises(ValueError, match="selector"):
        VertexPipeline(_config(tmp_path, selector="nonsense")).levels(buildings)


def test_class_selector_requires_an_explicit_class_order(tmp_path, buildings):
    """No default taxonomy: a wrong class ordering silently produces a wrong LOD
    ladder, so omitting it must fail rather than guess."""
    import pytest
    cfg = _config(tmp_path, selector="class")
    assert cfg.class_order is None
    with pytest.raises(ValueError, match="class_order"):
        VertexPipeline(cfg).levels(buildings)


def test_class_selector_works_when_class_order_is_supplied(tmp_path, buildings):
    order = ("motorway", "primary", "residential", "service")
    levels = VertexPipeline(_config(tmp_path, selector="class",
                                    class_order=order)).levels(buildings)
    assert len(levels) == 400


def _no_geometry_types_geoparquet(tmp_path, column_name, filename, seed=11, n=20):
    """A GeoParquet file whose `geo` metadata omits the optional `geometry_types`
    key (legal GeoParquet), with its geometry column named `column_name`."""
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.5)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    meta = {"version": "1.1.0", "primary_column": column_name,
            "columns": {column_name: {"encoding": "WKB"}}}   # NOTE: no geometry_types
    t = pa.table({column_name: pa.array(wkb, type=pa.binary())})
    t = t.replace_schema_metadata({"geo": json.dumps(meta)})
    p = tmp_path / filename
    pq.write_table(t, p)
    return p


def test_levels_works_on_geoparquet_without_geometry_types(tmp_path):
    """`geometry_types` is optional GeoParquet metadata. `.levels()` reads the
    file straight through DuckDB via `io/sources.py`'s `areas_from_wkb` - a real
    GeoParquet file with a `wkb`-named column plus `geo` metadata is the shape
    that broke when DuckDB's own GeoParquet auto-conversion collided with our
    explicit ST_GeomFromWKB. Kept as its own case because it guards that
    auto-conversion fix specifically (a `wkb`-named column happens to need no
    column-name resolution at all)."""
    p = _no_geometry_types_geoparquet(tmp_path, "wkb", "no_types_wkb.parquet")
    levels = VertexPipeline(_config(tmp_path)).levels(p)
    assert len(levels) == 20


def test_levels_works_on_geoparquet_with_geometry_named_column(tmp_path):
    """The normal GeoParquet shape - a `geometry`-named column - broke with
    `BinderException: Referenced column "wkb" not found in FROM clause!` because
    `.levels()` passed no `wkb_col` to `areas_from_wkb`, which defaults to
    `wkb_col="wkb"`. `.levels()` must resolve the geometry column the same way
    `.build()` does instead of assuming a name."""
    p = _no_geometry_types_geoparquet(tmp_path, "geometry", "no_types_geometry.parquet")
    levels = VertexPipeline(_config(tmp_path)).levels(p)
    assert len(levels) == 20


def test_levels_and_build_agree_on_a_geometry_named_geoparquet(tmp_path):
    """`.levels()` (raw path through DuckDB) and `.build()` (read_geoparquet +
    geoarrow decode) resolve the geometry column two different ways; they must
    not silently disagree on the levels they assign for the same input.

    `.build()`'s output parquet is Hilbert-sorted within level, so row order
    differs from `.levels()`'s file-order array - compare the level *multiset*,
    not row-for-row alignment.
    """
    p = _no_geometry_types_geoparquet(tmp_path, "geometry", "agree.parquet")
    # `lod_column=True`: the comparison is against the levels the artifact
    # records, and the column is opt-in (tests/test_lod_column_optin.py).
    pipeline = VertexPipeline(_config(tmp_path, lod_column=True))
    levels_direct = pipeline.levels(p)
    result = pipeline.build(p)
    assert result.features == 20

    levels_built = pq.read_table(result.parquet).column("lod_level").to_pylist()
    assert sorted(levels_direct.tolist()) == sorted(levels_built)
