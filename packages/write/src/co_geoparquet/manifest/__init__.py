"""The sidecar manifest: GPQM3.

    format.py   the wire format - layers, field sets, the delta+varint codec
    spans.py    reading a written artifact's footer back out into per-row-group byte
                ranges, and assembling them into layers (`ArtifactSpans`, `make_layer`)
    footer.py   copying the written file's own schema for the footer-free header

A binary directory over a Hilbert-sorted Parquet file: for each layer and row group,
which Hilbert range it covers and which byte range holds its coordinate columns."""
