"""Real data through both writers: 35,000 Los Angeles buildings, read back by GeoPandas
and DuckDB and compared with the source feature by feature.

`test_output_readers.py` covers every geometry type on synthetic input. This file runs
data nobody designed: an Overture-style export with no `geo` metadata (the geometry is a
plain `wkb` column), Polygons mixed with MultiPolygons, and a `bbox` struct column. The
writers promote the mix to MultiPolygon, so each source geometry is promoted the same way
before it is compared.

The source has no ID column, but no two features share a geometry, so a feature's
promoted WKB identifies it: each output row is matched to its source row by that key, and
its attributes are compared through the match.
"""
from pathlib import Path

import geopandas
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely
from co_geoparquet._writer import native_build

import co_geoparquet

SAMPLE = Path(__file__).parent / "data" / "buildings_la_sample.parquet"
ROW_GROUP_SIZE = 2000
ATTRIBUTES = ["class", "subtype", "height", "bbox"]


def _build_python(source, parquet, manifest, encoding):
    co_geoparquet.build(source, parquet, manifest, encoding=encoding,
                        row_group_size=ROW_GROUP_SIZE)


def _build_rust(source, parquet, manifest, encoding):
    native_build(source, parquet, manifest,
                 ["--encoding", encoding, "--row-group-size", str(ROW_GROUP_SIZE)])


WRITERS = {"python": _build_python, "rust": _build_rust}


def _promoted_wkb(geometries):
    """WKB of each geometry as the writers emit it: a Polygon becomes a one-part
    MultiPolygon."""
    geometries = np.asarray(geometries, dtype=object)
    polygons = shapely.get_type_id(geometries) == 3
    geometries[polygons] = [shapely.MultiPolygon([g]) for g in geometries[polygons]]
    return shapely.to_wkb(geometries)


@pytest.fixture(scope="module")
def source():
    """The source rows keyed by promoted geometry WKB."""
    table = pq.read_table(SAMPLE)
    keys = _promoted_wkb(shapely.from_wkb(table["wkb"].to_numpy(zero_copy_only=False)))
    assert len(set(keys)) == len(keys), "the sample's geometries no longer identify rows"
    rows = table.select(ATTRIBUTES).to_pylist()
    return {"table": table, "rows": dict(zip(keys, rows, strict=True))}


@pytest.fixture(scope="module", params=[(w, e) for w in WRITERS for e in ("geoarrow", "wkb")],
                ids=lambda p: "-".join(p))
def artifact(request, tmp_path_factory):
    writer, encoding = request.param
    tmp = tmp_path_factory.mktemp(f"la_{writer}_{encoding}")
    parquet = tmp / "la.parquet"
    WRITERS[writer](SAMPLE, parquet, tmp / "la.gpqm", encoding)
    return {"parquet": parquet, "encoding": encoding}


def _assert_matches_source(source, geometries, attributes):
    """Every source feature exactly once, its geometry valid and unchanged, its
    attributes equal."""
    geometries = np.asarray(geometries, dtype=object)
    assert len(geometries) == len(source["rows"])
    assert not shapely.is_missing(geometries).any()
    assert shapely.is_valid(geometries).all()
    keys = shapely.to_wkb(geometries)
    assert set(keys) == set(source["rows"]), "features lost, duplicated or changed"
    for key, row in zip(keys, attributes, strict=True):
        assert row == source["rows"][key]


def test_output_is_well_formed(artifact, source):
    file = pq.ParquetFile(artifact["parquet"])
    assert file.metadata.num_rows == source["table"].num_rows
    assert file.metadata.num_row_groups > 1
    table = file.read()
    table.validate(full=True)
    for name in ATTRIBUTES:
        assert table.schema.field(name).equals(source["table"].schema.field(name)), name


def test_geopandas_reads_back_the_source(artifact, source):
    gdf = geopandas.read_parquet(artifact["parquet"])
    _assert_matches_source(source, gdf.geometry.values,
                           pa.Table.from_pandas(gdf[ATTRIBUTES]).to_pylist())


def test_duckdb_reads_back_the_source(artifact, source):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    if artifact["encoding"] == "wkb":
        geometry = "geometry"
    else:
        try:
            con.execute("INSTALL duck_geoarrow FROM community; LOAD duck_geoarrow;")
        except Exception as exc:                          # network, or no build for this platform
            pytest.skip(f"duck_geoarrow unavailable: {exc}")
        con.execute("SET enable_geoparquet_conversion=false")
        geometry = "st_geomfromgeoarrow('multipolygon', geometry)"
    with con:
        table = con.execute(f"""
            SELECT ST_AsWKB(g) AS wkb, ST_IsValid(g) AS valid, class, subtype, height, bbox
            FROM (SELECT *, {geometry} AS g FROM read_parquet(?))
        """, [str(artifact["parquet"])]).to_arrow_table()
    assert all(table["valid"].to_pylist())
    _assert_matches_source(source, shapely.from_wkb(table["wkb"].to_pylist()),
                           table.select(ATTRIBUTES).to_pylist())
