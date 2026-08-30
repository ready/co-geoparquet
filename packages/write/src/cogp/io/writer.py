"""Parquet write options and manifest-layer assembly, shared by every build path.

The dtypes in `make_layer` are a wire contract with `manifest.format._FIELDS`:
byte_length_* and row_count are int32, everything else int64. They lived in three
copies across build/feature.py, build/vertex.py and build/stream.py, where one
wrong dtype would have produced a manifest that failed only at read time.

The three builds still enumerate their own row groups - they differ for real
reasons - and each ends with one make_layer() call.
"""
import numpy as np

from ..manifest.format import Layer

NULL_LEVEL = 255
GEOM_ENCODING = {"x": "DELTA_BINARY_PACKED", "y": "DELTA_BINARY_PACKED"}
WRITE_OPTS = dict(compression="zstd", use_dictionary=False,
                  data_page_version="2.0", column_encoding=GEOM_ENCODING)


def column_spans(md, rg_index, xi, yi):
    """(offset_x, length_x, offset_y, length_y) for one row group.

    `md` is a pyarrow ParquetFile.metadata; xi and yi are column indices.
    """
    rg = md.row_group(rg_index)
    cx, cy = rg.column(xi), rg.column(yi)
    return (cx.data_page_offset, cx.total_compressed_size,
            cy.data_page_offset, cy.total_compressed_size)


def make_layer(hilbert_starts, row_starts, spans, row_counts, max_extent=None):
    """Assemble a Layer with the dtypes manifest.format._FIELDS requires.

    `hilbert_starts` holds one more entry than `row_counts`: the trailing sentinel
    bounds the last row group. `spans` is an iterable of the 4-tuples column_spans
    returns, one per row group.
    """
    spans = list(spans)
    if spans:
        ox, lx, oy, ly = (list(v) for v in zip(*spans))
    else:
        ox, lx, oy, ly = [], [], [], []

    extra = {}
    if max_extent is not None:
        extra["max_extent"] = np.array(max_extent, dtype=np.int64)

    return Layer(
        hilbert_start=np.array(hilbert_starts, dtype=np.int64),
        row_start=np.array(row_starts, dtype=np.int64),
        byte_offset_x=np.array(ox, dtype=np.int64),
        byte_length_x=np.array(lx, dtype=np.int32),
        byte_offset_y=np.array(oy, dtype=np.int64),
        byte_length_y=np.array(ly, dtype=np.int32),
        row_count=np.array(row_counts, dtype=np.int32),
        **extra,
    )
