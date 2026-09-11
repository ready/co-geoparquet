"""Task 5 item 5, fix round 1: the streaming path now reproduces the
in-memory path's renderability rule exactly.

`build/vertex.py`'s `_feature_stats` (min_vertices=2, non-finite coordinate
check) marks a feature unrenderable and `_write_geometry_artifact` forces its
`lod_level` to `io.writer.NULL_LEVEL` (255), excluding it from every manifest
layer -- the feature is kept as a row (one row per input feature, always) but
never selected for rendering at any zoom.

`io/sidecar.py`'s `feature_metadata` (Stage 1) now computes the same
determination in SQL (`ST_NPoints >= 2` plus a per-vertex
`bool_and(isfinite(x) AND isfinite(y))` -- see that module's docstring for why
DuckDB's own bbox aggregates can't be reused for the finiteness half) and
`build/vertex_stream.py`'s `assign_levels` (Stage 2) forces `lod_level =
NULL_LEVEL` from it, before the Stage 3 sort -- so degenerate rows land in the
tail exactly where the in-memory path's stable sort puts them, not scattered
wherever their (otherwise meaningless) area rank would have placed them.

This test was originally written to LOCK IN a divergence (both paths kept
every row, but only in-memory excluded degenerate ones from manifest layers).
It now asserts AGREEMENT instead: same NULL_LEVEL set, same row count inside
manifest layers. If this ever fails again, that is a real regression in the
streaming path's renderability handling, not a test to relax.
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
    """20 well-formed squares plus one each of three degenerate shapes -- a
    1-vertex ring, an empty (zero-ring) polygon, and a polygon with one
    non-finite (NaN) coordinate -- as real GeoParquet (`geometry` column +
    `geo` metadata)."""
    wkb, labels = [], []
    for i in range(20):
        wkb.append(_square(-118.3 + i * 0.001, 34.0, 1e-3))
        labels.append(f"good-{i}")
    wkb.append(_one_vertex_polygon(-118.25, 34.05)); labels.append("one-vertex")
    wkb.append(_empty_polygon()); labels.append("empty")
    wkb.append(_nonfinite_polygon(-118.20, 34.02, 1e-3)); labels.append("nonfinite")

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


def _build(tmp_path, name, src, streaming, **extra):
    # `level_bytes=160` is two squares' worth of geometry (5 stored vertices x 16 B
    # each), so the byte ladder spreads these 20 features over several levels instead
    # of dropping the whole fixture into level 0 under the 2 MiB default - and the
    # NaN polygon, which carries 80 B of its own, must not shift that cut on either
    # path (an unrenderable feature is excluded from the ranking, see
    # lod/feature.py's `AreaSelector.rank`).
    # `lod_column=True` throughout: what this file compares between the two paths
    # IS the per-row level (including the NULL_LEVEL set), read back off the
    # artifact, and the column is opt-in now - see tests/test_lod_column_optin.py.
    common = dict(row_group_size=100, target_bytes=1 << 30, n_feature_levels=4,
                  selector="area", level_bytes=160, lod_column=True)
    common.update(extra)
    cfg = VertexConfig(out_parquet=tmp_path / f"{name}.parquet",
                       out_manifest=tmp_path / f"{name}.gpqm",
                       streaming=streaming, **common)
    r = VertexPipeline(cfg).build(str(src))
    return cfg, r


class TestBothPathsAgreeOnDegenerateGeometry:
    """Both paths keep every row (no feature is ever dropped), and now both
    exclude the SAME degenerate rows from every render layer."""

    def test_null_level_set_and_layer_row_count_agree(self, tmp_path, degenerate_geoparquet):
        src, labels = degenerate_geoparquet

        cfg_mem, r_mem = _build(tmp_path, "mem", src, streaming=False)
        cfg_stream, r_stream = _build(tmp_path, "stream", src, streaming=True, batch_size=1000)

        assert r_mem.rows == len(labels)
        assert r_stream.rows == len(labels)

        levels_mem = _levels_by_label(cfg_mem.out_parquet, labels)
        levels_stream = _levels_by_label(cfg_stream.out_parquet, labels)

        null_mem = {k for k, v in levels_mem.items() if v == NULL_LEVEL}
        null_stream = {k for k, v in levels_stream.items() if v == NULL_LEVEL}
        assert null_mem == {"one-vertex", "empty", "nonfinite"}, (
            "sanity: in-memory path's own NULL_LEVEL set changed unexpectedly")
        assert null_stream == null_mem, (
            f"streaming NULL_LEVEL set {null_stream} != in-memory NULL_LEVEL set {null_mem}")

        for i in range(20):
            assert levels_mem[f"good-{i}"] != NULL_LEVEL
            assert levels_stream[f"good-{i}"] != NULL_LEVEL

        m_mem = Manifest.read(str(cfg_mem.out_manifest))
        m_stream = Manifest.read(str(cfg_stream.out_manifest))
        rows_in_layers_mem = sum(int(l.row_count.sum()) for l in m_mem.layers)
        rows_in_layers_stream = sum(int(l.row_count.sum()) for l in m_stream.layers)
        assert rows_in_layers_mem == 20
        assert rows_in_layers_stream == rows_in_layers_mem, (
            f"streaming manifest layers cover {rows_in_layers_stream} rows, "
            f"in-memory covers {rows_in_layers_mem} -- a malformed feature is "
            "landing in a render layer on one path but not the other")
