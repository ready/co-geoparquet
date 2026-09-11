"""FeaturePipeline orchestrates; it must not compute.

Every number it reports has to come from the primitives it calls, so these tests
compare its output against calling build() directly.

Input is GeoParquet (a `geometry` column plus `geo` file metadata), not the old
pre-quantized `x`/`y`/`hilbert` shape: `FeaturePipeline.build()` now reads a
GeoParquet path via `co_geoparquet.io.geoparquet.read_geoparquet` and does the
quantize-and-Hilbert-index step itself (`build_from_source`), where it used to
expect that step already done by `co_geoparquet.io.ingest`.
"""
import dataclasses
import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, to_wkb

from co_geoparquet.build.feature import build
from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.manifest.format import read_manifest
from co_geoparquet.pipeline import BuildResult, FeatureConfig, FeaturePipeline

TARGETS = [1_000, 5_000, 20_000]


def _write_geoparquet_points(path, lon, lat, note):
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    geoms = [to_wkb(Point(lo, la)) for lo, la in zip(lon, lat)]
    t = pa.table({"geometry": pa.array(geoms, pa.binary()), "note": pa.array(note)})
    t = t.replace_schema_metadata({"geo": json.dumps(meta)})
    pq.write_table(t, path)
    return path


@pytest.fixture
def ingested(tmp_path):
    """A GeoParquet source: 60,000 renderable points plus 500 NaN ones.

    The NaN points stand in for the old ingest path's "null geometry" rows —
    kept in the output, but unrenderable (`hilbert = -1`) because their
    coordinates are not finite.
    """
    rng = np.random.default_rng(3)
    n = 60_000
    lon = rng.uniform(-130.0, -60.0, n)
    lat = rng.uniform(20.0, 50.0, n)
    lon = np.concatenate([lon, np.full(500, np.nan)])
    lat = np.concatenate([lat, np.full(500, np.nan)])
    note = ["n"] * len(lon)
    p = tmp_path / "ing.parquet"
    _write_geoparquet_points(p, lon, lat, note)
    return p


def _ingested_equivalent(tmp_path, ingested_geoparquet):
    """Reproduce the old pre-quantized `x`/`y`/`hilbert` shape by hand.

    Used only to give `co_geoparquet.build.feature.build()` — the low-level primitive,
    which still expects that shape — a direct point of comparison against
    `FeaturePipeline.build()`, which now does this quantize step internally.
    """
    from co_geoparquet.io.geoparquet import read_geoparquet

    source = read_geoparquet(ingested_geoparquet)
    lon = np.asarray(source.x, dtype=np.float64)
    lat = np.asarray(source.y, dtype=np.float64)
    good = np.isfinite(lon) & np.isfinite(lat)

    x = np.zeros(len(lon), dtype=np.int32)
    y = np.zeros(len(lon), dtype=np.int32)
    x[good], y[good] = lonlat_to_xy(lon[good], lat[good])
    h = np.full(len(lon), -1, dtype=np.int64)
    h[good] = xy_to_hilbert(x[good], y[good])

    table = source.table.drop_columns([source.geometry_column])
    table = table.append_column("__cogp_x", pa.array(x))
    table = table.append_column("__cogp_y", pa.array(y))
    table = table.append_column("__cogp_hilbert", pa.array(h))
    # The exact source coordinates, which `_quantize_and_index` also carries so the writer
    # can emit them verbatim instead of de-quantizing the grid. Omitting them here would
    # send the primitive down its lossy fallback path and the two outputs would differ by
    # up to the 18.7mm grid step -- which is a real difference, not a test artifact.
    table = table.append_column("__cogp_lon", pa.array(lon))
    table = table.append_column("__cogp_lat", pa.array(lat))
    # Match FeaturePipeline._quantize_and_index: drop the stale `geo` schema
    # metadata, which still names the geometry column this table no longer has,
    # or the two paths' final output tables would end up with different footer
    # metadata and stop being byte-identical.
    table = table.replace_schema_metadata(None)
    p = tmp_path / "ing_equiv.parquet"
    pq.write_table(table, p)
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
    """The class orchestrates; it must not change what the primitive produces.

    `FeaturePipeline.build()` now does the quantize-and-Hilbert-index step itself
    (there is no separate `ingest` primitive any more), so the comparison point is
    calling `co_geoparquet.build.feature.build()` directly on that same quantized shape,
    reproduced by hand from the same GeoParquet source.
    """
    equiv = _ingested_equivalent(tmp_path, ingested)
    direct = build(str(equiv), str(tmp_path / "d.parquet"),
                   str(tmp_path / "d.gpqm"), row_group_size=2_000, targets=TARGETS)
    result = FeaturePipeline(_config(tmp_path)).build(ingested)

    assert result.rows == direct["rows"]
    assert result.levels == direct["layers"]
    assert (tmp_path / "out.parquet").read_bytes() == (tmp_path / "d.parquet").read_bytes()


def test_streaming_flag_selects_the_streaming_builder(tmp_path, ingested):
    result = FeaturePipeline(_config(tmp_path, streaming=True)).build(ingested)
    assert result.rows == 60_500
    m = read_manifest(str(tmp_path / "out.gpqm"))
    assert m.header["version"] == "0.2"
    assert m.header.get("streaming") is True      # only build_streaming sets this


def test_non_streaming_build_does_not_set_the_streaming_header(tmp_path, ingested):
    """Negative half of the pair - without it, the flag could be ignored undetected.

    `streaming=False` is explicit because it is no longer the default."""
    FeaturePipeline(_config(tmp_path, streaming=False)).build(ingested)
    m = read_manifest(str(tmp_path / "out.gpqm"))
    assert "streaming" not in m.header


def test_stages_records_timings(tmp_path, ingested):
    result = FeaturePipeline(_config(tmp_path)).build(ingested)
    assert "build" in result.stages
    assert result.stages["build"] >= 0


def test_non_finite_coordinates_are_marked_unrenderable(tmp_path):
    """A NaN point must survive into the output but be marked hilbert = -1.

    Asserted against concrete values, not against a second copy of the same
    logic: the byte-comparison test above proves two implementations agree,
    which cannot catch a bug present in both.
    """
    geoms = [Point(-118.24, 34.05), Point(float("nan"), float("nan")),
             Point(-122.42, 37.77)]
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array([to_wkb(g) for g in geoms], pa.binary()),
                  "name": pa.array(["la", "bad", "sf"])})
    src = tmp_path / "withnan.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), src)

    from co_geoparquet.io.geoparquet import read_geoparquet

    cfg = _config(tmp_path)
    pipe = FeaturePipeline(cfg)
    quantized = pipe._quantize_and_index(read_geoparquet(src))

    h = quantized.column("__cogp_hilbert").to_numpy()
    assert h[1] == -1, "the NaN point must be marked unrenderable"
    assert h[0] != -1 and h[2] != -1, "valid points must keep a real index"

    # the two valid rows must carry the independently-computed index
    x0, y0 = lonlat_to_xy(np.array([-118.24]), np.array([34.05]))
    assert h[0] == xy_to_hilbert(x0, y0)[0]

    assert quantized.num_rows == 3, "the bad row is kept, not dropped"
    assert quantized.column("name").to_pylist() == ["la", "bad", "sf"]


@pytest.mark.parametrize("streaming", [False, True])
def test_a_successful_build_leaves_no_ingest_intermediate(tmp_path, ingested, streaming):
    """A successful point build writes TWO files beside each other, and nothing else.

    `build_from_source` stages a quantized copy of the input at
    `<out_parquet>.ingested.parquet` for the builder to read, and used never to
    remove it — so every `co-geoparquet build` on a point input left a full second copy of
    its input beside the artifact (4.5 GB for the Overture US points build). Both
    point paths stage the same file, hence the parametrization.
    """
    out = tmp_path / "artifact"
    out.mkdir()
    cfg = FeatureConfig(out_parquet=out / "out.parquet",
                        out_manifest=out / "out.gpqm",
                        row_group_size=2_000, targets=TARGETS, streaming=streaming)
    FeaturePipeline(cfg).build(ingested)

    assert sorted(p.name for p in out.iterdir()) == ["out.gpqm", "out.parquet"]


def test_a_failed_build_keeps_the_ingest_intermediate(tmp_path, ingested, monkeypatch):
    """The removal is deliberately conditional on success.

    When the builder raises, the staged file is the one artifact of the run worth
    having: it is what the failing call read, so it can be handed straight back to
    `co_geoparquet.build.feature.build()` to reproduce the failure without re-quantizing.
    """
    from co_geoparquet.build import feature as _build_feature

    def boom(*a, **kw):
        raise RuntimeError("builder blew up")

    monkeypatch.setattr(_build_feature, "build", boom)

    out = tmp_path / "artifact"
    out.mkdir()
    # `streaming=False` so the monkeypatched in-memory builder is the one that runs.
    cfg = FeatureConfig(out_parquet=out / "out.parquet",
                        out_manifest=out / "out.gpqm",
                        row_group_size=2_000, targets=TARGETS, streaming=False)
    with pytest.raises(RuntimeError, match="builder blew up"):
        FeaturePipeline(cfg).build(ingested)

    assert (out / "out.parquet.ingested.parquet").exists()
