"""A written Parquet file's schema elements, read through fastparquet.

Manifest 0.2's `parquet_schema` header key describes the geometry column's schema
subtree without the footer (see docs/FORMAT.md); it was introduced so a reader
built on hyparquet could synthesize column metadata from it. The package's own
reader now uses the embedded trimmed `footer` instead (`trimmed_footer` below),
but `parquet_schema` is still written and still read for the geometry encoding.
The spec is explicit that the value is *copied* from the written
file's footer rather than reconstructed, so nullability - `repetition_type` - is
exactly what pyarrow emitted, not what we believe it should have emitted.

pyarrow has no API for that. `ParquetSchema.column(i)` exposes only the LEAF
columns (physical type, logical type, path, definition/repetition depth); the
intermediate group elements that carry the LIST annotations and the per-node
`repetition_type` are visible only in `str(schema)`'s pretty-printed text, and
`to_arrow_schema()` is a reconstruction by definition.

fastparquet does expose them: `ParquetFile.schema.schema_elements` is the footer's
own `list<SchemaElement>`, the same array hyparquet's `parquetMetadata` maps to its
`SchemaElement[]`. It reads the footer only - row groups are not decoded - which
matters because a production artifact has tens of thousands of them.

What this module still owns is the TRANSLATION. fastparquet returns thrift-native
values: enums as integers, `logicalType` as a union object with one variant set.
Manifest 0.2 carries names, not numbers, and the mapping below is the wire format -
field names and enum spellings match hyparquet's `parquetMetadata` output exactly
(`src/metadata.js`, `src/constants.js`), which is the naming the format adopted:
`{name, repetition_type, type, num_children, converted_type, logical_type}`,
absent keys omitted, so a hyparquet-based reader can use the emitted list as a
`FileMetaData.schema` verbatim.
"""
import base64
import gzip
import json
import os
import struct

import fastparquet
from fastparquet import parquet_thrift
import pyarrow.parquet as pq

from .thrift import decode_struct, encode_struct

#: int -> name for the three thrift enums a `SchemaElement` carries, taken from
#: fastparquet's own definitions rather than restated here. Manifest 0.2 emits these
#: by NAME so a reader never has to know the numbers (hyparquet's `constants.js`
#: uses the same spellings) - but the numbering is the Parquet spec's, not ours, and
#: a spec that gains a type should bring it in through a fastparquet upgrade rather
#: than through an edit here.
def _enum_names(enum):
    return {v: k for k, v in vars(enum).items()
            if isinstance(v, int) and not k.startswith("_")}


_PARQUET_TYPES = _enum_names(parquet_thrift.Type)
_REPETITION_TYPES = _enum_names(parquet_thrift.FieldRepetitionType)
_CONVERTED_TYPES = _enum_names(parquet_thrift.ConvertedType)


def _set_variant(union):
    """`(name, value)` of the single variant a thrift union sets, or `(None, None)`.

    A union arrives with every variant present and all but one `None`.
    """
    for name in dir(union):
        if name.startswith("_"):
            continue
        value = getattr(union, name, None)
        if value is not None:
            return name, value
    return None, None


def _is_union(value):
    """Whether a decoded field is itself a union - every member `None` bar one, and
    that one carrying no fields of its own (`TimeUnit`'s MILLIS/MICROS/NANOS)."""
    return (isinstance(value, dict) and value
            and all(v is None or v == {} for v in value.values())
            and sum(v is not None for v in value.values()) == 1)


def _logical_type(raw):
    """A thrift `LogicalType` union -> hyparquet's `logical_type` object shape.

    hyparquet's `logicalType()` (src/metadata.js) maps each variant to a tagged
    object whose keys are the variant's own thrift field names, which is exactly what
    fastparquet's `_asdict()` returns - so the parameterised variants (TIMESTAMP,
    TIME, INTEGER, DECIMAL) need no per-variant code, only their nested `TimeUnit`
    union resolved to its name.
    """
    if raw is None:
        return None
    name, value = _set_variant(raw)
    if name is None:
        return None
    out = {"type": name}
    for field, fv in (value._asdict() if hasattr(value, "_asdict") else {}).items():
        out[field] = _set_variant_name(fv) if _is_union(fv) else fv
    return out


def _set_variant_name(union_dict):
    """The name of the single variant a decoded union dict sets."""
    return next(k for k, v in union_dict.items() if v is not None)


def _element(raw):
    """One fastparquet `SchemaElement` -> hyparquet's dict shape, absent keys omitted.

    Only the six keys manifest 0.2 declares are carried. `type_length`, `scale`
    and `precision` belong to FIXED_LEN_BYTE_ARRAY and DECIMAL columns, which no
    co-geoparquet geometry column is; a file that set one would be a schema this
    format has never written, so it raises rather than dropping information a
    reader would then need. `field_id` IS dropped silently - pyarrow leaves it
    unset and nothing decodes it.
    """
    for attr, what in (("type_length", "type_length"), ("scale", "scale"),
                       ("precision", "precision")):
        if getattr(raw, attr, None) is not None:
            raise ValueError(
                f"Parquet schema element {raw.name!r} sets {what}, which "
                "manifest 0.2's parquet_schema does not carry")
    name = raw.name
    out = {"name": name.decode() if isinstance(name, bytes) else name}
    if raw.repetition_type is not None:
        out["repetition_type"] = _REPETITION_TYPES[raw.repetition_type]
    if raw.type is not None:
        out["type"] = _PARQUET_TYPES[raw.type]
    if raw.num_children is not None:
        out["num_children"] = raw.num_children
    if raw.converted_type is not None:
        out["converted_type"] = _CONVERTED_TYPES[raw.converted_type]
    lt = _logical_type(raw.logicalType)
    if lt is not None:
        out["logical_type"] = lt
    return out


def schema_elements(path):
    """Every `SchemaElement` of `path`'s footer, depth-first, root first.

    The same list, in the same order, with the same key names and enum spellings
    that hyparquet's `parquetMetadata(...).schema` produces for the same file.
    """
    els = fastparquet.ParquetFile(str(path)).schema.schema_elements
    if not els:
        raise ValueError(f"{path}: footer carries no schema")
    return [_element(e) for e in els]


def _subtree_end(elements, start):
    """Index one past the depth-first subtree rooted at `elements[start]`.

    `num_children` is the only structure the flat list carries, so walking it is
    the only way to find where a column's subtree ends - the same walk
    hyparquet's `schemaTree` does.
    """
    end = start + 1
    remaining = elements[start].get("num_children", 0)
    while remaining:
        remaining -= 1
        remaining += elements[end].get("num_children", 0)
        end += 1
    return end


def geometry_schema_elements(path, column="geometry"):
    """The `parquet_schema` value manifest 0.2 writes: `column`'s subtree, plus a
    root that declares only it.

    A self-contained hyparquet schema list, not a bare fragment: element 0 is the
    file's own root group with `num_children` rewritten to 1, so a reader can hand
    the list straight to hyparquet as `FileMetaData.schema` and resolve
    `path_in_schema` against it. Every other top-level column - `lod_level` and
    any passthrough attributes - is left out on purpose: manifest 0.2's span
    covers geometry only, and the layer index already IS the LOD level, so a
    reader must never read that column (docs/FORMAT.md).
    """
    els = schema_elements(path)
    root = els[0]
    # The root's direct children are the top-level columns; skip whole subtrees
    # to walk them, since the flat list interleaves their descendants.
    i = 1
    for _ in range(root.get("num_children", 0)):
        end = _subtree_end(els, i)
        if els[i]["name"] == column:
            return [dict(root, num_children=1)] + els[i:end]
        i = end
    raise ValueError(f"{path} has no top-level column named {column!r}")


def geometry_leaf_paths(md, column="geometry"):
    """Dotted leaf paths under `column`, in file order.

    The order the manifest's span assumes: for GeoArrow that is the `x` leaf then
    the `y` leaf, written adjacently, which is why one byte range addresses both.
    Used to assert that assumption rather than trust it.

    Takes the already-read `FileMetaData` rather than a path: every caller holds one,
    and re-opening the artifact to fetch it again parses its footer a second time -
    which on a production artifact is tens of thousands of row groups.
    """
    prefix = column + "."
    return [md.schema.column(i).path for i in range(len(md.schema.names))
            if md.schema.column(i).path == column
            or md.schema.column(i).path.startswith(prefix)]


# --- the supplied footer ------------------------------------------------------------------
#
# Thrift field ids from the Parquet spec (parquet.thrift). Only the ids this trim touches.

#: FileMetaData
_FMD_SCHEMA, _FMD_ROW_GROUPS, _FMD_KEY_VALUE, _FMD_COLUMN_ORDERS = 2, 4, 5, 7
#: SchemaElement
_SE_NAME, _SE_NUM_CHILDREN = 4, 5
#: RowGroup: `sorting_columns` indexes the FULL file's leaves, so it cannot survive a trim.
_RG_COLUMNS, _RG_SORTING_COLUMNS = 1, 4
#: ColumnChunk: `meta_data`, and the page-index locations a trimmed footer clears (the
#: index stays in the file; a reader that wants it reads the file's own footer).
_CC_META = 3
_CC_INDEX = (4, 5, 6, 7)
#: ColumnMetaData: `path_in_schema`, and what a trimmed footer clears -- `statistics`,
#: `encoding_stats`, the bloom filter location, `size_statistics` and
#: `geospatial_statistics`. Statistics are most of a production footer's bytes, and a
#: viewport reader never consults them: the manifest's Hilbert ranges do that job.
_CMD_PATH = 3
_CMD_STATS = (12, 13, 14, 15, 16, 17)
#: KeyValue
_KV_KEY = 1

#: The only key-value metadata a trimmed footer keeps. `geo` is what a reader takes the
#: geometry column, encoding and bbox from. `ARROW:schema` is dropped: it describes EVERY
#: column of the file, so next to a trimmed schema it would name columns the footer no
#: longer has.
FOOTER_KEEP_METADATA = (b"geo",)


def raw_footer(path):
    """The bare thrift `FileMetaData` bytes at the end of the Parquet file `path`."""
    with open(path, "rb") as fh:
        fh.seek(-8, os.SEEK_END)
        tail = fh.read(8)
        if tail[4:] != b"PAR1":
            raise ValueError(f"{path} does not end in PAR1 (encrypted or not Parquet)")
        (n,) = struct.unpack("<I", tail[:4])
        fh.seek(-8 - n, os.SEEK_END)
        return fh.read(n)


def _top_level_subtrees(schema):
    """`(name, start, end)` per top-level column, `schema[start:end]` being its subtree."""
    out = []
    i = 1
    for _ in range(schema[0].get(_SE_NUM_CHILDREN, 0)):
        end = i + 1
        remaining = schema[i].get(_SE_NUM_CHILDREN, 0)
        while remaining:
            remaining -= 1
            remaining += schema[end].get(_SE_NUM_CHILDREN, 0)
            end += 1
        out.append((schema[i].get(_SE_NAME).decode(), i, end))
        i = end
    return out


def trimmed_footer(path, keep):
    """`path`'s footer trimmed to the top-level columns in `keep`, as a BARE thrift
    `FileMetaData` (no length, no `PAR1`): manifest 0.2's `footer` key, decoded.

    Kept, in file order: the root (its `num_children` rewritten) and the schema subtree of
    each column in `keep`; per row group, the column chunks of those columns' leaves, with
    statistics, bloom-filter and page-index locations cleared; `column_orders` for those
    leaves; the `geo` key-value entry. Everything a reader needs to locate and decode the
    kept columns' pages -- offsets, sizes, `num_values`, codec, encodings -- is copied
    unchanged, as is each row group's own `num_rows`, so row-group order and row numbering
    match the file exactly. Every other field, including ones newer than this code, is
    copied through as-is; the bytes are a pure function of the file and `keep`.
    """
    keep = set(keep)
    fmd = decode_struct(raw_footer(path))
    schema = fmd.get(_FMD_SCHEMA).values
    tops = _top_level_subtrees(schema)
    missing = keep - {name for name, _, _ in tops}
    if missing:
        raise ValueError(f"{os.path.basename(path)} has no top-level column(s) {sorted(missing)}")

    new_schema = [schema[0]]
    kept_names = []
    for name, start, end in tops:
        if name in keep:
            new_schema.extend(schema[start:end])
            kept_names.append(name)
    schema[0].set(_SE_NUM_CHILDREN, len(kept_names))
    fmd.get(_FMD_SCHEMA).values = new_schema

    kept_positions = None
    for rg in fmd.get(_FMD_ROW_GROUPS).values:
        rg.drop(_RG_SORTING_COLUMNS)
        chunks = rg.get(_RG_COLUMNS)
        positions = []
        for i, cc in enumerate(chunks.values):
            top = cc.get(_CC_META).get(_CMD_PATH).values[0].decode()
            if top in keep:
                positions.append(i)
                cc.drop(*_CC_INDEX)
                cc.get(_CC_META).drop(*_CMD_STATS)
        if kept_positions is None:
            kept_positions = positions
        elif positions != kept_positions:
            raise ValueError(f"{os.path.basename(path)}: row groups disagree on column layout")
        chunks.values = [chunks.values[i] for i in positions]

    orders = fmd.get(_FMD_COLUMN_ORDERS)
    if orders is not None and kept_positions is not None:
        orders.values = [orders.values[i] for i in kept_positions]

    kv = fmd.get(_FMD_KEY_VALUE)
    if kv is not None:
        kv.values = [e for e in kv.values if e.get(_KV_KEY) in FOOTER_KEEP_METADATA]
        if not kv.values:
            fmd.drop(_FMD_KEY_VALUE)

    return encode_struct(fmd)


def footer_header(path, keep):
    """Manifest 0.2's supplied-footer keys for the artifact at `path`: `parquet_bytes`, the
    file's exact size, and `footer`, the standard padded base64 of `trimmed_footer(path,
    keep)`. A reader passes both to a Parquet reader (loaders.gl's `ParquetSource` as
    `parquet.footer` / `parquet.fileByteLength`) to open the file without reading its
    footer."""
    return {"parquet_bytes": os.path.getsize(path),
            "footer": base64.b64encode(trimmed_footer(path, keep)).decode("ascii")}


def manifest_footer_columns(header):
    """The columns a supplied footer keeps for a manifest with this header -- the rule
    `ArtifactSpans.footer_columns` applies at build time, read back off the header."""
    return ["geometry", *(["vertex_err"] if header.get("vertex_err") else []),
            *(a["name"] for a in header.get("attributes", []))]


def embed_footer(parquet_path, manifest_path=None):
    """Add (or replace) `parquet_bytes` and `footer` in an existing manifest, from the
    Parquet beside it, without rebuilding the artifact. Returns the new header.

    Only the JSON header changes: the magic and every layer's bytes are copied through
    verbatim, and the result is gzipped the way `Manifest.write` does it (no MTIME, no
    FNAME), so embedding twice is a no-op and nothing a reader already used moves.
    """
    from .format import Manifest  # format.py imports nothing from here; kept local anyway

    parquet_path = str(parquet_path)
    if manifest_path is None:
        manifest_path = os.path.splitext(parquet_path)[0] + ".gpqm"
    with gzip.open(manifest_path, "rb") as fh:
        raw = fh.read()
    if raw[:8] != Manifest.MAGIC:
        raise ValueError(f"{os.path.basename(str(manifest_path))} is not a gpqm manifest")
    (hdr_len,) = struct.unpack_from("<I", raw, 8)
    header = json.loads(raw[12:12 + hdr_len])
    rest = raw[12 + hdr_len:]
    header.pop("parquet_bytes", None)
    header.pop("footer", None)
    header.update(footer_header(parquet_path, manifest_footer_columns(header)))
    hdr = json.dumps(header, separators=(",", ":")).encode()
    body = Manifest.MAGIC + struct.pack("<I", len(hdr)) + hdr + rest
    with open(manifest_path, "wb") as out:
        with gzip.GzipFile(filename="", fileobj=out, mode="wb", compresslevel=9,
                           mtime=0) as fh:
            fh.write(body)
    return header
