"""FeaturePipeline orchestrates; it must not compute.

Every number it reports has to come from the primitives it calls, so these tests
compare its output against calling build() directly.
"""
import dataclasses
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from cogp.build.feature import build
from cogp.core.hilbert import xy_to_hilbert
from cogp.manifest.format import read_manifest
from cogp.pipeline import BuildResult, FeatureConfig, FeaturePipeline

TARGETS = [1_000, 5_000, 20_000]


@pytest.fixture
def ingested(tmp_path):
    rng = np.random.default_rng(3)
    n = 60_000
    x = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    y = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    h = xy_to_hilbert(x, y)
    x = np.concatenate([x, np.zeros(500, np.int32)])
    y = np.concatenate([y, np.zeros(500, np.int32)])
    h = np.concatenate([h, np.full(500, -1, np.int64)])
    t = pa.table({"x": pa.array(x), "y": pa.array(y), "hilbert": pa.array(h),
                  "note": pa.array(["n"] * len(x))})
    p = tmp_path / "ing.parquet"
    pq.write_table(t, p)
    return p


def _config(tmp_path, **kw):
    return FeatureConfig(out_parquet=tmp_path / "out.parquet",
                         out_manifest=tmp_path / "out.gpqm",
                         row_group_size=2_000, targets=TARGETS, **kw)


def test_config_is_frozen(tmp_path):
    cfg = _config(tmp_path)
    with pytest.raises(dataclasses.FrozenInstanceError):
        cfg.alpha = 0.9


def test_config_has_no_layout_or_cell_order(tmp_path):
    """C6."""
    names = {f.name for f in __import__("dataclasses").fields(_config(tmp_path))}
    assert "layout" not in names
    assert "cell_order" not in names


def test_build_returns_a_typed_result(tmp_path, ingested):
    result = FeaturePipeline(_config(tmp_path)).build(ingested)
    assert isinstance(result, BuildResult)
    assert result.parquet == tmp_path / "out.parquet"
    assert result.manifest == tmp_path / "out.gpqm"
    assert result.rows == 60_500
    assert result.levels == 4
    assert result.parquet_bytes > 0
    assert result.manifest_bytes > 0
    assert result.seconds >= 0


def test_pipeline_output_matches_calling_build_directly(tmp_path, ingested):
    """The class orchestrates; it must not change what the primitive produces."""
    direct = build(str(ingested), str(tmp_path / "d.parquet"),
                   str(tmp_path / "d.gpqm"), row_group_size=2_000, targets=TARGETS)
    result = FeaturePipeline(_config(tmp_path)).build(ingested)

    assert result.rows == direct["rows"]
    assert result.levels == direct["layers"]
    assert (tmp_path / "out.parquet").read_bytes() == (tmp_path / "d.parquet").read_bytes()


def test_streaming_flag_selects_the_streaming_builder(tmp_path, ingested):
    result = FeaturePipeline(_config(tmp_path, streaming=True)).build(ingested)
    assert result.rows == 60_500
    m = read_manifest(str(tmp_path / "out.gpqm"))
    assert m.header["version"] == "0.1"
    assert m.header.get("streaming") is True      # only build_streaming sets this


def test_non_streaming_build_does_not_set_the_streaming_header(tmp_path, ingested):
    """Negative half of the pair - without it, the flag could be ignored undetected."""
    FeaturePipeline(_config(tmp_path)).build(ingested)
    m = read_manifest(str(tmp_path / "out.gpqm"))
    assert "streaming" not in m.header


def test_stages_records_timings(tmp_path, ingested):
    result = FeaturePipeline(_config(tmp_path)).build(ingested)
    assert "build" in result.stages
    assert result.stages["build"] >= 0


def test_dedup_false_is_rejected_for_csv_sources(tmp_path):
    """The CSV primitive cannot disable dedup, so asking for it must fail loudly."""
    cfg = _config(tmp_path)
    with pytest.raises(ValueError, match="dedup=False is not supported"):
        FeaturePipeline(cfg).ingest(tmp_path / "nonexistent.csv", dedup=False)
