"""What a written artifact must look like: its Parquet write options, its `geo` metadata,
and the input columns it refuses to overwrite.

`WKB_WRITE_OPTS` and `geoarrow_write_opts()` are the two Parquet write-option sets, defined
once here so the two builders cannot drift apart on them. Column names live in
`columns.py`; reading byte ranges back out of the written file, for the manifest, is
`manifest/spans.py`.
"""
import pyarrow as pa

from ..columns import LOD_COLUMN, VERTEX_ERR_COLUMN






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
    there is no flag to turn off and no condition to check. An input that still carries a
    passthrough column called `geometry` used to produce an artifact with TWO columns of
    that name -- pyarrow allows it, every reader then picks one arbitrarily, and nothing
    said so. A point build's `PointSource` drops the primary geometry column, so this
    catches a second column of that name, or a builder called directly with one.
    """
    if list(names).count("geometry") > 0:
        raise ValueError(
            "the input already has a column named 'geometry', and the writer always writes "
            "its own, which would leave two columns of that name in the output. Drop or "
            "rename the input column first -- `PointPipeline` does this for you."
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

    Defaults describe the point path unchanged. build/geometry_builder.py passes the real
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
    `geometry_types` exactly (build/geometry_builder.py additionally cross-validates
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
