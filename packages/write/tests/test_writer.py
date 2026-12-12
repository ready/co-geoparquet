"""The dtypes in make_layer are a wire contract with manifest.format.FieldSet.

byte_length_geom, num_values and row_count are int32; everything else is int64.
Written out in four build modules, a single wrong dtype produces a manifest that
only fails when something tries to read it. These tests pin the contract in one
place, and pin the span arithmetic `column_spans` does against a real file.
"""
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet._writer import write_parquet
from co_geoparquet.columns import NULL_LEVEL
from co_geoparquet.manifest.footer import raw_footer
from co_geoparquet.manifest.format import FieldSet
from co_geoparquet.manifest.spans import _column_span_single, column_spans, make_layer
from co_geoparquet.manifest.thrift import decode_struct


def test_null_level_is_255():
    assert NULL_LEVEL == 255


@pytest.mark.parametrize("depth", [0, 1, 2, 3])
def test_geoarrow_writer_splits_the_written_coordinate_leaves(tmp_path, depth):
    geometry_type = pa.struct([("x", pa.float64()), ("y", pa.float64())])
    value = {"x": -118.0, "y": 34.0}
    for _ in range(depth):
        geometry_type = pa.list_(pa.field("vertex", geometry_type))
        value = [value]

    table = pa.table({"geometry": pa.array([value], type=geometry_type), "x": [42.0]})
    path = tmp_path / "coords.parquet"
    write_parquet(path, "geoarrow", [table])

    group = pq.read_metadata(path).row_group(0)
    leaves = {group.column(i).path_in_schema: group.column(i).encodings
              for i in range(group.num_columns)}
    prefix = "geometry" + ".list.element" * depth
    assert "BYTE_STREAM_SPLIT" in leaves[f"{prefix}.x"]
    assert "BYTE_STREAM_SPLIT" in leaves[f"{prefix}.y"]
    assert "BYTE_STREAM_SPLIT" not in leaves["x"]


def test_geoarrow_writer_refuses_a_schema_without_both_coordinate_leaves(tmp_path):
    path = tmp_path / "coords.parquet"
    table = pa.table({"geometry": pa.array([{"x": 1.0}])})
    with pytest.raises(ValueError, match="BYTE_STREAM_SPLIT"):
        write_parquet(path, "geoarrow", [table])
    assert not path.exists()


@pytest.mark.parametrize("encoding,geom", [
    ("wkb", pa.array([b"wkb"])),
    ("geoarrow", pa.array([{"x": 1.0, "y": 2.0}])),
])
def test_writer_uses_zstd_and_v2_pages_without_dictionary(tmp_path, encoding, geom):
    path = tmp_path / "data.parquet"
    write_parquet(path, encoding, [pa.table({"geometry": geom})])
    group = pq.read_metadata(path).row_group(0)
    # The browser reader supports the original TYPE_ORDER union variant.
    orders = decode_struct(raw_footer(path)).get(7)
    assert all([field[0] for field in order.fields] == [1] for order in orders.values)
    with path.open("rb") as source:
        for i in range(group.num_columns):
            column = group.column(i)
            assert column.compression == "ZSTD"
            assert column.dictionary_page_offset is None
            source.seek(column.data_page_offset)
            fields = decode_struct(source.read(column.total_compressed_size))
            assert fields.get(1) == 3  # PageType.DATA_PAGE_V2


def test_make_layer_dtypes_match_the_manifest_field_table():
    """The whole point: these dtypes must agree with the wire widths `FieldSet` declares, not merely be plausible."""
    layer = make_layer(hilbert_starts=[0, 10, 20],
                       row_starts=[0, 5],
                       spans=[(100, 16, 5), (116, 16, 5)],
                       row_counts=[5, 5])
    for field in ("row_start", "byte_offset_geom"):
        assert getattr(layer, field).dtype == np.dtype(FieldSet.dtype_for(field)), field
    for field in ("byte_length_geom", "num_values", "row_count"):
        assert getattr(layer, field).dtype == np.dtype(FieldSet.dtype_for(field)), field
    # hilbert_start is handled separately - it has n+1 entries, not n
    assert layer.hilbert_start.dtype == np.dtype("<i8")


def test_make_layer_has_one_more_hilbert_start_than_row_group():
    """The trailing sentinel bounds the last row group."""
    layer = make_layer([0, 10, 20], [0, 5], [(1, 2, 5), (5, 6, 5)], [5, 5])
    assert len(layer.hilbert_start) == len(layer.row_count) + 1


def test_make_layer_splits_spans_into_the_three_arrays():
    layer = make_layer([0, 10], [0], [(111, 22, 7)], [7])
    assert layer.byte_offset_geom.tolist() == [111]
    assert layer.byte_length_geom.tolist() == [22]
    assert layer.num_values.tolist() == [7]


def test_make_layer_omits_max_extent_by_default():
    """Point builds carry no extent; Layer.__post_init__ zero-fills it."""
    layer = make_layer([0, 10], [0], [(1, 2, 5)], [5])
    assert not layer.has_extent()


def test_make_layer_accepts_max_extent_for_vertex_builds():
    layer = make_layer([0, 10], [0], [(1, 2, 5)], [5], max_extent=[9999])
    assert layer.max_extent.tolist() == [9999]
    assert layer.max_extent.dtype == np.dtype(FieldSet.dtype_for("max_extent"))
    assert layer.has_extent()


def test_make_layer_handles_a_single_empty_row_group_list():
    layer = make_layer([0], [], [], [])
    assert len(layer.row_count) == 0
    assert layer.byte_offset_geom.dtype == np.dtype(FieldSet.dtype_for("byte_offset_geom"))


def test_make_layer_rejects_a_missing_span_list():
    with pytest.raises(ValueError, match="spans"):
        make_layer([0, 10], [0], row_counts=[5])


def _xy_file(path):
    tbl = pa.table({"x": pa.array(np.arange(100, dtype=np.int32)),
                    "y": pa.array(np.arange(100, dtype=np.int32))})
    write_parquet(path, "wkb", [tbl.slice(0, 50), tbl.slice(50)])
    return pq.ParquetFile(path).metadata


def test_column_spans_returns_one_span_over_both_leaves(tmp_path):
    md = _xy_file(tmp_path / "t.parquet")
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")
    off, length, nvals = column_spans(md, 0, xi, yi)

    rg = md.row_group(0)
    cx, cy = rg.column(xi), rg.column(yi)
    assert off == cx.data_page_offset
    assert length == cx.total_compressed_size + cy.total_compressed_size
    assert off + length == cy.data_page_offset + cy.total_compressed_size
    assert nvals == cx.num_values == 50
    assert length > 0


def test_column_span_single_returns_the_chunk_and_its_value_count(tmp_path):
    md = _xy_file(tmp_path / "t.parquet")
    xi = md.schema.names.index("x")
    off, length, nvals = _column_span_single(md, 1, xi)
    c = md.row_group(1).column(xi)
    assert (off, length, nvals) == (c.data_page_offset, c.total_compressed_size,
                                    c.num_values)
