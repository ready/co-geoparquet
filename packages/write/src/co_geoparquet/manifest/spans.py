"""Reading a written artifact's footer back out, for its manifest: per row group, the byte
range of the geometry (and of `vertex_err` and each addressed attribute column), and the
assembly of those ranges into manifest layers.

The dtypes in `make_layer` are a wire contract with `manifest.format.FieldSet`:
byte_length_geom, num_values, row_count and byte_length_verr are int32, everything else
int64. One wrong dtype here would produce a manifest that failed only at read time.
"""
import numpy as np
import pyarrow as pa

from ..columns import LOD_COLUMN, VERTEX_ERR_COLUMN
from .footer import footer_header, geometry_leaf_paths, geometry_schema_elements
from .format import Layer

#: One flat attribute column's Parquet schema subtree, in `parquet_schema`'s form. The same
#: copier the geometry uses -- the spec requires these to be COPIED from the written file's
#: footer rather than reconstructed, so `repetition_type` and any logical annotation are
#: exactly what pyarrow emitted (docs/FORMAT.md, "Attribute columns").
attribute_schema = geometry_schema_elements


def column_spans(md, rg_index, xi, yi):
    """(byte_offset_geom, byte_length_geom, num_values) for one row group's x/y pair.

    `md` is a pyarrow ParquetFile.metadata; xi and yi are column indices.

    ONE span, not two, because pyarrow writes the `x` leaf chunk immediately
    followed by the `y` leaf chunk within a row group - which is why a reader
    always fetched a single range even when manifest 0.1 described two. The span
    runs from x's first data page to the end of y's chunk; a reader recovers the
    boundary between them by walking x's page headers until `num_values` values
    are accounted for (docs/FORMAT.md).

    Adjacency is asserted, not assumed: if pyarrow ever interleaved another
    column's chunk between them, one span would silently cover unrelated bytes.
    """
    rg = md.row_group(rg_index)
    cx, cy = rg.column(xi), rg.column(yi)
    # data_page_offset skips a dictionary page that total_compressed_size still
    # counts, so a dictionary-encoded column would yield byte ranges that are
    # silently wrong at read time. Every writer here sets use_dictionary=False.
    assert cx.dictionary_page_offset is None and cy.dictionary_page_offset is None, (
        "column_spans requires dictionary encoding to be disabled")
    assert cx.data_page_offset + cx.total_compressed_size == cy.data_page_offset, (
        f"row group {rg_index}: the x and y leaf chunks are not adjacent "
        f"(x ends at {cx.data_page_offset + cx.total_compressed_size}, "
        f"y starts at {cy.data_page_offset}), so one span cannot address both")
    # x and y are the two children of one struct, written from the same rows, so
    # their value counts agree by construction. Asserted because `num_values` is
    # what a reader uses to split the span, and a disagreement would put the
    # boundary in the middle of a page.
    assert cx.num_values == cy.num_values, (
        f"row group {rg_index}: x has {cx.num_values} values but y has "
        f"{cy.num_values}")
    length = cy.data_page_offset + cy.total_compressed_size - cx.data_page_offset
    return (cx.data_page_offset, length, cx.num_values)


def _column_span_single(md, rg_index, ci):
    """(byte_offset_geom, byte_length_geom, num_values) for one row group's single
    leaf column `ci`.

    Same 3-tuple `column_spans` returns, for a WKB build's one binary `geometry`
    leaf where there is no y counterpart and so no page walk to do: `num_values`
    equals the row count and the span is the chunk.
    """
    rg = md.row_group(rg_index)
    c = rg.column(ci)
    assert c.dictionary_page_offset is None, (
        "_column_span_single requires dictionary encoding to be disabled")
    return (c.data_page_offset, c.total_compressed_size, c.num_values)


def _verr_length(md, rg_index, vi, span):
    """`byte_length_verr` for one row group: the `vertex_err` leaf chunk's size,
    with the adjacency the manifest relies on ASSERTED rather than assumed.

    `span` is the 3-tuple `column_spans`/`_column_span_single` returned for the
    same row group. The manifest stores no offset for this column because it
    does not need one: the chunk ends exactly where the geometry span begins, so
    `byte_offset_geom - byte_length_verr` addresses it, and a reader that wants
    both fetches `[byte_offset_geom - byte_length_verr, byte_offset_geom +
    byte_length_geom)` as ONE range. That only holds if pyarrow really writes the
    two chunks back to back, which is why `vertex_err` is written as the column
    immediately before `geometry` - and why this asserts it, the same way
    `column_spans` asserts x/y adjacency instead of trusting it.
    """
    byte_offset_geom, _byte_length_geom, _num_values = span
    c = md.row_group(rg_index).column(vi)
    assert c.dictionary_page_offset is None, (
        "_verr_length requires dictionary encoding to be disabled")
    end = c.data_page_offset + c.total_compressed_size
    assert end == byte_offset_geom, (
        f"row group {rg_index}: the {VERTEX_ERR_COLUMN} leaf chunk is not "
        f"adjacent to the geometry span (it ends at {end}, geometry starts at "
        f"{byte_offset_geom}), so byte_offset_geom - byte_length_verr would not "
        "address it")
    return c.total_compressed_size


#: Columns a manifest never addresses as attributes: the geometry column is addressed by
#: `byte_offset_geom`, `vertex_err` by `byte_length_verr`, and the layer index IS the LOD
#: level, so addressing `lod_level` would let a reader pay for a constant it already knows.
_NEVER_ADDRESSED = (VERTEX_ERR_COLUMN, LOD_COLUMN)


def _attribute_span(md, rg_index, ci):
    """(byte_offset, byte_length) of one row group's chunk for column index `ci`.

    The WHOLE chunk, dictionary page included. `data_page_offset` points past a dictionary
    page that `total_compressed_size` still counts, so the naive pair would start after the
    dictionary and run past the end of the chunk, into whatever column follows -- silently,
    since nothing downstream can tell a wrong offset from a right one. Taking the chunk's
    own start makes the range right under either encoding rather than right only because
    every writer here sets `use_dictionary=False`. See docs/FORMAT.md, "Attribute columns".
    """
    c = md.row_group(rg_index).column(ci)
    start = c.dictionary_page_offset
    if start is None:
        start = c.data_page_offset
    return (start, c.total_compressed_size)


def _eligible_attribute_columns(schema_arrow, geometry_column, requested=None):
    """Top-level column names a manifest may address, in schema order.

    Excludes the geometry column and the reserved ones, and any NESTED column: a nested
    column's Parquet `num_values` is its leaf value count rather than its row count, and the
    manifest carries no per-attribute value count to tell the two apart. `requested` narrows
    the result while preserving schema order; `[]` addresses nothing.
    """
    out = []
    for field in schema_arrow:
        if field.name == geometry_column or field.name in _NEVER_ADDRESSED:
            continue
        if pa.types.is_nested(field.type):
            continue
        if requested is not None and field.name not in requested:
            continue
        out.append(field.name)
    return out


def _plan_attribute_columns(out_parquet, md, attribute_offsets):
    """`(names, leaf_indices)` for the attribute columns a manifest will address.

    Resolved from the WRITTEN file: its schema is what the artifact actually carries, and
    the indices are what `_attribute_span` addresses per row group. One helper because all
    four build paths need exactly this and had four copies of it.
    """
    # `md.schema.to_arrow_schema()` rather than re-opening the file for
    # `schema_arrow`: they are equal, and the caller already holds `md`.
    names = _eligible_attribute_columns(
        md.schema.to_arrow_schema(), geometry_column="geometry",
        requested=None if attribute_offsets is None else list(attribute_offsets))
    return names, [_resolve_leaf_index(md, n) for n in names]


def _resolve_leaf_index(md, path):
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


class ArtifactSpans:
    """Every byte range one row group of a written artifact contributes to the manifest.

    All four build paths resolved the same leaf indices and then wrote the same three
    lookups per row group -- the geometry span, the optional `vertex_err` length, and one
    range per addressed attribute column. That was four copies of one thing, and the kind of
    copy where a wrong index produces a manifest that fails only at read time.

    Resolution happens once, here, from the WRITTEN file: leaf paths by their full dotted
    name rather than by `md.schema.names.index("x")`, which drops parent names and would let
    a passthrough attribute column called `x` silently shadow the real coordinate leaf.
    """

    def __init__(self, out_parquet, md, encoding, attribute_offsets=None, vertex_err=False):
        #: The artifact this describes. Held so the header methods below read the file
        #: this object was built from rather than taking the path again.
        self.path = out_parquet
        self.md = md
        self.encoding = encoding
        self.vertex_err = vertex_err
        if encoding == "geoarrow":
            # The two coordinate leaves, by the `.x`/`.y` suffix rather than by position.
            # A file can carry a bare `geometry` leaf as well -- a passthrough WKB column of
            # that name riding through a build that writes its own -- and taking the first
            # two paths would then pick that one. Suffix-matching selects the coordinates
            # whatever else shares the name.
            paths = geometry_leaf_paths(md)
            xs = [p for p in paths if p.endswith(".x")]
            ys = [p for p in paths if p.endswith(".y")]
            if len(xs) != 1 or len(ys) != 1:
                raise ValueError(
                    f"expected exactly one x and one y coordinate leaf under the geometry "
                    f"column, found x={xs} y={ys} in {out_parquet}")
            self._xi = _resolve_leaf_index(md, xs[0])
            self._yi = _resolve_leaf_index(md, ys[0])
        else:
            self._gi = _resolve_leaf_index(md, "geometry")
        if vertex_err:
            (vpath,) = geometry_leaf_paths(md, column=VERTEX_ERR_COLUMN)
            self._vi = _resolve_leaf_index(md, vpath)
        self.attr_names, self._attr_indices = _plan_attribute_columns(
            out_parquet, md, attribute_offsets)

    def span(self, rg_index):
        """`(byte_offset_geom, byte_length_geom, num_values)` for one row group."""
        if self.encoding == "geoarrow":
            return column_spans(self.md, rg_index, self._xi, self._yi)
        return _column_span_single(self.md, rg_index, self._gi)

    def verr(self, rg_index, span):
        """`byte_length_verr`, with the adjacency to `span` asserted."""
        return _verr_length(self.md, rg_index, self._vi, span)

    def attrs(self, rg_index):
        """One `(offset, length)` per addressed attribute column, in header order."""
        return [_attribute_span(self.md, rg_index, ci) for ci in self._attr_indices]

    def geometry_bytes(self):
        """Total compressed bytes of the geometry column across every row group."""
        cols = (self._xi, self._yi) if self.encoding == "geoarrow" else (self._gi,)
        return sum(self.md.row_group(i).column(c).total_compressed_size
                   for i in range(self.md.num_row_groups) for c in cols)


    def attribute_header(self):
        """The `attributes` header entry, or `{}` when nothing is addressed.

        Absent rather than empty when there is nothing to say, the same convention
        `vertex_err` and `lod_column` follow. Each entry carries the column's schema
        subtree so a reader can decode it without the footer.
        """
        if not self.attr_names:
            return {}
        return {"attributes": [
            {"name": n, "parquet_schema": attribute_schema(self.path, column=n)}
            for n in self.attr_names]}

    def footer_columns(self):
        """The top-level columns a supplied footer keeps: the geometry, `vertex_err` when
        the artifact has it, and every addressed attribute column -- what a reader reads.
        `lod_level` is not among them: the layer index IS the level."""
        return ["geometry", *([VERTEX_ERR_COLUMN] if self.vertex_err else []),
                *self.attr_names]

    def supplied_footer_header(self):
        """`parquet_bytes` and `footer` (`manifest/footer.py`'s `footer_header`) for this
        artifact: what lets a reader open the Parquet without reading its footer."""
        return footer_header(self.path, self.footer_columns())

    def footer_free_header(self, bbox, geometry_types, codec):
        """The manifest 0.2 header keys that let a reader decode geometry without
        ever fetching the Parquet footer.

        Written for a hyparquet-based reader (the layers package's former one; it now
        uses `supplied_footer_header` above instead). Such a reader needs a
        `FileMetaData` to read a column: schema tree, plus per
        row group a `ColumnMetaData` with `data_page_offset`, `total_compressed_size`,
        `num_values`, `type`, `path_in_schema` and `codec`. The per-row-group half of
        that comes from the manifest's own span/`num_values` arrays; these four keys
        supply the rest, which is otherwise footer-only. Measured motivation: the
        footer is 10.40 MB for the ca-buildings artifact and 3.42 MB for ca-segments,
        read and thrift-parsed before the first pixel - for offsets the manifest
        already had. Over S3 on the same bytes read both ways that is first pixels at
        699 ms / 10.61 MB against 137 ms / 218 KB (docs/MEASUREMENTS.md).

        `bbox` is the whole artifact's lon/lat extent, previously only in the
        Parquet's `geo` metadata (so also footer-only, so also unavailable for the
        initial `fitToArtifact`). `codec` is recorded rather than assumed even though
        every writer here uses zstd. `parquet_schema` is COPIED from the written
        file's footer (see `manifest/footer.py`) rather than reconstructed, so nullability
        is exactly pyarrow's; ~300 B gzipped.
        """
        return {"bbox": [float(v) for v in bbox],
                "geometry_types": list(geometry_types),
                "codec": codec,
                "parquet_schema": geometry_schema_elements(self.path)}


def make_layer(hilbert_starts, row_starts, spans=None, row_counts=None,
              max_extent=None, byte_length_verr=None, attribute_spans=None):
    """Assemble a Layer with the dtypes manifest.format.FieldSet declares.

    `hilbert_starts` holds one more entry than `row_counts`: the trailing sentinel
    bounds the last row group. `spans` is an iterable of the 3-tuples
    `column_spans` (GeoArrow) or `_column_span_single` (WKB) returns, one per row
    group - the same shape for both encodings, since manifest 0.2 declares one
    field set for both.

    `max_extent` and `byte_length_verr` are the two optional field groups (see
    `manifest.format`): passed when the build writes them, left None otherwise,
    and the caller declares the matching `FieldSet` to `Manifest.write`.
    """
    if spans is None:
        raise ValueError("make_layer requires spans")

    extra = {}
    if max_extent is not None:
        extra["max_extent"] = np.array(max_extent, dtype=np.int64)
    if byte_length_verr is not None:
        extra["byte_length_verr"] = np.array(byte_length_verr, dtype=np.int32)

    spans = list(spans)
    if spans:
        og, lg, nv = (list(v) for v in zip(*spans))
    else:
        og, lg, nv = [], [], []

    layer = Layer(
        hilbert_start=np.array(hilbert_starts, dtype=np.int64),
        row_start=np.array(row_starts, dtype=np.int64),
        row_count=np.array(row_counts, dtype=np.int32),
        byte_offset_geom=np.array(og, dtype=np.int64),
        byte_length_geom=np.array(lg, dtype=np.int32),
        num_values=np.array(nv, dtype=np.int32),
        **extra,
    )
    # `attribute_spans` is one list per addressed column, each holding this layer's
    # (offset, length) pairs in the same row-group order as `spans`. Attached after
    # construction: `Layer` declares a fixed field set and these are indexed by position in
    # `header.attributes`, so they cannot be declared attributes.
    for i, per_group in enumerate(attribute_spans or []):
        offs = [o for o, _ in per_group]
        lens = [n for _, n in per_group]
        setattr(layer, f"byte_offset_attr{i}", np.array(offs, dtype=np.int64))
        setattr(layer, f"byte_length_attr{i}", np.array(lens, dtype=np.int32))
    return layer
