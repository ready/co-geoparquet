"""The native Rust build and the Python pipeline write the same artifact.

Both writers build each input with the same options; the Parquet files must be
byte-identical and the manifests equivalent (`support.manifest_compare`, which ignores
only the `parquet` filename each records). Byte identity covers everything a reader
sees: which features each LOD level holds, the Hilbert order, the row-group cut, the
column layout, the `geo` and file metadata, and the footer the manifest embeds.

This is what lets `co_geoparquet.build` move onto the native writer: as long as these
pass, switching changes no artifact. A new option or selector belongs in `CASES`.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely
from support.manifest_compare import compare_manifests

import co_geoparquet
from co_geoparquet._writer import native_build

CLASSES = ["road", "path", "rail", "river"]


def _walk(rng, x0, y0, step):
    k = int(rng.integers(2, 30))
    xs = x0 + np.cumsum(rng.normal(0, step, k))
    ys = y0 + np.cumsum(rng.normal(0, step, k))
    return shapely.LineString(np.stack([xs, ys], axis=1))


def _geometries(kind, n):
    rng = np.random.default_rng(sum(map(ord, kind)))
    x = rng.uniform(-122.0, -121.0, n)
    y = rng.uniform(37.0, 38.0, n)
    size = 10 ** rng.uniform(-4, -2, n)
    if kind == "points":
        return list(shapely.points(np.stack([x, y], axis=1)))
    if kind == "polygons":
        return [shapely.box(a, b, a + s, b + s) for a, b, s in zip(x, y, size, strict=True)]
    if kind == "multipolygons":   # mixed with Polygons, so the writers promote
        return [shapely.MultiPolygon([shapely.box(a, b, a + s, b + s),
                                      shapely.box(a + 2 * s, b, a + 3 * s, b + s)])
                if i % 3 == 0 else shapely.box(a, b, a + s, b + s)
                for i, (a, b, s) in enumerate(zip(x, y, size, strict=True))]
    if kind == "lines":
        return [_walk(rng, a, b, 1e-3) for a, b in zip(x, y, strict=True)]
    if kind == "multilines":
        return [shapely.MultiLineString([_walk(rng, a, b, 1e-3), _walk(rng, a + 0.01, b, 1e-3)])
                for a, b in zip(x, y, strict=True)]
    raise ValueError(kind)


SIZES = {"points": 3000, "polygons": 1500, "multipolygons": 1200, "lines": 1200,
         "multilines": 800}


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("parity_sources")
    made = {}
    for kind, n in SIZES.items():
        geometries = _geometries(kind, n)
        rng = np.random.default_rng(n)
        table = pa.table({
            "geometry": pa.array(shapely.to_wkb(np.asarray(geometries, dtype=object)),
                                 pa.binary()),
            "name": [f"f{i}" for i in range(n)],
            "class": [CLASSES[i] for i in rng.integers(0, len(CLASSES), n)],
            "height": rng.uniform(0, 50, n),
        })
        geo = {"version": "1.1.0", "primary_column": "geometry",
               "columns": {"geometry": {"encoding": "WKB", "geometry_types": []}}}
        path = tmp / f"{kind}.parquet"
        pq.write_table(table.replace_schema_metadata({b"geo": json.dumps(geo).encode()}), path)
        made[kind] = path
    return made


#: (id, input kinds, Python `build` keywords, native CLI flags). Every case also runs with
#: `--encoding wkb`, and every native build also runs with `--stream`.
CASES = [
    ("defaults", ["points", "polygons", "multipolygons", "lines", "multilines"], {}, []),
    ("lod-and-vertex-columns", ["polygons", "lines"],
     {"lod_column": True, "vertex_err": True}, ["--lod-column", "--vertex-err"]),
    ("lod-column-points", ["points"], {"lod_column": True}, ["--lod-column"]),
    ("byte-ladder", ["polygons", "multipolygons"],
     {"level_bytes": 4096, "level_ratio": 4}, ["--level-bytes", "4096", "--level-ratio", "4"]),
    ("count-ladder", ["polygons"],
     {"level_bytes": None, "n_feature_levels": 6}, ["--level-bytes", "none", "--feature-levels", "6"]),
    ("selector-area", ["polygons"], {"selector": "area"}, ["--selector", "area"]),
    ("selector-area-grid", ["polygons"], {"selector": "area-grid"}, ["--selector", "area-grid"]),
    ("selector-area-density", ["polygons"],
     {"selector": "area-density"}, ["--selector", "area-density"]),
    ("selector-stroke", ["lines", "multilines"], {"selector": "stroke"}, ["--selector", "stroke"]),
    ("selector-class", ["lines", "polygons"],
     {"selector": "class", "class_order": tuple(CLASSES)},
     ["--selector", "class", "--class-order", ",".join(CLASSES)]),
    ("byte-budget-groups", ["polygons", "lines"],
     {"target_bytes": 8192}, ["--target-bytes", "8192"]),
    ("point-targets", ["points"],
     {"targets": (50, 400, 3000), "alpha": 0.3}, ["--targets", "50,400,3000", "--alpha", "0.3"]),
    ("attribute-offsets", ["polygons"],
     {"attribute_offsets": ("height",)}, ["--attribute-offsets", "height"]),
]


def _params():
    for case_id, kinds, py, rs in CASES:
        for kind in kinds:
            for encoding in ("geoarrow", "wkb"):
                for stream in (False, True):
                    yield pytest.param(kind, encoding, stream, py, rs,
                                       id=f"{case_id}-{kind}-{encoding}"
                                          f"{'-stream' if stream else ''}")


@pytest.mark.parametrize("kind,encoding,stream,py,rs", list(_params()))
def test_native_and_python_writers_agree(sources, tmp_path, kind, encoding, stream, py, rs):
    src = sources[kind]
    py_out, rs_out = tmp_path / "python.parquet", tmp_path / "native.parquet"
    co_geoparquet.build(src, py_out, encoding=encoding, row_group_size=128, threads=1, **py)
    native_build(src, rs_out, rs_out.with_suffix(".gpqm"),
                 ["--encoding", encoding, "--row-group-size", "128", *rs,
                  *(["--stream"] if stream else [])])

    if py_out.read_bytes() != rs_out.read_bytes():
        a, b = pq.read_table(py_out), pq.read_table(rs_out)
        detail = ("same table, different file bytes" if a.equals(b, check_metadata=True)
                  else f"tables differ: {a.schema} vs {b.schema}")
        pytest.fail(f"Parquet output differs: {detail}")
    diff = compare_manifests(py_out.with_suffix(".gpqm"), rs_out.with_suffix(".gpqm"))
    assert diff.equivalent, diff.describe()
