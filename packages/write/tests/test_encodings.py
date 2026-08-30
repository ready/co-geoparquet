"""GeoParquet is the only output encoding now. compact (quantized x/y: int32,
not GeoParquet) was removed — see docs/... task-5 report for the rationale.
These tests assert the surviving GeoArrow output is correct.
"""
import json

import pyarrow.parquet as pq

from cogp.manifest.format import read_manifest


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


def test_manifest_header_records_the_encoding(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    assert read_manifest(str(r.manifest)).header["encoding"] == "geoarrow"
