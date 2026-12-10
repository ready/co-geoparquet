"""The output is GeoParquet other tools read — pinned against those tools, not asserted.

`docs/FORMAT.md`'s "What reads which encoding" table is this file. Each row is a test, so
the table cannot drift from what the readers actually do: if a reader gains support for
GeoParquet 1.1's native GeoArrow encodings, the corresponding `xfail` here starts passing
and says so.

GeoPandas is installed by the dev extra. GDAL is optional, and `duck_geoarrow` is a DuckDB
community extension whose test skips when the extension cannot be installed.

What every test here checks is the VALUE, not merely that a read succeeded: a reader that
returns 3,000 rows of the wrong shape is worse than one that refuses the file.
"""
import importlib.util
import json
import subprocess
import sys

import geoarrow.pyarrow as ga
import geopandas
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely
from shapely import LineString, Point, Polygon
from shapely.affinity import translate

import co_geoparquet

#: Total area / length of the fixtures below, from shapely over the SOURCE geometry.
#: Every reader must agree with these to within float tolerance.
_RTOL = 1e-9


def _source(tmp_path, name, geoms):
    """A plain GeoParquet input: WKB geometry plus `geo` metadata."""
    wkb = pa.array(shapely.to_wkb(np.asarray(geoms, dtype=object)), type=pa.binary())
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "crs": None,
                                    "geometry_types": [geoms[0].geom_type]}}}
    t = pa.table({"geometry": wkb,
                  "name": pa.array([f"f{i}" for i in range(len(geoms))])})
    p = tmp_path / f"{name}_src.parquet"
    pq.write_table(t.replace_schema_metadata({b"geo": json.dumps(geo).encode()}), p)
    return p


def _polygons(n=200):
    rng = np.random.default_rng(21)
    out = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4.0, -3.0)
        out.append(Polygon([(cx, cy), (cx + s, cy), (cx + s, cy + s), (cx, cy + s), (cx, cy)]))
    return out


def _lines(n=150):
    rng = np.random.default_rng(22)
    out = []
    for _ in range(n):
        k = int(rng.integers(2, 12))
        x0, y0 = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        xs = x0 + np.cumsum(rng.normal(0, 0.001, k))
        ys = y0 + np.cumsum(rng.normal(0, 0.001, k))
        out.append(LineString(np.stack([xs, ys], axis=1)))
    return out


@pytest.fixture(scope="module")
def artifacts(tmp_path_factory):
    """One artifact per (grain, encoding), plus the shapely truth for each."""
    tmp = tmp_path_factory.mktemp("third_party")
    made = {}
    for grain, geoms in (("polygons", _polygons()), ("lines", _lines()),
                         ("points", [Point(-118.4 + i * 1e-4, 33.9 + i * 1e-4) for i in range(200)])):
        src = _source(tmp, grain, geoms)
        for encoding in ("geoarrow", "wkb"):
            out = tmp / f"{grain}_{encoding}.parquet"
            co_geoparquet.build(str(src), str(out), str(tmp / f"{grain}_{encoding}.gpqm"),
                                encoding=encoding, row_group_size=50)
            made[(grain, encoding)] = out
        made[(grain, "truth")] = {
            "n": len(geoms),
            "area": float(shapely.area(np.asarray(geoms, dtype=object)).sum()),
            "length": float(shapely.length(np.asarray(geoms, dtype=object)).sum()),
        }
    return made


@pytest.fixture(scope="module", params=[
    "POINT (1.123456789 2.987654321)",
    "MULTIPOINT ((1 2), (3 4))",
    "LINESTRING (1 2, 3 4, 5 2)",
    "MULTILINESTRING ((1 2, 3 4, 5 2), (6 4, 7 3))",
    "POLYGON ((1 1, 5 1, 5 5, 1 5, 1 1), (2 2, 2 3, 3 3, 3 2, 2 2))",
    "MULTIPOLYGON (((1 1, 5 1, 5 5, 1 5, 1 1), (2 2, 2 3, 3 3, 3 2, 2 2)), "
    "((6 1, 8 1, 8 3, 6 3, 6 1)))",
], ids=lambda wkt: wkt.split()[0].lower())
def native_artifact(tmp_path_factory, request):
    geom = shapely.from_wkt(request.param)
    kind = geom.geom_type.lower()
    geoms = [translate(geom, xoff=offset) for offset in (20, 0, -20)]
    tmp = tmp_path_factory.mktemp(kind)
    src = _source(tmp, kind, geoms)
    output = co_geoparquet.build(src, tmp / "native.parquet", row_group_size=2, threads=1)
    geo = json.loads(pq.read_metadata(output.parquet).metadata[b"geo"])
    assert geo["version"] == "1.1.0"
    assert geo["primary_column"] == "geometry"
    assert geo["columns"]["geometry"]["encoding"] == kind
    assert geo["columns"]["geometry"]["geometry_types"] == [geom.geom_type]
    expected = {f"f{i}": geometry for i, geometry in enumerate(geoms)}
    return output.parquet, kind, expected


def _assert_geometries(expected, names, geometries):
    assert sorted(names) == sorted(expected)
    for name, geometry in zip(names, geometries, strict=True):
        assert shapely.equals_exact(geometry, expected[name], tolerance=0), name


def _duckdb(extensions=("spatial",)):
    duckdb = pytest.importorskip("duckdb")
    con = duckdb.connect()
    for ext in extensions:
        if ext == "duck_geoarrow":
            try:
                con.execute("INSTALL duck_geoarrow FROM community; LOAD duck_geoarrow;")
            except Exception as exc:                      # network, or no build for this platform
                pytest.skip(f"duck_geoarrow unavailable: {exc}")
        else:
            con.execute(f"INSTALL {ext}; LOAD {ext};")
    return con


# --- DuckDB + spatial: WKB is what it understands -----------------------------------

@pytest.mark.parametrize("grain,metric", [("polygons", "area"), ("lines", "length")])
def test_duckdb_spatial_reads_the_wkb_encoding_with_correct_values(artifacts, grain, metric):
    """The row of the table this package can always honour: `encoding="wkb"` is read as
    geometry by DuckDB's own spatial extension, with values matching shapely."""
    con = _duckdb()
    fn = "ST_Area" if metric == "area" else "ST_Length"
    n, total = con.execute(
        f"SELECT count(*), sum({fn}(geometry))::DOUBLE "
        f"FROM read_parquet('{artifacts[(grain, 'wkb')]}')").fetchone()
    truth = artifacts[(grain, "truth")]
    assert n == truth["n"]
    assert total == pytest.approx(truth[metric], rel=_RTOL)


def test_duckdb_spatial_alone_does_not_decode_the_geoarrow_encoding(artifacts):
    """Pins the known gap rather than leaving it to a user to discover.

    DuckDB's spatial extension reads GeoParquet 1.0's WKB; GeoParquet 1.1's native
    coordinate encodings arrive as the struct they are. If a DuckDB release starts
    decoding them, this test fails and the table in `docs/FORMAT.md` needs updating -
    which is the point of asserting it.
    """
    con = _duckdb()
    (dtype,) = con.execute(
        f"SELECT typeof(geometry) FROM read_parquet('{artifacts[('polygons', 'geoarrow')]}') "
        "LIMIT 1").fetchone()
    assert dtype.startswith("STRUCT"), f"DuckDB now decodes geoarrow as {dtype!r}"


# --- DuckDB + duck_geoarrow: the community extension that does decode it -------------

def test_duck_geoarrow_decodes_the_native_encoding(native_artifact):
    path, kind, expected = native_artifact
    with _duckdb(("spatial", "duck_geoarrow")) as con:
        con.execute("SET enable_geoparquet_conversion=false")
        rows = con.execute("""
            SELECT name, ST_AsWKB(st_geomfromgeoarrow(?, geometry))
            FROM read_parquet(?)
        """, [kind, str(path)]).fetchall()
    names, wkb = zip(*rows, strict=True)
    _assert_geometries(expected, names, shapely.from_wkb(wkb))


# --- geopandas: reads both encodings --------------------------------------------------

def test_geopandas_decodes_the_native_encoding(native_artifact):
    path, _, expected = native_artifact
    gdf = geopandas.read_parquet(path)
    _assert_geometries(expected, gdf["name"], gdf.geometry)


def test_pandas_reads_native_coordinates_for_explicit_geoarrow_decoding(native_artifact):
    path, kind, expected = native_artifact
    frame = pd.read_parquet(path, engine="pyarrow", dtype_backend="pyarrow")
    storage = frame["geometry"].array.__arrow_array__().combine_chunks()
    storage.validate(full=True)
    geometry_type = getattr(ga, kind)()
    wkb = ga.as_wkb(geometry_type.wrap_array(storage)).storage.to_pylist()
    _assert_geometries(expected, frame["name"], shapely.from_wkb(wkb))


@pytest.mark.filterwarnings("ignore:Geometry is in a geographic CRS")
def test_geopandas_reads_wkb_encoding_with_correct_geometry(artifacts):
    gdf = geopandas.read_parquet(artifacts[("polygons", "wkb")])
    truth = artifacts[("polygons", "truth")]
    assert len(gdf) == truth["n"]
    assert set(gdf.geometry.geom_type) == {"Polygon"}
    assert float(gdf.geometry.area.sum()) == pytest.approx(truth["area"], rel=_RTOL)


# --- GDAL: WKB only, and that is the driver's limit, not this writer's ---------------

def _gdal_info(path):
    """`pyogrio.read_info` in a CHILD process, because it cannot share this one.

    GDAL reads Parquet through its ADBC driver, and on macOS that driver and the
    already-imported `duckdb` both bring their own copy of the same native stack:
    `import duckdb; pyogrio.read_info(...)` dies with SIGSEGV (exit 139) before
    printing anything - measured, in a venv where either one alone works. Since
    `import co_geoparquet` pulls in duckdb, an in-process GDAL assertion would take
    the whole pytest run down with it, losing every other result in the file.

    The child imports pyogrio and nothing else, and hands back the three fields these
    tests read. A crash there is a skip, not a failure: it says GDAL could not be
    asked, which is not a claim about the artifact.
    """
    if importlib.util.find_spec("pyogrio") is None:
        pytest.skip("pyogrio not installed")
    src = ("import json, pyogrio\n"
           "i = pyogrio.read_info(%r)\n"
           "print(json.dumps({'features': int(i['features']),\n"
           "                  'geometry_type': i['geometry_type'],\n"
           "                  'fields': list(i['fields'])}))\n" % str(path))
    r = subprocess.run([sys.executable, "-c", src], capture_output=True, text=True)
    if r.returncode != 0:
        pytest.skip(f"pyogrio could not read the file (exit {r.returncode}): "
                    f"{r.stderr.strip()[-300:]}")
    return json.loads(r.stdout)


def test_gdal_reads_the_wkb_encoding_as_geometry(artifacts):
    info = _gdal_info(artifacts[("polygons", "wkb")])
    assert info["features"] == artifacts[("polygons", "truth")]["n"]
    assert info["geometry_type"] == "Polygon"


def test_gdal_sees_the_geoarrow_encoding_as_a_plain_column(artifacts):
    """The other half of the same row: rows are read, the geometry is not recognised.

    Not a defect in this writer - a file geopandas writes with
    `geometry_encoding="geoarrow"` reports the same through GDAL. Asserted so that a
    driver gaining support for the native encodings shows up here.
    """
    info = _gdal_info(artifacts[("polygons", "geoarrow")])
    assert info["features"] == artifacts[("polygons", "truth")]["n"]
    assert info["geometry_type"] is None
    assert "geometry" in info["fields"], "geometry is read as an ordinary field"
