"""The sidecar manifest format: GPQM3 (format.py).

A binary directory over a Hilbert-sorted Parquet file: for each layer and row group,
which Hilbert range it covers and which byte range holds its coordinate columns."""
