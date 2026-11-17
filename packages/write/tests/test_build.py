import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from co_geoparquet.build.point_builder import PointBuilder
from co_geoparquet.pipeline import PointConfig
from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.manifest.format import Manifest


@pytest.fixture
def ingested(tmp_path):
    rng = np.random.default_rng(3)
    n = 60_000
    x = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    y = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    h = xy_to_hilbert(x, y)
    x = np.concatenate([x, np.zeros(500, np.int32)])
    y = np.concatenate([y, np.zeros(500, np.int32)])
    h = np.concatenate([h, np.full(500, -1, np.int64)])
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y), "__cogp_hilbert": pa.array(h),
                  "note": pa.array(["n"] * len(x))})
    p = tmp_path / "ing.parquet"
    pq.write_table(t, p)
    return str(p)


def _build(tmp_path, ingested, **kw):
    kw.setdefault("targets", [1_000, 5_000, 20_000])
    return PointBuilder(PointConfig(out_parquet=str(tmp_path / "A.parquet"), out_manifest=str(tmp_path / "A.gpqm"),
                           row_group_size=2_000, **kw)).build(ingested)


def test_build_produces_one_layer_per_lod_level(tmp_path, ingested):
    stats = _build(tmp_path, ingested)
    assert stats["layers"] == 4
    assert stats["rows"] == 60_500
    assert stats["null_geom_rows"] == 500


def test_hilbert_column_is_not_published(tmp_path, ingested):
    _build(tmp_path, ingested)
    names = pq.ParquetFile(str(tmp_path / "A.parquet")).schema_arrow.names
    assert "hilbert" not in names
    assert "__cogp_hilbert" not in names
    assert "__cogp_x" not in names and "__cogp_y" not in names
    # x/y are no longer top-level columns: GeoParquet publishes a GeoArrow
    # `geometry` struct<x: double, y: double> instead (see build/point_builder.py).
    assert {"geometry", "note"} <= set(names)
    # And `lod_level` is opt-in (`lod_column=True`), so the default build does not
    # publish it either -- see tests/test_lod_column_optin.py.
    assert "lod_level" not in names


def test_geometry_columns_use_byte_stream_split(tmp_path, ingested):
    """GeoArrow output encodes geometry.x/geometry.y with BYTE_STREAM_SPLIT
    (see io/writer.py's geoarrow_write_opts()), not the compact int32 columns'
    DELTA_BINARY_PACKED — compact was removed."""
    _build(tmp_path, ingested)
    md = pq.ParquetFile(str(tmp_path / "A.parquet")).metadata
    encodings = set()
    for i in range(md.num_row_groups):
        for c in range(md.num_columns):
            col = md.row_group(i).column(c)
            if col.path_in_schema in ("geometry.x", "geometry.y"):
                encodings.update(col.encodings)
    assert "BYTE_STREAM_SPLIT" in encodings, f"got {encodings}"


def test_manifest_byte_ranges_match_parquet_metadata(tmp_path, ingested):
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    md = pq.ParquetFile(str(tmp_path / "A.parquet")).metadata
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")
    seen = []
    for layer in m.layers:
        seen.extend(zip(layer.byte_offset_geom.tolist(),
                        layer.byte_length_geom.tolist()))
    truth = []
    for i in range(md.num_row_groups):
        cx, cy = md.row_group(i).column(xi), md.row_group(i).column(yi)
        # One span over both adjacent leaf chunks - manifest 0.2.
        truth.append((cx.data_page_offset,
                      cx.total_compressed_size + cy.total_compressed_size))
    for pair in seen:
        assert pair in truth, f"manifest range {pair} not in parquet metadata"


def test_layer_hilbert_starts_are_monotone_with_a_sentinel(tmp_path, ingested):
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    for layer in m.layers:
        assert len(layer.hilbert_start) == len(layer.row_count) + 1
        assert np.all(np.diff(layer.hilbert_start) >= 0)


def test_layer_row_counts_sum_to_the_layer_size(tmp_path, ingested):
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    total = sum(int(layer.row_count.sum()) for layer in m.layers)
    assert total == 60_000, "null-geometry rows must not appear in any layer"


def test_manifest_ranges_match_the_actual_data_in_the_file(tmp_path, ingested):
    """End-to-end: follow a manifest byte offset to a real row group and confirm the
    points it holds really do fall in the Hilbert range the manifest advertises."""
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    pf = pq.ParquetFile(str(tmp_path / "A.parquet"))
    md = pf.metadata
    xi = md.schema.names.index("x")
    by_offset = {md.row_group(i).column(xi).data_page_offset: i
                 for i in range(md.num_row_groups)}

    layer = max(m.layers, key=lambda l: len(l.row_count))
    i = len(layer.row_count) // 2
    rg = by_offset[int(layer.byte_offset_geom[i])]
    t = pf.read_row_group(rg, columns=["geometry.x", "geometry.y"])
    # GeoArrow publishes lon/lat doubles under a "geometry" struct; re-quantize to
    # the int32 grid (exact for values already on the grid) to recompute hilbert.
    geom = t.column("geometry")
    lon = geom.combine_chunks().field("x").to_numpy()
    lat = geom.combine_chunks().field("y").to_numpy()
    xg, yg = lonlat_to_xy(lon, lat)
    h = xy_to_hilbert(xg, yg)
    lo, hi = int(layer.hilbert_start[i]), int(layer.hilbert_start[i + 1])
    assert h.min() >= lo and h.max() < hi


def test_row_group_lookup_finds_the_group_holding_a_known_range(tmp_path, ingested):
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    layer = max(m.layers, key=lambda l: len(l.row_count))
    i = len(layer.row_count) // 2
    lo, hi = int(layer.hilbert_start[i]), int(layer.hilbert_start[i + 1])
    assert i in set(layer.row_groups_for_ranges([(lo, hi)]).tolist())


def test_header_declares_a_producer_version_and_no_layout(tmp_path, ingested):
    """C6: layout is gone from the parameter surface and from the manifest."""
    _build(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "A.gpqm"))
    assert m.header["version"] == "0.2"
    assert "layout" not in m.header
    assert "cell_order" not in m.header


def test_build_does_not_accept_a_layout_argument(tmp_path, ingested):
    import pytest
    with pytest.raises(TypeError):
        PointBuilder(PointConfig(out_parquet=str(tmp_path / "z.parquet"), out_manifest=str(tmp_path / "z.gpqm"), layout="B")).build(ingested)


def test_a_skipped_lod_level_does_not_crash(tmp_path, ingested):
    """The point quota can leave a level empty; the layer loop must skip it
    rather than index an empty list. build/point_builder.py already does."""
    stats = _build(tmp_path, ingested, targets=[100, 100])
    assert stats["rows"] == 60_500
    assert stats["layers"] >= 1
