"""Two output encodings. compact must stay byte-identical to what shipped."""
import json

import pyarrow.parquet as pq
import pytest

from cogp.manifest.format import read_manifest


def test_compact_output_has_int32_xy_columns(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "c.parquet", compact=True)
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert str(s.field("x").type) == "int32"
    assert str(s.field("y").type) == "int32"


def test_geoarrow_output_has_a_struct_geometry_column(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert "geometry" in s.names
    t = s.field("geometry").type
    assert str(t.field(0).type) == "double" and str(t.field(1).type) == "double"


def test_geoarrow_output_carries_geo_file_metadata(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    meta = pq.ParquetFile(r.parquet).metadata.metadata
    assert b"geo" in meta
    assert json.loads(meta[b"geo"])["primary_column"] == "geometry"


def test_compact_output_carries_no_geo_metadata(tmp_path, geoparquet_points):
    """compact is deliberately not GeoParquet; claiming otherwise would mislead readers."""
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "c.parquet", compact=True)
    assert b"geo" not in (pq.ParquetFile(r.parquet).metadata.metadata or {})


@pytest.mark.parametrize("compact,expected", [(True, "compact"), (False, "geoarrow")])
def test_manifest_header_records_the_encoding(tmp_path, geoparquet_points, compact, expected):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / f"{expected}.parquet", compact=compact)
    assert read_manifest(str(r.manifest)).header["encoding"] == expected


def test_geoarrow_is_larger_than_compact(tmp_path, geoparquet_points):
    """The trade is real and should be visible: standards compliance costs bytes."""
    import cogp
    c = cogp.build(geoparquet_points, tmp_path / "c.parquet", compact=True)
    g = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    assert g.parquet_bytes > c.parquet_bytes
