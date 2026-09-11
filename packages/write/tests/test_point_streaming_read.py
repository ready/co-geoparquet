"""The streaming point read.

`FeaturePipeline` had no streaming read: it decoded the whole file into a
`GeoSource` and quantized the table in one pass. These tests pin the batched
replacement against the one thing that must not change - the staging file's
contents - independently of how many batches it took to write.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import pytest
import shapely

import co_geoparquet
from co_geoparquet.io.reader import GeoParquetReader
from co_geoparquet.io.writer import (COGP_HILBERT, COGP_LAT, COGP_LON,
                                     COGP_X, COGP_Y)
from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline


def _equal_nan_safe(a, b):
    """`pa.Table.equals` treats NaN != NaN (IEEE-754, not a bug in either table),
    but this fixture deliberately carries a NaN coordinate, so a plain `.equals()`
    would fail even when the two tables are the byte-identical output this test
    means to pin. Compares schema/shape with `.equals()`, then each column with a
    NaN-aware elementwise check for float columns."""
    if a.schema != b.schema or a.num_rows != b.num_rows:
        return False
    for name in a.column_names:
        ca, cb = a.column(name).combine_chunks(), b.column(name).combine_chunks()
        if pa.types.is_floating(ca.type):
            same = pc.or_(pc.equal(ca, cb), pc.and_(pc.is_nan(ca), pc.is_nan(cb)))
            if not pc.all(pc.fill_null(same, False)).as_py():
                return False
        elif not ca.equals(cb):
            return False
    return True


@pytest.fixture
def points_src(tmp_path):
    lon = np.array([-122.0, -121.5, np.nan, -121.0])
    lat = np.array([37.0, 37.5, 38.0, np.nan])
    geoms = shapely.points(np.stack([lon, lat], axis=1))
    table = pa.table({"geometry": pa.array(shapely.to_wkb(geoms), type=pa.binary()),
                      "name": pa.array(["a", "b", "c", "d"])})
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "geometry_types": ["Point"]}}}
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    p = tmp_path / "points.parquet"
    pq.write_table(table, p)
    return p


def _staging(src, tmp_path, batch_rows):
    cfg = FeatureConfig(out_parquet=tmp_path / "out.parquet",
                        out_manifest=tmp_path / "out.gpqm")
    out = tmp_path / f"staging_{batch_rows}.parquet"
    with GeoParquetReader(src) as reader:
        FeaturePipeline(cfg)._write_staging(reader, "geometry", out, batch_rows=batch_rows)
    return pq.read_table(out)


def test_staging_carries_the_quantized_columns(points_src, tmp_path):
    t = _staging(points_src, tmp_path, batch_rows=1000)
    for col in (COGP_X, COGP_Y, COGP_HILBERT, COGP_LON, COGP_LAT):
        assert col in t.column_names
    assert "geometry" not in t.column_names
    assert "name" in t.column_names, "source attributes must survive"


def test_non_finite_rows_are_kept_and_marked_unrenderable(points_src, tmp_path):
    t = _staging(points_src, tmp_path, batch_rows=1000)
    assert t.num_rows == 4, "a NaN coordinate is kept as a row, never dropped"
    h = np.asarray(t.column(COGP_HILBERT))
    assert (h[:2] >= 0).all()
    assert (h[2:] == -1).all(), "non-finite rows carry hilbert = -1"


def test_batch_size_does_not_change_the_staging_contents(points_src, tmp_path):
    one = _staging(points_src, tmp_path, batch_rows=1000)
    many = _staging(points_src, tmp_path, batch_rows=1)
    assert _equal_nan_safe(one, many), "row-for-row identical regardless of batching"


def test_staging_drops_the_geo_metadata(points_src, tmp_path):
    """DuckDB's Parquet reader errors on a `geo` key naming a column the
    staging file no longer has."""
    t = _staging(points_src, tmp_path, batch_rows=1000)
    assert not (t.schema.metadata or {}), "schema metadata must be dropped"


@pytest.fixture
def empty_points_src(tmp_path):
    """A GeoParquet point file with zero rows - a valid schema, no features."""
    table = pa.table({"geometry": pa.array([], type=pa.binary()),
                      "name": pa.array([], type=pa.string())})
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "geometry_types": ["Point"]}}}
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    p = tmp_path / "empty.parquet"
    pq.write_table(table, p)
    return p


def test_empty_point_input_through_the_real_entry_point_raises_a_clean_error(
        empty_points_src, tmp_path):
    """`co_geoparquet.build()` on an empty point file must fail the way it did
    before the batched read: a `ValueError` naming the problem, not an
    `AttributeError` from GeoArrow trying to infer a type with no geometry to
    look at, and not a `FileNotFoundError` from `build_streaming` being handed
    a staging path `_write_staging` never created.

    This goes through the actual public entry point rather than
    `FeaturePipeline` directly, because that is exactly the path the two
    regressions this test guards against were found on:
    `GeoParquetReader.depth` (module-level `build()`'s pipeline dispatch) and
    `_write_staging`'s zero-batch case (inside `FeaturePipeline.build`) both
    sit between `co_geoparquet.build()` and the code the other tests in this
    file exercise directly.
    """
    # Not just "empty": that word alone also appears in the unrelated "every
    # geometry in the input is empty or null" message `_decode_wkb` raises for
    # an all-empty-geometry column, and in build_streaming's "input stream was
    # empty". Anchoring on `GeoParquetReader.depth`'s own wording pins WHICH of
    # the two regressions this test guards against actually fired.
    with pytest.raises(ValueError, match="geometry column 'geometry' is empty"):
        co_geoparquet.build(empty_points_src, tmp_path / "out.parquet",
                            tmp_path / "out.gpqm")


def test_staging_of_an_empty_source_is_a_valid_zero_row_parquet(
        empty_points_src, tmp_path):
    """`_write_staging` must still create `path` for a 0-row source, with the
    post-quantize schema and no `geo` metadata - so `build_streaming` reaches
    its own "input stream was empty" guard instead of failing on a missing
    file."""
    t = _staging(empty_points_src, tmp_path, batch_rows=1000)
    assert t.num_rows == 0
    for col in (COGP_X, COGP_Y, COGP_HILBERT, COGP_LON, COGP_LAT):
        assert col in t.column_names
    assert "geometry" not in t.column_names
    assert "name" in t.column_names
    assert not (t.schema.metadata or {}), "schema metadata must be dropped"
