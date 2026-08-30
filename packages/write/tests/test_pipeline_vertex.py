import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from cogp.manifest.format import read_manifest
from cogp.pipeline import ROAD_ORDER, BuildResult, VertexConfig, VertexPipeline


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
        cls.append(ROAD_ORDER[i % len(ROAD_ORDER)])
    p = tmp_path / "b.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary()),
                             "class": pa.array(cls)}), p)
    return p


def _config(tmp_path, **kw):
    return VertexConfig(out_parquet=tmp_path / "g.parquet",
                        out_manifest=tmp_path / "g.gpqm", **kw)


def test_defaults_carry_the_tolerance_ladder_and_road_order(tmp_path):
    cfg = _config(tmp_path)
    assert cfg.tolerances == (64.0, 16.0, 4.0, 1.0)
    assert cfg.class_order == ROAD_ORDER
    assert len(ROAD_ORDER) == 16
    assert cfg.selector == "area"


def test_levels_by_area_assigns_one_level_per_feature(tmp_path, buildings):
    levels = VertexPipeline(_config(tmp_path)).levels(buildings)
    assert len(levels) == 400
    assert levels.min() >= 0
    assert levels.max() <= 4


def test_levels_by_class_uses_the_class_column(tmp_path, buildings):
    levels = VertexPipeline(_config(tmp_path, selector="class")).levels(buildings)
    assert len(levels) == 400
    assert len(np.unique(levels)) > 1


def test_build_produces_an_artifact_and_a_versioned_manifest(tmp_path, buildings):
    result = VertexPipeline(_config(tmp_path)).build(buildings)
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
