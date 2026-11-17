"""The quantized point rows `DensityBuilder` reads: `PointSource`, a GeoParquet point
file quantized by DuckDB as it is read, with nothing written. These tests pin the one
thing that must not change - those rows.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import pytest
import shapely

import co_geoparquet
from co_geoparquet.io.writer import (COGP_HILBERT, COGP_LAT, COGP_LON,
                                     COGP_X, COGP_Y)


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


def _staging(src, tmp_path=None, tag=None):
    """The rows `PointSource` yields for `src`, in source order, without `_pos`/`_ok`."""
    from co_geoparquet import lod
    from co_geoparquet.build.density_builder import PointSource
    from co_geoparquet.io.duckdb import connect
    con = lod.prepare(connect(spatial=True))
    t = con.sql(PointSource(str(src), "geometry").sql() + " ORDER BY _pos").to_arrow_table()
    return t.drop_columns(["_pos", "_ok"])


def test_staging_carries_the_quantized_columns(points_src, tmp_path):
    t = _staging(points_src, tmp_path)
    for col in (COGP_X, COGP_Y, COGP_HILBERT, COGP_LON, COGP_LAT):
        assert col in t.column_names
    assert "geometry" not in t.column_names
    assert "name" in t.column_names, "source attributes must survive"


def test_non_finite_rows_are_kept_and_marked_unrenderable(points_src, tmp_path):
    t = _staging(points_src, tmp_path)
    assert t.num_rows == 4, "a NaN coordinate is kept as a row, never dropped"
    h = np.asarray(t.column(COGP_HILBERT))
    assert (h[:2] >= 0).all()
    assert (h[2:] == -1).all(), "non-finite rows carry hilbert = -1"


def test_staging_is_reproducible(points_src, tmp_path):
    one = _staging(points_src, tmp_path, "one")
    two = _staging(points_src, tmp_path, "two")
    assert _equal_nan_safe(one, two), "row-for-row identical from one run to the next"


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
    look at, and not a `FileNotFoundError` from `DensityBuilder` being handed
    a staging file that was never written (when there was one).

    This goes through the actual public entry point rather than
    `FeaturePipeline` directly, because that is exactly the path the two
    regressions this test guards against were found on:
    `GeoParquetReader.depth` (module-level `build()`'s pipeline dispatch) and
    the old staging step's zero-batch case (inside `FeaturePipeline.build`) both
    sit between `co_geoparquet.build()` and the code the other tests in this
    file exercise directly.
    """
    # Not just "empty": that word alone also appears in the unrelated "every
    # geometry in the input is empty or null" message `_decode_wkb` raises for
    # an all-empty-geometry column, and in DensityBuilder's "input stream was
    # empty". Anchoring on `GeoParquetReader.depth`'s own wording pins WHICH of
    # the two regressions this test guards against actually fired.
    with pytest.raises(ValueError, match="geometry column 'geometry' is empty"):
        co_geoparquet.build(empty_points_src, tmp_path / "out.parquet",
                            tmp_path / "out.gpqm")


def test_staging_of_an_empty_source_is_a_valid_zero_row_parquet(
        empty_points_src, tmp_path):
    """A 0-row source still has the quantized schema, so `DensityBuilder` reaches its
    own "input stream was empty" guard."""
    t = _staging(empty_points_src, tmp_path)
    assert t.num_rows == 0
    for col in (COGP_X, COGP_Y, COGP_HILBERT, COGP_LON, COGP_LAT):
        assert col in t.column_names
    assert "geometry" not in t.column_names
    assert "name" in t.column_names
