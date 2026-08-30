"""The dtypes in make_layer are a wire contract with manifest.format._FIELDS.

byte_length_* and row_count are int32; everything else is int64. Written out in
three build modules, a single wrong dtype produces a manifest that only fails
when something tries to read it. These tests pin the contract in one place.
"""
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from cogp.io.writer import (GEOM_ENCODING, NULL_LEVEL, WRITE_OPTS,
                            column_spans, make_layer)
from cogp.manifest.format import _DTYPE


def test_null_level_is_255():
    assert NULL_LEVEL == 255


def test_geom_encoding_is_delta_binary_packed_for_both_axes():
    assert GEOM_ENCODING == {"x": "DELTA_BINARY_PACKED", "y": "DELTA_BINARY_PACKED"}


def test_write_opts_carry_zstd_and_v2_pages_without_dictionary():
    assert WRITE_OPTS["compression"] == "zstd"
    assert WRITE_OPTS["use_dictionary"] is False
    assert WRITE_OPTS["data_page_version"] == "2.0"
    assert WRITE_OPTS["column_encoding"] == GEOM_ENCODING


def test_make_layer_dtypes_match_the_manifest_field_table():
    """The whole point: these dtypes must agree with _DTYPE, not merely be plausible."""
    layer = make_layer(hilbert_starts=[0, 10, 20],
                       row_starts=[0, 5],
                       spans=[(100, 8, 200, 8), (108, 8, 208, 8)],
                       row_counts=[5, 5])
    for field in ("row_start", "byte_offset_x", "byte_offset_y"):
        assert getattr(layer, field).dtype == np.dtype(_DTYPE[field]), field
    for field in ("byte_length_x", "byte_length_y", "row_count"):
        assert getattr(layer, field).dtype == np.dtype(_DTYPE[field]), field
    # hilbert_start is handled separately - it has n+1 entries, not n
    assert layer.hilbert_start.dtype == np.dtype("<i8")


def test_make_layer_has_one_more_hilbert_start_than_row_group():
    """The trailing sentinel bounds the last row group."""
    layer = make_layer([0, 10, 20], [0, 5], [(1, 2, 3, 4), (5, 6, 7, 8)], [5, 5])
    assert len(layer.hilbert_start) == len(layer.row_count) + 1


def test_make_layer_splits_spans_into_the_four_arrays():
    layer = make_layer([0, 10], [0], [(111, 22, 333, 44)], [7])
    assert layer.byte_offset_x.tolist() == [111]
    assert layer.byte_length_x.tolist() == [22]
    assert layer.byte_offset_y.tolist() == [333]
    assert layer.byte_length_y.tolist() == [44]


def test_make_layer_omits_max_extent_by_default():
    """Point builds carry no extent; Layer.__post_init__ zero-fills it."""
    layer = make_layer([0, 10], [0], [(1, 2, 3, 4)], [5])
    assert not layer.has_extent()


def test_make_layer_accepts_max_extent_for_vertex_builds():
    layer = make_layer([0, 10], [0], [(1, 2, 3, 4)], [5], max_extent=[9999])
    assert layer.max_extent.tolist() == [9999]
    assert layer.max_extent.dtype == np.dtype(_DTYPE["max_extent"])
    assert layer.has_extent()


def test_make_layer_handles_a_single_empty_row_group_list():
    layer = make_layer([0], [], [], [])
    assert len(layer.row_count) == 0
    assert layer.byte_offset_x.dtype == np.dtype(_DTYPE["byte_offset_x"])


def test_column_spans_reads_offsets_and_sizes_from_parquet_metadata(tmp_path):
    p = tmp_path / "t.parquet"
    tbl = pa.table({"x": pa.array(np.arange(100, dtype=np.int32)),
                    "y": pa.array(np.arange(100, dtype=np.int32))})
    with pq.ParquetWriter(p, tbl.schema, **WRITE_OPTS) as w:
        w.write_table(tbl, row_group_size=50)

    md = pq.ParquetFile(p).metadata
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")
    ox, lx, oy, ly = column_spans(md, 0, xi, yi)

    rg = md.row_group(0)
    assert ox == rg.column(xi).data_page_offset
    assert lx == rg.column(xi).total_compressed_size
    assert oy == rg.column(yi).data_page_offset
    assert ly == rg.column(yi).total_compressed_size
    assert lx > 0 and ly > 0
