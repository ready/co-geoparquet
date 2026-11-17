"""`GeoParquetReader`: one open file, one connection, one CRS check.

The read side was five free functions that each took a path and each re-opened
the file. Measured on one streaming line/polygon build: the footer read four
times, the geometry column resolved three times, four DuckDB connections
opened. These tests pin that it is now one of each, and that CRS validation
runs from the footer metadata in `__init__` - before any row data is read -
so it covers every build, not just the ones that happen to decode geometry.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely
from shapely import Point, Polygon

from co_geoparquet.io.reader import GeoParquetReader


def _src(path, geoms, crs=None, column="geometry"):
    geo = {"version": "1.1.0", "primary_column": column,
           "columns": {column: {"encoding": "WKB", "geometry_types": []}}}
    if crs is not None:
        geo["columns"][column]["crs"] = crs
    wkb = pa.array(shapely.to_wkb(np.asarray(geoms, dtype=object)), type=pa.binary())
    table = pa.table({column: wkb, "cls": pa.array(list(range(len(geoms))))})
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    pq.write_table(table, path)
    return path


TRI = Polygon([(0, 0), (1, 0), (1, 1), (0, 0)])


@pytest.fixture
def polygons(tmp_path):
    return _src(tmp_path / "polys.parquet", [TRI, TRI, TRI])


def test_resolves_the_geometry_column_from_the_footer(polygons):
    with GeoParquetReader(polygons) as r:
        assert r.geometry_column == "geometry"


def test_an_explicit_column_must_exist(polygons):
    with pytest.raises(ValueError, match="not found"):
        GeoParquetReader(polygons, geometry_column="nope")


def test_depth_discriminates_the_row_grain(tmp_path):
    pts = _src(tmp_path / "pts.parquet", [Point(0, 0), Point(1, 1)])
    with GeoParquetReader(pts) as r:
        assert r.depth == 0
    with GeoParquetReader(_src(tmp_path / "p.parquet", [TRI])) as r:
        assert r.depth == 2


def test_a_projected_crs_is_rejected_at_construction(tmp_path):
    """The streaming path never validated CRS: only the whole-file decode did.
    Validating in __init__ is what closes that gap for every path."""
    p = _src(tmp_path / "merc.parquet", [TRI], crs="EPSG:3857")
    with pytest.raises(ValueError, match="not supported"):
        GeoParquetReader(p)


def test_a_projected_crs_is_rejected_through_co_geoparquet_build(tmp_path):
    """`GeoParquetReader.__init__` validates CRS, but until `co_geoparquet.build()`
    constructs one for every input, the gap is open at the public API: a Web
    Mercator (EPSG:3857) file would build successfully, silently quantizing
    projected coordinates into garbage. Point (depth 0, PointPipeline) and
    polygon (depth 2, GeometryPipeline) inputs take different branches of
    `build()`, so both must reject."""
    import co_geoparquet

    poly_src = _src(tmp_path / "poly_merc.parquet", [TRI] * 4, crs="EPSG:3857")
    with pytest.raises(ValueError, match="not supported"):
        co_geoparquet.build(str(poly_src), str(tmp_path / "poly_out.parquet"),
                            str(tmp_path / "poly_out.gpqm"))

    pt_src = _src(tmp_path / "pt_merc.parquet", [Point(0, 0)] * 4, crs="EPSG:3857")
    with pytest.raises(ValueError, match="not supported"):
        co_geoparquet.build(str(pt_src), str(tmp_path / "pt_out.parquet"),
                            str(tmp_path / "pt_out.gpqm"))


@pytest.mark.parametrize("crs", [None, "OGC:CRS84", "EPSG:4326"])
def test_lonlat_is_accepted(tmp_path, crs):
    p = _src(tmp_path / f"ok_{crs}.parquet", [TRI], crs=crs)
    with GeoParquetReader(p) as r:
        assert r.geometry_column == "geometry"


def test_an_unused_reader_never_opens_a_connection(polygons):
    """Resolving the column and the schema is a footer read and nothing more."""
    with GeoParquetReader(polygons) as r:
        assert r.geometry_column == "geometry"
        assert r._con is None


def test_depth_never_opens_a_connection(tmp_path):
    """`depth` used to route through a DuckDB `LIMIT 1` query, which meant
    every point build (`pipeline.build()` calls `depth` before picking a
    pipeline) newly required the `spatial` extension to be installable, for a
    query that called no ST_* function. `depth` now answers itself from the
    `ParquetFile` already open in `__init__` - no DuckDB connection at all."""
    pts = _src(tmp_path / "pts_only.parquet", [Point(0, 0), Point(1, 1)])
    with GeoParquetReader(pts) as r:
        assert r.depth == 0
        assert r._con is None, "depth must not open a DuckDB connection"


def test_repeated_scans_reuse_one_connection(polygons):
    with GeoParquetReader(polygons) as r:
        r.sidecar(selector="area")
        first = r._con
        r.sidecar(selector="area")
        _ = r.depth
        assert r._con is first, "each scan must not open its own connection"


def test_sidecar_is_one_row_per_feature_in_source_order(polygons):
    with GeoParquetReader(polygons) as r:
        t = r.sidecar(selector="area")
    assert t.num_rows == 3
    assert t.column("feature_index").to_pylist() == [0, 1, 2]


def test_reader_opens_the_parquet_footer_only_once(polygons, monkeypatch):
    """`__init__` builds a `pq.ParquetFile` for `schema`; `depth` and `batches()`
    used to each build another, discarding it after one use. They now reuse
    `self._pf`, so the footer is read once for the reader's whole lifetime,
    however many times `depth`/`batches()` are called."""
    import co_geoparquet.io.reader as mod

    calls = []
    real_pf = pq.ParquetFile

    def spy(*a, **kw):
        calls.append((a, kw))
        return real_pf(*a, **kw)

    monkeypatch.setattr(mod.pq, "ParquetFile", spy)

    with GeoParquetReader(polygons) as r:
        _ = r.schema
        _ = r.depth
        list(r.batches(batch_rows=1))
        list(r.batches(batch_rows=1))

    assert len(calls) == 1, f"opened the Parquet footer {len(calls)} times, expected 1"


def test_batches_cover_every_row(polygons):
    with GeoParquetReader(polygons) as r:
        rows = sum(b.num_rows for b in r.batches(batch_rows=2))
    assert rows == 3


def test_batches_respects_batch_rows(polygons):
    """`batch_rows` is the documented workaround for the >2GB DuckDB/Arrow
    overflow (see docs), so the actual batch SHAPES must be pinned, not just
    the total row count: mutating `batches()` to ignore `batch_rows` (e.g.
    hardcoding `batch_size=10**9`, one batch for any real input) still sums
    to the right row count and would leave a row-count-only assertion green."""
    with GeoParquetReader(polygons) as r:
        assert [b.num_rows for b in r.batches(batch_rows=2)] == [2, 1]


def test_close_releases_the_connection(polygons):
    r = GeoParquetReader(polygons)
    r.sidecar(selector="area")
    assert r._con is not None
    r.close()
    assert r._con is None


def test_a_whole_build_opens_one_connection(tmp_path, monkeypatch):
    """Four footer reads and four DuckDB connections per streaming build was
    the thing the reader exists to fix. `build/geometry_builder.py` still opens
    its own two - a documented follow-up - so this pins the read side only,
    through a REAL `co_geoparquet.build()` rather than the reader in
    isolation: that is also what lets it pin the connection's parameters, not
    just its count - the reader must honour the caller's threads/memory_limit
    rather than silently falling back to its own hardcoded defaults."""
    import co_geoparquet
    import co_geoparquet.io.reader as mod

    calls = []
    real = mod._connect

    def spy(**kw):
        calls.append(kw)
        return real(**kw)

    monkeypatch.setattr(mod, "_connect", spy)

    p = _src(tmp_path / "polys.parquet", [TRI] * 4)
    co_geoparquet.build(str(p), str(tmp_path / "out.parquet"), str(tmp_path / "out.gpqm"),
                        threads=3, memory_limit="2GB")

    assert len(calls) == 1, f"opened {len(calls)} connections, expected 1"
    assert calls[0]["threads"] == 3, "the reader ignored the caller's threads"
    assert calls[0]["memory_limit"] == "2GB", "the reader ignored the caller's memory_limit"
