"""`_attribute_span` must address the WHOLE column chunk, dictionary page included.

pyarrow's `data_page_offset` points PAST a dictionary page that `total_compressed_size`
still counts, so the naive pair both misses the dictionary and overruns the chunk. Measured
on a dictionary-encoded string column: naive [49, 189) against the correct [4, 144). Every
co-geoparquet write path disables dictionaries, so this is about what a third-party producer
may hand a reader, and about not being correct only by accident.
"""
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.spans import _attribute_span, _eligible_attribute_columns


@pytest.fixture
def dict_encoded(tmp_path):
    t = pa.table({"class": pa.array(["residential", "commercial"] * 500),
                  "height": pa.array([1.5] * 1000)})
    p = tmp_path / "d.parquet"
    pq.write_table(t, p, row_group_size=500, use_dictionary=True)
    return p


def test_span_covers_the_dictionary_page(dict_encoded):
    md = pq.ParquetFile(dict_encoded).metadata
    for rg in range(md.num_row_groups):
        for ci in range(md.row_group(rg).num_columns):
            cc = md.row_group(rg).column(ci)
            assert cc.dictionary_page_offset is not None, "fixture must be dictionary-encoded"
            offset, length = _attribute_span(md, rg, ci)
            assert offset == cc.dictionary_page_offset
            assert length == cc.total_compressed_size
            # The naive range would start after the dictionary and end past the chunk.
            assert offset < cc.data_page_offset


def test_span_falls_back_to_the_data_page_when_there_is_no_dictionary(tmp_path):
    t = pa.table({"height": pa.array([1.5] * 100)})
    p = tmp_path / "n.parquet"
    pq.write_table(t, p, use_dictionary=False)
    md = pq.ParquetFile(p).metadata
    cc = md.row_group(0).column(0)
    assert cc.dictionary_page_offset is None
    assert _attribute_span(md, 0, 0) == (cc.data_page_offset, cc.total_compressed_size)


def test_eligible_columns_exclude_geometry_and_the_reserved_columns():
    schema = pa.schema([
        pa.field("class", pa.string()),
        pa.field("height", pa.float64()),
        pa.field("lod_level", pa.uint8()),
        pa.field("vertex_err", pa.list_(pa.uint8())),
        pa.field("tags", pa.list_(pa.string())),
        pa.field("geometry", pa.struct([("x", pa.float64()), ("y", pa.float64())])),
    ])
    # `tags` is nested and therefore not addressable; the rest of the exclusions are by name.
    assert _eligible_attribute_columns(schema, "geometry") == ["class", "height"]


def test_eligible_columns_can_be_narrowed_to_a_requested_set():
    schema = pa.schema([pa.field("class", pa.string()), pa.field("height", pa.float64())])
    assert _eligible_attribute_columns(schema, "geometry", requested=["height"]) == ["height"]
    assert _eligible_attribute_columns(schema, "geometry", requested=[]) == []
