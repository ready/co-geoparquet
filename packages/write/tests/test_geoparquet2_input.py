"""GeoParquet 2.0 input: geometry stored with the Parquet GEOMETRY / GEOGRAPHY logical type.

GeoParquet 2.0 moves the geometry onto Parquet's own geospatial types: the column is a
`BYTE_ARRAY` annotated GEOMETRY or GEOGRAPHY, its CRS (and, for GEOGRAPHY, its edge
algorithm) lives on that annotation, and `geo` metadata is optional - a 2.0 reader must
accept a file that has none. DuckDB reads such a column as its GEOMETRY type, not as WKB.

Every form a producer writes today is built here and run through both writers:

    logical   GEOMETRY type, no `geo` metadata          (pyarrow, DuckDB GEOPARQUET_VERSION 'NONE')
    v2        GEOMETRY type + GeoParquet 2.0 `geo`       (DuckDB 'V2')
    both      GEOMETRY type + GeoParquet 1.0 `geo`       (DuckDB 'BOTH')

and the output is read back by GeoPandas and compared with the source. A CRS declared
only on the logical type must be checked like a `geo` one: a projected CRS is refused,
not written out under the default CRS84.
"""
import json

import geoarrow.pyarrow as ga
import geopandas
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pyproj
import pytest
import shapely
from shapely.affinity import translate

import co_geoparquet
from co_geoparquet._writer import native_build


def _build_python(source, parquet, encoding="wkb"):
    co_geoparquet.build(source, parquet, encoding=encoding, row_group_size=8, threads=1)


def _build_rust(source, parquet, encoding="wkb"):
    native_build(source, parquet, parquet.with_suffix(".gpqm"),
                 ["--encoding", encoding, "--row-group-size", "8"])


WRITERS = {"python": _build_python, "rust": _build_rust}

SHAPES = {
    "point": "POINT (-118.25 34.05)",
    "multipoint": "MULTIPOINT ((-118.25 34.05), (-118.24 34.06))",
    "linestring": "LINESTRING (-118.25 34.05, -118.24 34.06, -118.23 34.05)",
    "multilinestring": "MULTILINESTRING ((-118.25 34.05, -118.24 34.06), (-118.2 34, -118.19 34.01))",
    "polygon": "POLYGON ((-118.25 34.05, -118.24 34.05, -118.24 34.06, -118.25 34.06, "
               "-118.25 34.05))",
    "multipolygon": "MULTIPOLYGON (((-118.25 34.05, -118.24 34.05, -118.24 34.06, "
                    "-118.25 34.05)), ((-118.2 34, -118.19 34, -118.19 34.01, -118.2 34)))",
}


def _geometries(kind, n=40):
    base = shapely.from_wkt(SHAPES[kind])
    return [translate(base, xoff=i * 0.01, yoff=(i % 5) * 0.01) for i in range(n)]


def _write_logical(path, geometries, geometry_type=None):
    """GEOMETRY logical type, no `geo` metadata: pyarrow's default for geoarrow.wkb."""
    geometry_type = geometry_type or ga.wkb()
    wkb = pa.array(shapely.to_wkb(np.asarray(geometries, dtype=object)), pa.binary())
    table = pa.table({"geometry": geometry_type.wrap_array(wkb),
                      "name": [f"f{i}" for i in range(len(geometries))]})
    pq.write_table(table, path)
    assert json.loads(pq.ParquetFile(path).schema.column(0).logical_type.to_json())["Type"] \
        in ("Geometry", "Geography")


def _write_duckdb(path, logical_source, version):
    duckdb = pytest.importorskip("duckdb")
    with duckdb.connect() as con:
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute(f"COPY (SELECT * FROM read_parquet('{logical_source}')) TO '{path}' "
                    f"(FORMAT parquet, GEOPARQUET_VERSION '{version}')")


@pytest.fixture(scope="module", params=list(SHAPES))
def sources(request, tmp_path_factory):
    """The three input forms of one geometry type, and the source geometry by name."""
    kind = request.param
    tmp = tmp_path_factory.mktemp(f"gp2_{kind}")
    geometries = _geometries(kind)
    logical = tmp / "logical.parquet"
    _write_logical(logical, geometries)
    forms = {"logical": logical}
    for form, version in (("v2", "V2"), ("both", "BOTH")):
        forms[form] = tmp / f"{form}.parquet"
        _write_duckdb(forms[form], logical, version)
    assert json.loads(pq.read_metadata(forms["v2"]).metadata[b"geo"])["version"] == "2.0.0"
    expected = {f"f{i}": g for i, g in enumerate(geometries)}
    return kind, forms, expected


@pytest.mark.parametrize("form", ["logical", "v2", "both"])
@pytest.mark.parametrize("encoding", ["geoarrow", "wkb"])
@pytest.mark.parametrize("writer", list(WRITERS))
def test_geoparquet2_input_round_trips(sources, form, encoding, writer, tmp_path):
    kind, forms, expected = sources
    out = tmp_path / "out.parquet"
    WRITERS[writer](forms[form], out, encoding)

    geo = json.loads(pq.read_metadata(out).metadata[b"geo"])
    column = geo["columns"]["geometry"]
    assert column["encoding"] == (kind if encoding == "geoarrow" else "WKB")
    assert "crs" not in column or column["crs"] is None or "4326" in json.dumps(column["crs"])

    gdf = geopandas.read_parquet(out)
    assert gdf.crs is not None and gdf.crs.equals("OGC:CRS84")
    assert sorted(gdf["name"]) == sorted(expected)
    for name, geometry in zip(gdf["name"], gdf.geometry, strict=True):
        assert geometry.is_valid, name
        assert shapely.equals_exact(geometry, expected[name], tolerance=0), name


# --- a CRS that lives only on the logical type ---------------------------------------------

def _logical_with_crs(path, crs):
    _write_logical(path, _geometries("point"), ga.wkb().with_crs(crs))


@pytest.mark.parametrize("writer", list(WRITERS))
@pytest.mark.parametrize("crs", ["EPSG:3857", pyproj.CRS("EPSG:3857").to_json()],
                         ids=["string", "projjson"])
def test_projected_crs_on_the_logical_type_is_refused(writer, crs, tmp_path):
    """No `geo` metadata, EPSG:3857 on the GEOMETRY type: refused like a `geo` CRS. Before,
    the writers ignored the logical type and labelled projected metres as lon/lat."""
    src = tmp_path / "src.parquet"
    _logical_with_crs(src, crs)
    assert json.loads(pq.ParquetFile(src).schema.column(0).logical_type.to_json()).get("crs")
    with pytest.raises((ValueError, RuntimeError), match="CRS .* is not supported"):
        WRITERS[writer](src, tmp_path / "out.parquet")


@pytest.mark.parametrize("writer", list(WRITERS))
def test_lonlat_projjson_on_the_logical_type_is_accepted(writer, tmp_path):
    src = tmp_path / "src.parquet"
    _logical_with_crs(src, pyproj.CRS("EPSG:4326").to_json())
    out = tmp_path / "out.parquet"
    WRITERS[writer](src, out)
    assert len(geopandas.read_parquet(out)) == 40


# --- GEOGRAPHY: spherical edges ---------------------------------------------------------------

@pytest.mark.parametrize("writer", list(WRITERS))
def test_geography_edges_are_carried_into_geo_metadata(writer, tmp_path):
    """A GEOGRAPHY column's edges are spherical. The output's coordinates are the source's,
    so it keeps that meaning by declaring `edges: "spherical"` in its `geo` metadata."""
    src = tmp_path / "src.parquet"
    _write_logical(src, _geometries("linestring"), ga.wkb().with_edge_type(ga.EdgeType.SPHERICAL))
    assert json.loads(pq.ParquetFile(src).schema.column(0).logical_type.to_json())["Type"] \
        == "Geography"
    out = tmp_path / "out.parquet"
    WRITERS[writer](src, out)
    geo = json.loads(pq.read_metadata(out).metadata[b"geo"])
    assert geo["columns"]["geometry"]["edges"] == "spherical"
