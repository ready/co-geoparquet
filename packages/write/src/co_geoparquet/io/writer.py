"""GeoParquet metadata and the input columns the artifact writer refuses to overwrite."""
import json

import pyarrow as pa

from .._writer import carried_metadata, output_geo_metadata
from ..columns import LOD_COLUMN, VERTEX_ERR_COLUMN






#: The manifest header value that declares the column's encoding, written
#: verbatim under the `vertex_err` key and absent when the column is off. A dict
#: rather than a bare `true` because the quantisation is the part a reader has to
#: know: `log2x8` is `core.simplify.quantize_errors`, `grid` says the errors were
#: measured on the order-31 quantized grid (`core/quantize.py`), not in degrees -
#: which is what makes one tolerance mean the same thing at every latitude.
VERTEX_ERR_HEADER = {"encoding": "log2x8", "units": "grid"}

#: The two geometry encodings this writer produces. Checked by every entry point, so it
#: lives in one place rather than being re-spelled in four.
VALID_ENCODINGS = ("geoarrow", "wkb")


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


def _element_named(t):
    """`t` with every list child field named `element`, Arrow's default.

    GeoArrow's list nesting carries child names (`rings`, `vertices`, ...) that depend on
    which decoder built the array; they reach the file only through the `ARROW:schema`
    entry, not the Parquet schema. One fixed name keeps a build's bytes independent of
    the decode path, and equal to the native writer's, which uses Arrow's default.
    """
    if pa.types.is_list(t):
        child = t.value_field
        return pa.list_(child.with_name("element").with_type(_element_named(child.type)))
    return t


def conform_to_source(table, source_schema, source_geometry):
    """A row group as written, made faithful to the source it came from.

    `table` is a builder's output: its `geo` metadata holds only what the writer decides
    (`encoding`, `geometry_types`, `bbox`). This applies the rules the native build uses
    too (`rust/src/geo_metadata.rs`, through `_writer`), so the two writers cannot drift:

    - `geo`: the source's, every other field copied as is - `crs` (absent stays absent),
      `edges`, `orientation`, `epoch`, `covering`, and fields no GeoParquet version
      defines yet.
    - file metadata: every source key except the ones describing the source's own layout.
    - attributes: each passthrough column takes its source field back - type and field
      metadata. The DuckDB pass in between can return an equal value under another type:
      a dictionary column as plain strings, a `timestamp[tz=UTC]` in the session's zone.
      The cast restores the source's type without changing a value.
    """
    meta = source_schema.metadata or {}
    own = json.loads(table.schema.metadata[b"geo"])["columns"]["geometry"]
    source_geo = meta.get(b"geo")
    geo = output_geo_metadata(source_geo.decode() if source_geo else None, source_geometry,
                              own["encoding"], own["geometry_types"], own.get("bbox"))
    carried = carried_metadata({k.decode(): v.decode() for k, v in meta.items()})

    source_names = set(source_schema.names) - {source_geometry}
    fields = [source_schema.field(f.name) if f.name in source_names
              else f.with_type(_element_named(f.type)) if f.name == "geometry"
              else f
              for f in table.schema]
    return table.cast(pa.schema(fields)).replace_schema_metadata({**carried, "geo": geo})
