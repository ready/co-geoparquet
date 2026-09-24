"""Reading a GeoParquet source and writing an artifact.

Read side: `reader.py`'s `GeoParquetReader` holds one source file, its DuckDB
connection and its resolved geometry column, picks that column and validates the
CRS (`geometry_column_of`, `_check_crs`), and computes the cheap per-feature
metadata (`feature_metadata`, reached as `GeoParquetReader.sidecar()`) a
line/polygon build ranks and sorts by, without decoding geometry; `geometry.py`'s
`GeoArrowGeometry` decodes a batch's WKB into per-feature coordinates, vertex
counts and stats. `duckdb.py`'s `connect()` is the one place that configures a
connection for all of them.

Write side: `writer.py` holds the Parquet write options and the manifest-layer
assembly shared by both builders; `footer.py` copies the written file's own
schema back out for the manifest's footer-free header.
"""
