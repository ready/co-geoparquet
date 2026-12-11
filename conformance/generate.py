#!/usr/bin/env python
"""Regenerate the conformance fixtures that co-geoparquet itself produces.

    .venv/bin/python conformance/generate.py

Writes, for every fixture named in `FIXTURES`:

    conformance/fixtures/<name>.gpqm    the manifest, as co-geoparquet wrote it
    conformance/expected/<name>.json    its decoded header + per-layer arrays

The companion Parquet of each build is deliberately NOT kept: it is an order of
magnitude larger than the manifest and nothing in the conformance suite reads it, so
every build runs in a temp directory and only the `.gpqm` is copied out. The manifest's
`parquet` header key still records the basename it was built against, which is why each
build uses `<name>.parquet` rather than a random temp name — the header has to stay
stable across regenerations.

Determinism: every input is numpy with a fixed seed, and point LOD assignment is keyed on
coordinates rather than row order (`lod.density_levels`' hash), so re-running this
reproduces the same header and the same arrays — and, since `Manifest.write` gzips with
`mtime=0` and no FNAME, the same BYTES. Re-running with no code change leaves the working
tree clean. (Through 0.1 it did not: `gzip.open` stamped the current clock into the gzip
header, so every regeneration showed every fixture as modified.)
"""
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

import co_geoparquet
from co_geoparquet.manifest.format import Manifest

ROOT = Path(__file__).resolve().parent
FIXTURES_DIR = ROOT / "fixtures"
EXPECTED_DIR = ROOT / "expected"

_GEO_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}

# Point fixtures: 400 points and cumulative LOD targets well below that, so the build
# produces three layers (120 / 140 / 140 features) rather than the one layer the default
# the derived ladder would give at this size, and a 64-row row group so each layer holds
# several. Small on purpose - the point of a conformance fixture is to be read by hand.
N_POINTS = 400
POINT_TARGETS = (120, 260)
POINT_ROW_GROUP = 64

# Polygon fixture: 300 axis-aligned quads, sized over two orders of magnitude so the
# area selector has something to spread across levels and so `max_extent` varies from
# row group to row group (a constant one would not exercise a reader's dilation).
#
# `POLYGON_LEVEL_BYTES` is explicit and tiny for the same reason `POINT_TARGETS` is:
# the default ladder budgets 2 MiB of geometry for level 0 and these 300 quads are
# 24,000 B in total (5 stored vertices x 16 B each), so the whole fixture would land
# in one layer. At 320 B - four quads - the cumulative budgets are 320/1,280/5,120 B
# and the build produces four layers (4/12/48/236 features), the same shape the count
# ladder used to give here. Small on purpose: a conformance fixture is meant to be
# read by hand.
N_POLYGONS = 300
POLYGON_ROW_GROUP = 64
POLYGON_LEVELS = 3
POLYGON_LEVEL_BYTES = 320


def _write_geoparquet(path, geometry_wkb, extra=None):
    """A minimal, valid GeoParquet file: one WKB `geometry` column plus `geo` metadata."""
    columns = {"geometry": pa.array(geometry_wkb, type=pa.binary())}
    columns.update(extra or {})
    table = pa.table(columns).replace_schema_metadata({"geo": json.dumps(_GEO_META)})
    pq.write_table(table, path)
    return path


def _points_source(path):
    from shapely import Point, to_wkb
    rng = np.random.default_rng(20250902)
    lon = rng.uniform(-122.5, -117.9, N_POINTS)
    lat = rng.uniform(32.6, 38.0, N_POINTS)
    return _write_geoparquet(path, [to_wkb(Point(a, b)) for a, b in zip(lon, lat)])


def _polygons_source(path):
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(20250903)
    wkb = []
    for _ in range(N_POLYGONS):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    return _write_geoparquet(path, wkb)


def _points_geoarrow(work, name):
    src = _points_source(work / "points_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", targets=POINT_TARGETS,
                      row_group_size=POINT_ROW_GROUP)


def _points_wkb(work, name):
    src = _points_source(work / "points_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", targets=POINT_TARGETS,
                      row_group_size=POINT_ROW_GROUP, encoding="wkb")


def _points_lod_column(work, name):
    """The same points as `_points_geoarrow`, built with the opt-in `lod_level` column.

    Its ONLY difference from `points_geoarrow` is that the file carries one more column,
    which is exactly what makes it worth pinning: the manifest's `parquet_schema` and its
    geometry span must be unchanged in shape (the column is outside both), while every
    `byte_offset_geom` shifts by the `lod_level` chunk now sitting ahead of each geometry
    chunk. A reader that read the offsets off the schema, or that assumed the column's
    presence either way, breaks on exactly one of the two fixtures.
    """
    src = _points_source(work / "points_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", targets=POINT_TARGETS,
                      row_group_size=POINT_ROW_GROUP, lod_column=True)


def _polygons_with_attributes_source(path):
    """The same polygons as `_polygons_source`, plus two flat passthrough columns.

    One string and one double, because the two compress differently and a reader that got
    the byte range right for one and wrong for the other would otherwise pass.
    """
    from shapely import Polygon, to_wkb
    rng = np.random.default_rng(20250903)
    wkb = []
    for _ in range(N_POLYGONS):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    extra = {
        "class": pa.array(["residential" if i % 3 else "commercial"
                           for i in range(N_POLYGONS)]),
        "height": pa.array([float(i % 40) for i in range(N_POLYGONS)]),
    }
    return _write_geoparquet(path, wkb, extra=extra)


def _polygon_attributes(work, name):
    """The same polygons as `_polygon_geoarrow`, carrying two passthrough columns whose
    byte ranges the manifest addresses (`--attribute-offsets`, on by default).

    Read as a pair with `polygon_geoarrow`, the way `polygon_geoarrow_verr` is: the header
    gains `attributes`, naming each column and carrying its schema subtree, and
    `header.fields` gains TWO arrays per column. This is the fixture that pins the indexed
    field naming -- a reader keying off the column name rather than the position in
    `header.attributes` decodes the right bytes here only by luck.
    """
    src = _polygons_with_attributes_source(work / "polygons_attrs_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", row_group_size=POLYGON_ROW_GROUP,
                      n_feature_levels=POLYGON_LEVELS,
                      level_bytes=POLYGON_LEVEL_BYTES)


def _polygon_geoarrow(work, name):
    src = _polygons_source(work / "polygons_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", row_group_size=POLYGON_ROW_GROUP,
                      n_feature_levels=POLYGON_LEVELS,
                      level_bytes=POLYGON_LEVEL_BYTES)


def _polygon_vertex_err(work, name):
    """The same polygons as `_polygon_geoarrow`, built with the opt-in `vertex_err`
    column.

    Read as a pair with `polygon_geoarrow`, the way `points_geoarrow_lodcol` is read
    against `points_geoarrow`: the header gains one key, `header.fields` gains one
    ARRAY - the first optional field group added since `max_extent`, so this is the
    fixture that proves a reader really does drive its per-layer decode off
    `header.fields` rather than a hardcoded 0.2 field set - and every
    `byte_offset_geom` shifts by the `vertex_err` chunk now written ahead of each
    geometry chunk. `byte_length_verr` is exactly that shift, which is checkable by
    hand against the two fixtures side by side.
    """
    src = _polygons_source(work / "polygons_src.parquet")
    return co_geoparquet.build(src, work / f"{name}.parquet", row_group_size=POLYGON_ROW_GROUP,
                      n_feature_levels=POLYGON_LEVELS,
                      level_bytes=POLYGON_LEVEL_BYTES, vertex_err=True)


def _adaptive_lines(work, name):
    from shapely import LineString, to_wkb

    # Two equally wide regions with different line densities exercise local budgeting.
    lines = [LineString([(x, i / count), (x + 0.4, i / count)])
             for x, count in [(0, 16), (0.6, 6)] for i in range(count)]
    src = _write_geoparquet(work / "lines_src.parquet", [to_wkb(line) for line in lines])
    return co_geoparquet.build(src, work / f"{name}.parquet", row_group_size=16,
                               level_bytes=96, oversize_span=None)


#: name -> (builder, one-line description of what this fixture is here to pin down)
FIXTURES = {
    "line_adaptive": (_adaptive_lines, "Whole-stroke LODs with an overview vertex ceiling "
                                       "and a per-level viewport vertex grid."),
    "points_geoarrow": (_points_geoarrow,
                        "PointPipeline, default encoding: manifest 0.2's one "
                        "geometry span over the adjacent x/y leaves (the base field set), "
                        "num_values == row_count"),
    "points_wkb": (_points_wkb,
                   "encoding=wkb: the SAME base field set, its span covering the "
                   "single binary geometry leaf"),
    "points_geoarrow_lodcol": (_points_lod_column,
                               "the opt-in lod_level column (lod_column=True): header "
                               "carries lod_column: true, parquet_schema still declares "
                               "geometry alone, and the geometry spans shift by the extra "
                               "column chunk"),
    "polygon_geoarrow": (_polygon_geoarrow,
                         "GeometryPipeline: kind=geometry and the dilated field set "
                         "(base plus max_extent); num_values counts "
                         "vertices, not rows"),
    "polygon_geoarrow_verr": (_polygon_vertex_err,
                              "the opt-in vertex_err column (vertex_err=True): one MORE "
                              "per-row-group array, byte_length_verr, appended to the "
                              "dilated field set, plus the vertex_err header key naming "
                              "the log2x8/grid quantisation; byte_offset_geom minus "
                              "byte_length_verr addresses the vertex_err chunk"),
    "polygon_attributes": (_polygon_attributes,
                           "addressed attribute columns: the header gains `attributes` "
                           "naming `class` and `height` with their schema subtrees, and "
                           "header.fields gains byte_offset_attrN/byte_length_attrN per "
                           "column, indexed by position in that array rather than by name"),
}


def _expected_doc(manifest_path, name, description):
    """Header + every array a reader must reproduce, as exact JSON integers.

    Only `hilbert_start` and the arrays `header.fields` names are written: those are the
    arrays the format says a layer carries, in that order, and hardcoding any other set
    here would re-introduce exactly the assumption GPQM3's `fields` list exists to kill.
    """
    m = Manifest.read(str(manifest_path))
    layers = []
    for layer in m.layers:
        entry = {"hilbert_start": layer.hilbert_start.tolist()}
        for field in m.header["fields"]:
            entry[field] = getattr(layer, field).tolist()
        layers.append(entry)
    return {
        "generated_by": f"co-geoparquet {co_geoparquet.__version__} via conformance/generate.py",
        "fixture": description,
        "header": m.header,
        "layers": layers,
    }


def generate(names=None):
    selected = list(FIXTURES) if not names else names
    for name in selected:
        builder, description = FIXTURES[name]
        with tempfile.TemporaryDirectory(prefix=f"co-geoparquet-conformance-{name}-") as tmp:
            work = Path(tmp)
            builder(work, name)
            manifest = work / f"{name}.gpqm"
            doc = _expected_doc(manifest, name, description)
            if name == "line_adaptive":
                doc["views"] = [
                    {"bbox": [0, 0, 1, 0.9375], "budget": 60000, "level": 4},
                    {"bbox": [-0.1, -0.1, 0.49, 1.1], "budget": 60000, "level": 4},
                    {"bbox": [0.51, -0.1, 1.1, 1.1], "budget": 60000, "level": 9},
                    {"bbox": [0, 0, 1, 0.9375], "budget": 1, "level": 0},
                ]
            shutil.copyfile(manifest, FIXTURES_DIR / f"{name}.gpqm")
        (EXPECTED_DIR / f"{name}.json").write_text(json.dumps(doc, indent=2) + "\n")
        print(f"{name}: {len(doc['layers'])} layers, "
              f"{sum(len(l['row_count']) for l in doc['layers'])} row groups, "
              f"{os.path.getsize(FIXTURES_DIR / f'{name}.gpqm')} manifest bytes")


if __name__ == "__main__":
    unknown = [a for a in sys.argv[1:] if a not in FIXTURES]
    if unknown:
        sys.exit(f"unknown fixture(s) {unknown}; choose from {sorted(FIXTURES)}")
    generate(sys.argv[1:])
