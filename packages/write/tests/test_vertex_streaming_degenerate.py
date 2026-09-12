"""A degenerate feature (too few vertices, or a non-finite coordinate) is kept
as a row but excluded from every manifest render layer.

`io/geometry.py`'s `GeoArrowGeometry.feature_stats` (min_vertices=2, non-finite
coordinate check) marks a feature unrenderable via its `keep` mask, the rule every
line/polygon build applies. `io/reader.py`'s `feature_metadata` (Stage 1)
computes the same determination in SQL (`ST_NPoints >= 2` plus a per-vertex
`bool_and(isfinite(x) AND isfinite(y))` -- see that module's docstring for why
DuckDB's own bbox aggregates can't be reused for the finiteness half) and
`build/feature_builder.py`'s `assign_levels` (Stage 2) forces `lod_level =
io.writer.NULL_LEVEL` (255) from it, before the Stage 3 sort -- so degenerate
rows land in the tail rather than scattered wherever their (otherwise
meaningless) area rank would have placed them. The feature is kept as a row
(one row per input feature, always) but never selected for rendering at any
zoom.

This test locks in that behaviour: the expected NULL_LEVEL set, and the row
count covered by manifest layers. If it ever fails, that is a real regression
in the renderability handling, not a test to relax.
"""
import json
import struct

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.io.writer import NULL_LEVEL
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import VertexConfig, VertexPipeline


def _polygon_wkb(rings):
    """Hand-built little-endian WKB Polygon, bypassing shapely's geometry
    validation so genuinely degenerate/invalid shapes can be constructed."""
    body = struct.pack("<BI", 1, 3)  # byteOrder=little-endian, wkbType=3 Polygon
    body += struct.pack("<I", len(rings))
    for ring in rings:
        body += struct.pack("<I", len(ring))
        for x, y in ring:
            body += struct.pack("<dd", x, y)
    return body


def _square(cx, cy, s):
    return _polygon_wkb([[(cx, cy), (cx, cy + s), (cx + s, cy + s), (cx + s, cy), (cx, cy)]])


def _one_vertex_polygon(cx, cy):
    return _polygon_wkb([[(cx, cy)]])


def _empty_polygon():
    return _polygon_wkb([])


def _nonfinite_polygon(cx, cy, s):
    return _polygon_wkb([[(cx, cy), (float("nan"), cy + s), (cx + s, cy + s),
                          (cx + s, cy), (cx, cy)]])


@pytest.fixture
def degenerate_geoparquet(tmp_path):
    """20 well-formed squares plus one each of four degenerate shapes -- a
    1-vertex ring, an empty (zero-ring) polygon, a polygon with one
    non-finite (NaN) coordinate, and a SQL NULL geometry -- as real GeoParquet
    (`geometry` column + `geo` metadata). NULL takes a different route through
    the sidecar than the other three (`ST_NPoints(ST_GeomFromWKB(NULL))` in
    DuckDB, a `None` element in `_geoarrow_geometry`'s decode), so it is not
    redundant with them."""
    wkb, labels = [], []
    for i in range(20):
        wkb.append(_square(-118.3 + i * 0.001, 34.0, 1e-3))
        labels.append(f"good-{i}")
    wkb.append(_one_vertex_polygon(-118.25, 34.05)); labels.append("one-vertex")
    wkb.append(_empty_polygon()); labels.append("empty")
    wkb.append(_nonfinite_polygon(-118.20, 34.02, 1e-3)); labels.append("nonfinite")
    wkb.append(None); labels.append("null")

    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array(wkb, type=pa.binary()), "label": pa.array(labels)})
    p = tmp_path / "degen.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p, labels


def _levels_by_label(out_parquet, labels):
    t = pq.read_table(out_parquet)
    lv = t.column("lod_level").to_pylist()
    lab = t.column("label").to_pylist()
    got = dict(zip(lab, lv))
    assert set(got) == set(labels), "one row per input feature must survive either path"
    return got


def _build(tmp_path, name, src, **extra):
    # `level_bytes=160` is two squares' worth of geometry (5 stored vertices x 16 B
    # each), so the byte ladder spreads these 20 features over several levels instead
    # of dropping the whole fixture into level 0 under the 2 MiB default - and the
    # NaN polygon, which carries 80 B of its own, must not shift that cut (an
    # unrenderable feature is excluded from the ranking, see lod/feature_selector.py's
    # `AreaSelector.rank`).
    # `lod_column=True`: what this file checks IS the per-row level (including
    # the NULL_LEVEL set), read back off the artifact, and the column is opt-in -
    # see tests/test_lod_column_optin.py.
    common = dict(row_group_size=100, target_bytes=1 << 30, n_feature_levels=4,
                  selector="area", level_bytes=160, lod_column=True, batch_size=1000)
    common.update(extra)
    cfg = VertexConfig(out_parquet=tmp_path / f"{name}.parquet",
                       out_manifest=tmp_path / f"{name}.gpqm", **common)
    r = VertexPipeline(cfg).build(str(src))
    return cfg, r


class TestDegenerateGeometryExcludedFromLayers:
    """Degenerate rows land in NULL_LEVEL and are excluded from every manifest
    layer; every well-formed row keeps a real level and is covered by one."""

    def test_null_level_set_and_layer_row_count(self, tmp_path, degenerate_geoparquet):
        src, labels = degenerate_geoparquet

        cfg, r = _build(tmp_path, "g", src)
        assert r.rows == len(labels)

        levels = _levels_by_label(cfg.out_parquet, labels)

        null_levels = {k for k, v in levels.items() if v == NULL_LEVEL}
        assert null_levels == {"one-vertex", "empty", "nonfinite", "null"}

        for i in range(20):
            assert levels[f"good-{i}"] != NULL_LEVEL

        m = Manifest.read(str(cfg.out_manifest))
        rows_in_layers = sum(int(l.row_count.sum()) for l in m.layers)
        assert rows_in_layers == 20, (
            f"manifest layers cover {rows_in_layers} rows, expected exactly the "
            "20 well-formed features - a malformed feature is landing in a "
            "render layer, or a well-formed one is missing from one")
