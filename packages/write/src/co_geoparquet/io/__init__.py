"""Reading a GeoParquet source and writing an artifact.

Read side: `reader.py`'s `GeoParquetReader` holds one source file, its DuckDB
connection and its resolved geometry column, picks that column and validates the
CRS (`geometry_column_of`, `_check_crs`), and exposes the cheap per-feature table
(`GeoParquetReader.sidecar()`, SQL from `lod.py`) a line/polygon build ranks and
sorts by; `geometry.py`'s `GeoArrowGeometry` decodes a batch's WKB for writing.
`duckdb.py`'s `connect()` is the one place that configures a connection.

Write side: `writer.py` holds what a written artifact must look like - its Parquet
write options, `geo` metadata, and the input columns it refuses to overwrite.
Column names are `columns.py`; the manifest's byte ranges are `manifest/spans.py`.
"""
