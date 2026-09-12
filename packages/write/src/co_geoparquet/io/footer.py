"""A written Parquet file's schema elements, read through fastparquet.

Manifest 0.2's `parquet_schema` header key exists so a reader can synthesize the
Parquet column metadata `hyparquet` needs without fetching the footer at all (see
docs/FORMAT.md). The spec is explicit that the value is *copied* from the written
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
(`src/metadata.js`, `src/constants.js`): `{name, repetition_type, type,
num_children, converted_type, logical_type}`, absent keys omitted, so a reader can
use the emitted list as a hyparquet `FileMetaData.schema` verbatim.
"""
import fastparquet
from fastparquet import parquet_thrift
import pyarrow.parquet as pq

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
