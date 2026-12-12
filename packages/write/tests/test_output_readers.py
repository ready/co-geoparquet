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
import pyarrow.compute  # noqa: F401  (pa.compute)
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


#: The source's GeoParquet column metadata, beyond what the writer itself decides
#: (`encoding`, `geometry_types`, `bbox`). Everything here must reach the output unchanged,
#: including keys no GeoParquet version defines yet: the writer passes them through rather
#: than knowing them, so a spec revision needs no writer change.
SOURCE_COLUMN_META = {
    "crs": None,                              # filled with EPSG:4326 PROJJSON below
    "edges": "planar",
    "orientation": "counterclockwise",
    "epoch": 2021.5,
    "covering": {"bbox": {"xmin": ["bbox", "xmin"], "ymin": ["bbox", "ymin"],
                          "xmax": ["bbox", "xmax"], "ymax": ["bbox", "ymax"]}},
    "x-future-column-field": {"nested": [1, 2, 3]},
}
SOURCE_FILE_META = {"x-future-file-field": "kept"}
SOURCE_SCHEMA_META = {b"x-custom": b"kept as written"}


def _crs():
    import pyproj
    return pyproj.CRS.from_epsg(4326).to_json_dict()


def _attributes(geometries):
    """Typed attribute columns, with nulls, that must reach the output unchanged."""
    n = len(geometries)
    nulls = [i % 7 == 0 for i in range(n)]
    bounds = shapely.bounds(np.asarray(geometries, dtype=object))
    return {
        "name": pa.array([f"f{i}" for i in range(n)]),
        "i32": pa.array([None if z else i for i, z in enumerate(nulls)], pa.int32()),
        "i64": pa.array([i * 10**12 for i in range(n)], pa.int64()),
        "f64": pa.array([None if z else i / 3 for i, z in enumerate(nulls)], pa.float64()),
        "label": pa.array([None if z else f"label {i % 5}" for i, z in enumerate(nulls)]),
        "flag": pa.array([i % 2 == 0 for i in range(n)], pa.bool_()),
        "seen": pa.array([None if z else 1_600_000_000_000_000 + i
                          for i, z in enumerate(nulls)], pa.timestamp("us", tz="UTC")),
        "day": pa.array([18000 + i for i in range(n)], pa.date32()),
        "tags": pa.array([None if z else [i, i + 1] for i, z in enumerate(nulls)],
                         pa.list_(pa.int16())),
        "props": pa.array([{"a": i, "b": str(i)} for i in range(n)],
                          pa.struct([("a", pa.int64()), ("b", pa.string())])),
        "kind": pa.array([["x", "y", "z"][i % 3] for i in range(n)]).dictionary_encode(),
        "bbox": pa.StructArray.from_arrays(
            [pa.array(bounds[:, j], pa.float64()) for j in range(4)],
            names=["xmin", "ymin", "xmax", "ymax"]),
    }


def _source(path, geometries):
    """A GeoParquet 1.1 input: WKB geometry, full `geo` metadata, typed attributes."""
    geometry_type = geometries[0].geom_type
    wkb = pa.array(shapely.to_wkb(np.asarray(geometries, dtype=object)), type=pa.binary())
    column = {"encoding": "WKB", "geometry_types": [geometry_type],
              **SOURCE_COLUMN_META, "crs": _crs()}
    geo = {"version": "1.1.0", "primary_column": "geometry", **SOURCE_FILE_META,
           "columns": {"geometry": column}}
    table = pa.table({"geometry": wkb, **_attributes(geometries)})
    schema = table.schema.set(
        table.schema.get_field_index("label"),
        table.schema.field("label").with_metadata({b"description": b"field metadata"}))
    table = table.cast(schema)
    pq.write_table(table.replace_schema_metadata(
        {b"geo": json.dumps(geo).encode(), **SOURCE_SCHEMA_META}), path)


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
    return {"parquet": parquet, "manifest": manifest, "kind": kind, "source": source,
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


def test_source_geo_metadata_is_carried_through(artifact):
    """Only the fields the writer decides (`version`, `encoding`, `geometry_types`, `bbox`)
    differ from the source; every other `geo` field, known or not, is copied as is."""
    owned = {"encoding", "geometry_types", "bbox"}
    source = json.loads(pq.read_schema(artifact["source"]).metadata[b"geo"])
    output = json.loads(pq.read_schema(artifact["parquet"]).metadata[b"geo"])
    assert {k: v for k, v in output.items() if k not in ("version", "columns")} == \
        {k: v for k, v in source.items() if k not in ("version", "columns")}
    src_col = source["columns"]["geometry"]
    out_col = output["columns"]["geometry"]
    assert {k: v for k, v in out_col.items() if k not in owned} == \
        {k: v for k, v in src_col.items() if k not in owned}


def test_source_file_metadata_is_carried_through(artifact):
    metadata = pq.read_schema(artifact["parquet"]).metadata
    for key, value in SOURCE_SCHEMA_META.items():
        assert metadata.get(key) == value, key


def test_attributes_are_unchanged(artifact):
    """Every source column other than the geometry reaches the output with the same Arrow
    type, field metadata and values, feature for feature."""
    source = pq.read_table(artifact["source"]).drop_columns(["geometry"])
    output = pq.read_table(artifact["parquet"]).select(source.column_names)
    for field in source.schema:
        assert output.schema.field(field.name).equals(field, check_metadata=True), field.name
    # Values compared decoded: a dictionary's own layout (which values, in what order) is
    # an encoding detail no reader sees; its type is already checked above.
    source, output = _decoded(source.sort_by("name")), _decoded(output.sort_by("name"))
    for name in source.column_names:
        assert output[name].equals(source[name]), f"{name} values differ"


def _decoded(table):
    return table.cast(pa.schema(
        [f.with_type(f.type.value_type) if pa.types.is_dictionary(f.type) else f
         for f in table.schema]))


def test_geopandas_reads_back_the_source_geometry(artifact):
    gdf = geopandas.read_parquet(artifact["parquet"])
    assert gdf.geometry.name == "geometry"
    assert gdf.crs is not None and gdf.crs.equals("EPSG:4326")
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
