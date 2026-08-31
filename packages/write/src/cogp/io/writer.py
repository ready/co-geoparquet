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

    Kept hand-rolled rather than delegated to `geoarrow-pyarrow`'s own GeoParquet
    metadata (investigated, not used): its public route,
    `geoarrow.pyarrow.io.write_geoparquet_table`, only produces the `geo` dict as
    a side effect of actually writing a Parquet file — exactly the "write a
    throwaway file and read it back" hack this was checked against. Its private
    `_geoparquet_metadata_from_schema` builds the dict with no write, but (a)
    always adds `"crs": None`, which — per the note above — is not the same
    assertion as omitting the key; (b) derives `version` from the encoding
    (`"1.0.0"` for pure WKB, vs. the `"1.1.0"` this pipeline always writes,
    encoding notwithstanding); and (c) only derives `geometry_types` from a
    column that already carries a concrete GeoArrow extension type in its
    schema — our WKB output writes the unwrapped flat-binary storage, so that
    column never has one. Every call site already knows its own `encoding` and
    `geometry_types` exactly (build/vertex.py and build/vertex_stream.py
    additionally cross-validate single-geometry-type consistency across the
    whole file, stricter than what the library infers) and bbox is never
    covered by this path either way — it needs a real aggregate over the
    written data (`_ga.box_agg`), which every build here already computes more
    cheaply from the quantized ints already in memory. Net: delegating would
    trade a private-API dependency plus two silent-behavior-change fields to
    patch back for zero previously-unknown information — not worth it for the
    byte-identical output this format requires.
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


def column_span_single(md, rg_index, ci):
    """(offset, length) for one row group's single leaf column `ci`.

    Same shape as `column_spans` but for a WKB build's one binary `geometry`
    leaf, where there is no y counterpart.
    """
    rg = md.row_group(rg_index)
    c = rg.column(ci)
    assert c.dictionary_page_offset is None, (
        "column_span_single requires dictionary encoding to be disabled")
    return (c.data_page_offset, c.total_compressed_size)


def resolve_leaf_index(md, path):
    """The column index whose full dotted leaf path is exactly `path` (e.g.
    "geometry.x"), NOT `md.schema.names.index(...)`.

    `ParquetSchema.names` lists each leaf column by its own field name, dropping
    the parent struct name -- so a nested `geometry: struct<x, y>` column's `x`
    leaf shows up in that list simply as `"x"`, indistinguishable from a
    top-level passthrough column that happens to also be named `x`. `.index()`
    then returns the FIRST match, which is the passthrough column whenever one
    exists (it is written before `geometry`), silently pointing the manifest's
    byte ranges at the wrong column instead of failing loudly.
    `ParquetColumnSchema.path` carries the full dotted path instead, so this
    matches on that unambiguously.
    """
    for i in range(len(md.schema.names)):
        if md.schema.column(i).path == path:
            return i
    raise ValueError(f"no Parquet leaf column at path {path!r}")


def make_layer(hilbert_starts, row_starts, spans=None, row_counts=None,
              max_extent=None, geom_spans=None):
    """Assemble a Layer with the dtypes manifest.format._FIELDS requires.

    `hilbert_starts` holds one more entry than `row_counts`: the trailing sentinel
    bounds the last row group. Exactly one of `spans` (GeoArrow: an iterable of
    the 4-tuples `column_spans` returns, one per row group) or `geom_spans` (WKB:
    an iterable of the 2-tuples `column_span_single` returns) must be given.
    """
    if (spans is None) == (geom_spans is None):
        raise ValueError("make_layer requires exactly one of spans or geom_spans")

    extra = {}
    if max_extent is not None:
        extra["max_extent"] = np.array(max_extent, dtype=np.int64)

    if spans is not None:
        spans = list(spans)
        if spans:
            ox, lx, oy, ly = (list(v) for v in zip(*spans))
        else:
            ox, lx, oy, ly = [], [], [], []
        extra.update(
            byte_offset_x=np.array(ox, dtype=np.int64),
            byte_length_x=np.array(lx, dtype=np.int32),
            byte_offset_y=np.array(oy, dtype=np.int64),
            byte_length_y=np.array(ly, dtype=np.int32),
        )
    else:
        geom_spans = list(geom_spans)
        if geom_spans:
            og, lg = (list(v) for v in zip(*geom_spans))
        else:
            og, lg = [], []
        extra.update(
            byte_offset_geom=np.array(og, dtype=np.int64),
            byte_length_geom=np.array(lg, dtype=np.int32),
        )

    return Layer(
        hilbert_start=np.array(hilbert_starts, dtype=np.int64),
        row_start=np.array(row_starts, dtype=np.int64),
        row_count=np.array(row_counts, dtype=np.int32),
        **extra,
    )
