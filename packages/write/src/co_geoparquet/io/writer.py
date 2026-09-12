"""Parquet write options and manifest-layer assembly.

`WKB_WRITE_OPTS` and `geoarrow_write_opts()` are the two Parquet write-option sets this
writer produces, defined once here rather than per builder, since `build/density_builder.py` and
`build/feature_builder.py` both need identical options for the same encoding.

The dtypes in `make_layer` are a wire contract with `manifest.format.FieldSet`:
byte_length_geom, num_values, row_count and byte_length_verr are int32, everything
else int64. One wrong dtype here would produce a manifest that failed only at read time.

The two builders still enumerate their own row groups - they differ for real
reasons - and each ends with one make_layer() call.
"""
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..manifest.format import Layer
from .footer import geometry_leaf_paths, geometry_schema_elements

#: One flat attribute column's Parquet schema subtree, in `parquet_schema`'s form. The same
#: copier the geometry uses -- the spec requires these to be COPIED from the written file's
#: footer rather than reconstructed, so `repetition_type` and any logical annotation are
#: exactly what pyarrow emitted (docs/FORMAT.md, "Attribute columns").
attribute_schema = geometry_schema_elements

NULL_LEVEL = 255

#: Name of the optional per-row LOD column (`BuildConfig.lod_column`, off by
#: default). Named once here because all four builders write it, all four have to
#: refuse to shadow an input column of the same name, and `check_lod_column_free`
#: below is the shared half of that rule.
LOD_COLUMN = "lod_level"

#: Name of the optional per-vertex Douglas-Peucker importance column
#: (`VertexConfig.vertex_err`, off by default). Written by the two geometry
#: builders only - a point has no vertex error - and always as the column
#: IMMEDIATELY BEFORE `geometry`, so its chunk is physically contiguous with the
#: geometry span and a reader fetches both in one range (see `_verr_length` and
#: docs/FORMAT.md's "vertex_err" section).
VERTEX_ERR_COLUMN = "vertex_err"

#: Internal columns FeaturePipeline appends to carry quantized coordinates and the
#: Hilbert index into the low-level builder (build/density_builder.py).
#: Reserved so they can never collide with a passthrough attribute column from
#: the input GeoParquet - `x` and `y` in particular are extremely common
#: attribute names, and a plain "x"/"y" collision either crashes
#: (ArrowInvalid: Multiple matches for FieldRef.Name(x)) or, worse, resolves
#: silently to the wrong column later on. See this module's own
#: `_resolve_leaf_index` for the other half of this fix.
COGP_X = "__cogp_x"
COGP_Y = "__cogp_y"
COGP_HILBERT = "__cogp_hilbert"
# The SOURCE lon/lat, carried through so the writer never has to reconstruct a coordinate
# from its quantized form. `__cogp_x`/`__cogp_y` are index inputs -- they feed the Hilbert
# key and the density quota, both of which work in grid space -- and they are lossy by
# construction (18.7mm). Writing the de-quantized grid value back out made every point
# artifact unfaithful to its source for no benefit: the output is float64 either way, so it
# was paying 16 bytes per vertex to store ~31 bits per axis. See build/feature_builder.py, which
# reads source coordinates directly and is bit-faithful as a result.
COGP_LON = "__cogp_lon"
COGP_LAT = "__cogp_lat"
RESERVED_PREFIX = "__cogp_"

#: The manifest header value that declares the column's encoding, written
#: verbatim under the `vertex_err` key and absent when the column is off. A dict
#: rather than a bare `true` because the quantisation is the part a reader has to
#: know: `log2x8` is `core.simplify.quantize_errors`, `grid` says the errors were
#: measured on the order-31 quantized grid (`core/quantize.py`), not in degrees -
#: which is what makes one tolerance mean the same thing at every latitude.
VERTEX_ERR_HEADER = {"encoding": "log2x8", "units": "grid"}

#: Parquet write options for a WKB artifact, and for the geometry pipeline generally: one
#: binary leaf, so there is no per-leaf `column_encoding` to set. `geoarrow_write_opts()`
#: below adds BYTE_STREAM_SPLIT for the two float64 coordinate leaves. Defined once here
#: rather than per builder, so the two builders can't drift apart on it.
WKB_WRITE_OPTS = dict(compression="zstd", use_dictionary=False, data_page_version="2.0")

#: The two geometry encodings this writer produces. Checked by every entry point, so it
#: lives in one place rather than being re-spelled in four.
VALID_ENCODINGS = ("geoarrow", "wkb")

#: Hidden per-row LOD level column carried through a streaming sort and dropped before the
#: artifact is written. Shared by both streaming builders.
LEVEL_COLUMN = "_lv"

def geoarrow_write_opts(schema, geometry_column="geometry"):
    """`WKB_WRITE_OPTS` plus BYTE_STREAM_SPLIT on the float64 coordinate leaves.

    The leaf paths are READ FROM `schema` rather than spelled here, because pyarrow
    SILENTLY IGNORES a `column_encoding` key that matches no leaf - the file still
    writes, just without the encoding. Measured on a 5,000-row struct column: 839 bytes
    with the right paths, 2,110 with wrong ones, and no error either way. Hard-coding
    `geometry.x` would therefore turn any change in GeoArrow's nesting, or any geometry
    column not called `geometry`, into a silent 2.5x size regression.

    Raises instead, so the failure is a stopped build rather than a bigger artifact.
    """
    leaves = [f"{f}" for f in _float_leaf_paths(schema, geometry_column)]
    if not leaves:
        raise ValueError(
            f"no float64 coordinate leaves under {geometry_column!r} in the schema "
            f"about to be written: {schema.names}. BYTE_STREAM_SPLIT could not be "
            "applied, and pyarrow would accept that silently - refusing instead.")
    return dict(WKB_WRITE_OPTS,
                column_encoding={leaf: "BYTE_STREAM_SPLIT" for leaf in leaves})


def _float_leaf_paths(schema, geometry_column):
    """Dotted paths of the float64 leaves under `geometry_column`, in schema order.

    Walks the arrow type rather than assuming `x`/`y`: a GeoArrow coordinate struct is
    `x`/`y` today, but the encoding applies to whatever float64 leaves the column has.
    """
    try:
        field = schema.field(geometry_column)
    except KeyError:
        return []

    out = []

    def walk(f, path):
        t = f.type
        if pa.types.is_struct(t):
            for i in range(t.num_fields):
                walk(t.field(i), f"{path}.{t.field(i).name}")
        elif pa.types.is_list(t) or pa.types.is_large_list(t):
            walk(t.value_field, f"{path}.{t.value_field.name}")
        elif pa.types.is_float64(t):
            out.append(path)

    walk(field, geometry_column)
    return out


def _check_column_free(names, column, flag):
    """Shared half of the two opt-in column collision rules below."""
    if column in names:
        raise ValueError(
            f"the input already has a column named {column!r}, and "
            f"{flag}=True would write co-geoparquet's own column over it. Rename the "
            f"input column, or build without {flag} (the default), which "
            "passes it through untouched."
        )


def check_geometry_column_free(names):
    """Refuse to write the output `geometry` column over an input column of the same name.

    Unlike `lod_level` and `vertex_err`, which are opt-in, `geometry` is ALWAYS written, so
    there is no flag to turn off and no condition to check. A staging file that still
    carries a passthrough column called `geometry` used to produce an artifact with TWO
    columns of that name -- pyarrow allows it, every reader then picks one arbitrarily, and
    nothing said so. `FeaturePipeline` drops the input geometry column before staging, so
    this is reachable only by calling a builder directly with a file that did not.
    """
    if list(names).count("geometry") > 0:
        raise ValueError(
            "the input already has a column named 'geometry', and the writer always writes "
            "its own, which would leave two columns of that name in the output. Drop or "
            "rename the input column first -- `FeaturePipeline` does this for you."
        )


def check_lod_column_free(names, lod_column):
    """Refuse to write `lod_level` over an input column of the same name.

    Only when the column is actually being written (`lod_column=True`): appending
    ours next to theirs leaves two `lod_level` fields in the schema - which is
    what the writers used to do, silently - and overwriting theirs would lose
    their data. Both are worse than stopping.

    With `lod_column=False` (the default) there is nothing to collide with, so a
    user column happening to be called `lod_level` is just another passthrough
    attribute and travels through untouched.
    """
    if lod_column:
        _check_column_free(names, LOD_COLUMN, "lod_column")


def check_vertex_err_free(names, vertex_err):
    """Same rule as `check_lod_column_free`, for `vertex_err`.

    Same reasoning, and the same asymmetry: off (the default) a user column
    called `vertex_err` is an ordinary passthrough attribute, on it is a
    collision this refuses rather than resolves.
    """
    if vertex_err:
        _check_column_free(names, VERTEX_ERR_COLUMN, "vertex_err")


def geo_metadata(bbox, encoding="point", geometry_types=("Point",)):
    """GeoParquet 1.1 `geo` file metadata for a GeoArrow-encoded geometry column.

    Defaults describe the point path unchanged. build/feature_builder.py passes the real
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
    `geometry_types` exactly (build/feature_builder.py additionally cross-validates
    single-geometry-type consistency across the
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

    def footer_free_header(self, bbox, geometry_types, codec):
        """The manifest 0.2 header keys that let a reader decode geometry without
        ever fetching the Parquet footer.

        `hyparquet` needs a `FileMetaData` to read a column: schema tree, plus per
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
        file's footer (see `io/footer.py`) rather than reconstructed, so nullability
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
