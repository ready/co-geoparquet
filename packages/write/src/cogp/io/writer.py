"""Parquet write options and manifest-layer assembly.

WRITE_OPTS is the quantized int32 x/y encoding, used only by build/stream.py now
that build/feature.py writes GeoArrow-encoded GeoParquet unconditionally (see
GEOARROW_WRITE_OPTS). build/vertex.py writes a `seq` column instead of `x`/`y`
and uses its own encoding.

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

GEOARROW_WRITE_OPTS = dict(
    compression="zstd", use_dictionary=False, data_page_version="2.0",
    column_encoding={"geometry.x": "BYTE_STREAM_SPLIT",
                     "geometry.y": "BYTE_STREAM_SPLIT"})


def geo_metadata(bbox, encoding="point", geometry_types=("Point",)):
    """GeoParquet 1.1 `geo` file metadata for a GeoArrow-encoded geometry column.

    Defaults describe the point path unchanged. build/vertex.py passes the real
    covering encoding ("linestring", "polygon", "multipolygon", ...) and
    `geometry_types` for whatever GeoArrow actually produced.

    No `crs` key: per the GeoParquet spec, an absent `crs` defaults to OGC:CRS84,
    which is exactly what this pipeline produces — `core/quantize.py` quantizes
    and de-quantizes lon/lat degrees. An explicit `"crs": None` would instead mean
    "no CRS asserted", which understates what we actually know here.
    """
    return {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {
                "encoding": encoding,
                "geometry_types": list(geometry_types),
                "bbox": list(bbox)}}}


def column_spans(md, rg_index, xi, yi):
    """(offset_x, length_x, offset_y, length_y) for one row group.

    `md` is a pyarrow ParquetFile.metadata; xi and yi are column indices.
    """
    rg = md.row_group(rg_index)
    cx, cy = rg.column(xi), rg.column(yi)
    # data_page_offset skips a dictionary page that total_compressed_size still
    # counts, so a dictionary-encoded column would yield byte ranges that are
    # silently wrong at read time. Every writer here sets use_dictionary=False.
    assert cx.dictionary_page_offset is None and cy.dictionary_page_offset is None, (
        "column_spans requires dictionary encoding to be disabled")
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
