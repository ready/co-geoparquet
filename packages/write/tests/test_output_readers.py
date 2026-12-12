"""Every writer's output, for every geometry type and encoding, is valid GeoParquet that
DuckDB and GeoPandas read back as the source geometry.

The matrix is writer (the Python pipeline and the native Rust build) x geometry type x
encoding. Each artifact is built from enough features to span several row groups and LOD
levels, then read by each tool and compared feature by feature against the source:
same names, exactly equal geometry, and valid geometry. A read that merely succeeds is not
a pass.

DuckDB's spatial extension decodes the WKB encoding. The GeoArrow encoding needs the
`duck_geoarrow` community extension; those cases skip when it cannot be installed.
"""
import json

import geopandas
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely
from shapely import LineString, MultiLineString, MultiPoint, MultiPolygon, Point, Polygon

import co_geoparquet
from co_geoparquet._writer import native_build

N_FEATURES = 120
ROW_GROUP_SIZE = 16


def _square(rng, cx, cy, size, hole):
    shell = [(cx, cy), (cx + size, cy), (cx + size, cy + size), (cx, cy + size), (cx, cy)]
    if not hole:
        return Polygon(shell)
    a, b = cx + size * 0.25, cx + size * 0.75
    c, d = cy + size * 0.25, cy + size * 0.75
    return Polygon(shell, [[(a, c), (a, d), (b, d), (b, c), (a, c)]])


def _walk(rng, x0, y0):
    k = int(rng.integers(2, 20))
    xs = x0 + np.cumsum(rng.normal(0, 10 ** rng.uniform(-4, -2), k))
    ys = y0 + np.cumsum(rng.normal(0, 10 ** rng.uniform(-4, -2), k))
    return LineString(np.stack([xs, ys], axis=1))


def _geometries(kind):
    """`N_FEATURES` valid geometries of one type, varied in size so LOD selection has
    something to rank, scattered over a city-sized extent."""
    rng = np.random.default_rng(sum(map(ord, kind)))
    out = []
    for i in range(N_FEATURES):
        x, y = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        size = 10 ** rng.uniform(-4.5, -2.5)
        if kind == "point":
            geometry = Point(x, y)
        elif kind == "multipoint":
            geometry = MultiPoint([(x + j * size, y - j * size)
                                   for j in range(int(rng.integers(1, 6)))])
        elif kind == "linestring":
            geometry = _walk(rng, x, y)
        elif kind == "multilinestring":
            geometry = MultiLineString([_walk(rng, x + j * 0.01, y)
                                        for j in range(int(rng.integers(1, 4)))])
        elif kind == "polygon":
            geometry = _square(rng, x, y, size, hole=i % 3 == 0)
        elif kind == "multipolygon":
            geometry = MultiPolygon([_square(rng, x + j * size * 2, y, size, hole=j == 0)
                                     for j in range(int(rng.integers(1, 4)))])
        else:
            raise ValueError(kind)
        assert geometry.is_valid, (kind, i)
        out.append(geometry)
    return out


def _source(path, geometries):
    """A plain GeoParquet 1.1 input: WKB geometry, `geo` metadata, one attribute."""
    geometry_type = geometries[0].geom_type
    wkb = pa.array(shapely.to_wkb(np.asarray(geometries, dtype=object)), type=pa.binary())
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "crs": None,
                                    "geometry_types": [geometry_type]}}}
    table = pa.table({"geometry": wkb, "name": [f"f{i}" for i in range(len(geometries))]})
    pq.write_table(table.replace_schema_metadata({b"geo": json.dumps(geo).encode()}), path)


def _build_python(source, parquet, manifest, encoding):
    co_geoparquet.build(source, parquet, manifest, encoding=encoding,
                        row_group_size=ROW_GROUP_SIZE, threads=1)


def _build_rust(source, parquet, manifest, encoding):
    native_build(source, parquet, manifest,
                 ["--encoding", encoding, "--row-group-size", str(ROW_GROUP_SIZE)])


WRITERS = {"python": _build_python, "rust": _build_rust}
KINDS = ["point", "multipoint", "linestring", "multilinestring", "polygon", "multipolygon"]
ENCODINGS = ["geoarrow", "wkb"]


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("sources")
    made = {}
    for kind in KINDS:
        geometries = _geometries(kind)
        _source(tmp / f"{kind}.parquet", geometries)
        made[kind] = (tmp / f"{kind}.parquet",
                      {f"f{i}": geometry for i, geometry in enumerate(geometries)})
    return made


@pytest.fixture(scope="module",
                params=[(w, k, e) for w in WRITERS for k in KINDS for e in ENCODINGS],
                ids=lambda p: "-".join(p))
def artifact(request, sources, tmp_path_factory):
    writer, kind, encoding = request.param
    source, expected = sources[kind]
    tmp = tmp_path_factory.mktemp(f"{writer}_{kind}_{encoding}")
    parquet, manifest = tmp / "out.parquet", tmp / "out.gpqm"
    WRITERS[writer](source, parquet, manifest, encoding)
    return {"parquet": parquet, "manifest": manifest, "kind": kind,
            "encoding": encoding, "expected": expected}


def _assert_same_features(expected, names, geometries):
    names = list(names)
    assert sorted(names) == sorted(expected), "features lost, duplicated or renamed"
    for name, geometry in zip(names, geometries, strict=True):
        assert geometry is not None, name
        assert shapely.is_valid(geometry), (name, shapely.is_valid_reason(geometry))
        assert shapely.equals_exact(geometry, expected[name], tolerance=0), name


def _geometry_type(kind):
    return {"point": "Point", "multipoint": "MultiPoint", "linestring": "LineString",
            "multilinestring": "MultiLineString", "polygon": "Polygon",
            "multipolygon": "MultiPolygon"}[kind]


def test_output_is_well_formed_geoparquet(artifact):
    """Parquet and Arrow validate the file, and its `geo` metadata names the encoding and
    geometry type actually written."""
    file = pq.ParquetFile(artifact["parquet"])
    assert file.metadata.num_rows == len(artifact["expected"])
    assert file.metadata.num_row_groups > 1
    file.read().validate(full=True)

    geo = json.loads(file.metadata.metadata[b"geo"])
    column = geo["columns"][geo["primary_column"]]
    assert geo["version"] == "1.1.0"
    want = artifact["kind"] if artifact["encoding"] == "geoarrow" else "WKB"
    assert column["encoding"] == want
    assert column["geometry_types"] == [_geometry_type(artifact["kind"])]
    assert artifact["manifest"].stat().st_size > 0


def test_geopandas_reads_back_the_source_geometry(artifact):
    gdf = geopandas.read_parquet(artifact["parquet"])
    assert gdf.geometry.name == "geometry"
    _assert_same_features(artifact["expected"], gdf["name"], gdf.geometry)


def _duckdb(*extensions):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    for ext in extensions:
        try:
            con.execute(f"INSTALL {ext} FROM community; LOAD {ext};")
        except Exception as exc:                          # network, or no build for this platform
            pytest.skip(f"{ext} unavailable: {exc}")
    return con


def test_duckdb_reads_back_the_source_geometry(artifact):
    if artifact["encoding"] == "wkb":
        con = _duckdb()
        geometry = "geometry"
    else:
        con = _duckdb("duck_geoarrow")
        con.execute("SET enable_geoparquet_conversion=false")
        geometry = f"st_geomfromgeoarrow('{artifact['kind']}', geometry)"
    with con:
        rows = con.execute(f"""
            SELECT name, ST_AsWKB(g), ST_IsValid(g)
            FROM (SELECT name, {geometry} AS g FROM read_parquet(?))
        """, [str(artifact["parquet"])]).fetchall()
    names, wkb, valid = zip(*rows, strict=True)
    assert all(valid), [n for n, v in zip(names, valid, strict=True) if not v]
    _assert_same_features(artifact["expected"], names, shapely.from_wkb(list(wkb)))
