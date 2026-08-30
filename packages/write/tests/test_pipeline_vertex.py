import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from cogp.manifest.format import read_manifest
from cogp.pipeline import BuildResult, VertexConfig, VertexPipeline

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


def test_levels_by_area_assigns_one_level_per_feature(tmp_path, buildings):
    levels = VertexPipeline(_config(tmp_path)).levels(buildings)
    assert len(levels) == 400
    assert levels.min() >= 0
    assert levels.max() <= 4


def test_levels_by_class_uses_the_class_column(tmp_path, buildings):
    levels = VertexPipeline(_config(tmp_path, selector="class",
                                    class_order=ROAD_CLASSES)).levels(buildings)
    assert len(levels) == 400
    assert len(np.unique(levels)) > 1


def test_build_produces_an_artifact_and_a_versioned_manifest(tmp_path, buildings_geoparquet):
    result = VertexPipeline(_config(tmp_path)).build(buildings_geoparquet)
    assert isinstance(result, BuildResult)
    assert result.features == 400
    assert result.parquet.exists()
    assert result.manifest.exists()
    m = read_manifest(str(result.manifest))
    assert m.header["version"] == "0.1"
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
