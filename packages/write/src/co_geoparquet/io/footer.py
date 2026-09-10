"""Read a written Parquet file's schema elements straight out of its thrift footer.

Manifest 0.2's `parquet_schema` header key exists so a reader can synthesize the
Parquet column metadata `hyparquet` needs without fetching the footer at all (see
docs/FORMAT.md). The spec is explicit that the value is *copied* from the written
file's footer rather than reconstructed, so nullability - `repetition_type` - is
exactly what pyarrow emitted, not what we believe it should have emitted.

pyarrow has no API for that. `ParquetSchema.column(i)` exposes only the LEAF
columns (physical type, logical type, path, definition/repetition depth); the
intermediate group elements that carry the LIST annotations and the per-node
`repetition_type` are visible only in `str(schema)`'s pretty-printed text, and
`to_arrow_schema()` is a reconstruction by definition. So this module parses the
footer's thrift compact `FileMetaData` directly and takes `field_2`
(`list<SchemaElement>`), which IS the array hyparquet's `parquetMetadata` maps to
its own `SchemaElement[]`.

Only field 2 is parsed. Thrift compact writes struct fields in ascending field-id
order, so the parse stops the moment a field id above 2 appears - `row_groups`
(field 4) is never touched, which matters because a production artifact has tens
of thousands of row groups and parsing them here in Python would cost seconds for
information this module does not want.

Field names and enum spellings match hyparquet's `parquetMetadata` output exactly
(`src/metadata.js`, `src/constants.js`): `{name, repetition_type, type,
num_children, converted_type, logical_type}`, absent keys omitted, so a reader can
use the emitted list as a hyparquet `FileMetaData.schema` verbatim.
"""
import os
import struct

import pyarrow.parquet as pq

# Thrift compact protocol field types (TCompactProtocol's CType enum).
_T_STOP = 0x00
_T_TRUE = 0x01
_T_FALSE = 0x02
_T_BYTE = 0x03
_T_I16 = 0x04
_T_I32 = 0x05
_T_I64 = 0x06
_T_DOUBLE = 0x07
_T_BINARY = 0x08
_T_LIST = 0x09
_T_SET = 0x0A
_T_MAP = 0x0B
_T_STRUCT = 0x0C

# hyparquet's constants.js, in thrift enum order. Emitted by NAME so the reader
# never has to know the numbers.
_PARQUET_TYPES = ("BOOLEAN", "INT32", "INT64", "INT96", "FLOAT", "DOUBLE",
                  "BYTE_ARRAY", "FIXED_LEN_BYTE_ARRAY")
_REPETITION_TYPES = ("REQUIRED", "OPTIONAL", "REPEATED")
_CONVERTED_TYPES = ("UTF8", "MAP", "MAP_KEY_VALUE", "LIST", "ENUM", "DECIMAL", "DATE",
                    "TIME_MILLIS", "TIME_MICROS", "TIMESTAMP_MILLIS", "TIMESTAMP_MICROS",
                    "UINT_8", "UINT_16", "UINT_32", "UINT_64", "INT_8", "INT_16",
                    "INT_32", "INT_64", "JSON", "BSON", "INTERVAL")
_TIME_UNITS = {1: "MILLIS", 2: "MICROS", 3: "NANOS"}


class _Reader:
    """Minimal thrift compact-protocol reader over a bytes-like footer slice."""

    def __init__(self, buf, pos=0):
        self.buf = buf
        self.pos = pos

    def varint(self):
        v = 0
        shift = 0
        while True:
            b = self.buf[self.pos]
            self.pos += 1
            v |= (b & 0x7F) << shift
            if not (b & 0x80):
                return v
            shift += 7

    def zigzag(self):
        v = self.varint()
        return (v >> 1) ^ -(v & 1)

    def byte(self):
        b = self.buf[self.pos]
        self.pos += 1
        return b

    def binary(self):
        n = self.varint()
        out = bytes(self.buf[self.pos:self.pos + n])
        self.pos += n
        return out

    def double(self):
        v = struct.unpack_from("<d", self.buf, self.pos)[0]
        self.pos += 8
        return v

    def value(self, ctype):
        """One value of compact type `ctype`, as a Python object."""
        if ctype == _T_TRUE:
            return True
        if ctype == _T_FALSE:
            return False
        if ctype == _T_BYTE:
            b = self.byte()
            return b - 256 if b > 127 else b
        if ctype in (_T_I16, _T_I32, _T_I64):
            return self.zigzag()
        if ctype == _T_DOUBLE:
            return self.double()
        if ctype == _T_BINARY:
            return self.binary()
        if ctype in (_T_LIST, _T_SET):
            return self.list()
        if ctype == _T_MAP:
            return self.map()
        if ctype == _T_STRUCT:
            return self.struct()
        raise ValueError(f"unsupported thrift compact type {ctype}")

    def list(self):
        header = self.byte()
        size = (header >> 4) & 0x0F
        etype = header & 0x0F
        if size == 15:
            size = self.varint()
        return [self.value(etype) for _ in range(size)]

    def map(self):
        size = self.varint()
        if size == 0:
            return {}
        kv = self.byte()
        ktype, vtype = (kv >> 4) & 0x0F, kv & 0x0F
        out = {}
        for _ in range(size):
            k = self.value(ktype)
            out[k if not isinstance(k, bytes) else k.decode()] = self.value(vtype)
        return out

    def struct(self, stop_after=None):
        """Fields of one struct, as `{field_id: value}`.

        `stop_after` returns as soon as a field id greater than it is seen. Thrift
        compact writes fields in ascending id order, so that is a valid early exit
        and it is what keeps `schema_elements` from parsing a file's row
        groups (field 4) to get its schema (field 2).
        """
        out = {}
        fid = 0
        while True:
            header = self.byte()
            if header == _T_STOP:
                return out
            delta = (header >> 4) & 0x0F
            ctype = header & 0x0F
            fid = fid + delta if delta else self.zigzag()
            if stop_after is not None and fid > stop_after:
                return out
            out[fid] = self.value(ctype)


def _logical_type(raw):
    """Thrift `LogicalType` union -> hyparquet's `logical_type` object shape.

    The union is written as a struct with exactly one field set; hyparquet's
    `logicalType()` (src/metadata.js) maps each to a tagged object. Only the
    variants that can appear on a co-geoparquet artifact's own columns are mapped;
    anything else raises rather than silently emitting a shape the reader would
    mis-decode.
    """
    if not raw:
        return None
    simple = {1: "STRING", 2: "MAP", 3: "LIST", 4: "ENUM", 6: "DATE", 11: "NULL",
              12: "JSON", 13: "BSON", 14: "UUID", 15: "FLOAT16"}
    for fid, name in simple.items():
        if fid in raw:
            return {"type": name}
    if 5 in raw:
        return {"type": "DECIMAL", "scale": raw[5].get(1), "precision": raw[5].get(2)}
    if 7 in raw:
        return {"type": "TIME", "isAdjustedToUTC": bool(raw[7].get(1)),
                "unit": _TIME_UNITS.get(next(iter(raw[7].get(2, {})), None))}
    if 8 in raw:
        return {"type": "TIMESTAMP", "isAdjustedToUTC": bool(raw[8].get(1)),
                "unit": _TIME_UNITS.get(next(iter(raw[8].get(2, {})), None))}
    if 10 in raw:
        return {"type": "INTEGER", "bitWidth": raw[10].get(1),
                "isSigned": bool(raw[10].get(2))}
    raise ValueError(f"unsupported Parquet logical type in footer: fields {sorted(raw)}")


def _element(raw):
    """One thrift `SchemaElement` -> hyparquet's dict shape, absent keys omitted.

    Only the six keys manifest 0.2 declares are carried. `type_length`, `scale`
    and `precision` belong to FIXED_LEN_BYTE_ARRAY and DECIMAL columns, which no
    co-geoparquet geometry column is; a file that set one would be a schema this format
    has never written, so it raises rather than dropping information a reader
    would then need. `field_id` IS dropped silently - pyarrow leaves it unset
    (`field_id=-1` in `str(schema)` means absent) and nothing decodes it.
    """
    for fid, what in ((2, "type_length"), (7, "scale"), (8, "precision")):
        if fid in raw:
            raise ValueError(
                f"Parquet schema element {raw.get(4, b'?')!r} sets {what}, which "
                "manifest 0.2's parquet_schema does not carry")
    out = {"name": raw[4].decode()}
    if 3 in raw:
        out["repetition_type"] = _REPETITION_TYPES[raw[3]]
    if 1 in raw:
        out["type"] = _PARQUET_TYPES[raw[1]]
    if 5 in raw:
        out["num_children"] = raw[5]
    if 6 in raw:
        out["converted_type"] = _CONVERTED_TYPES[raw[6]]
    lt = _logical_type(raw.get(10))
    if lt is not None:
        out["logical_type"] = lt
    return out


def _footer_slice(path):
    """The thrift `FileMetaData` bytes of a Parquet file, and nothing else.

    Layout at the end of every Parquet file: `<metadata><metadata_length: u32
    LE>PAR1`. Read the tail rather than the whole file - a production artifact is
    gigabytes and the footer is kilobytes.
    """
    import os
    import struct
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        fh.seek(size - 8)
        tail = fh.read(8)
        if tail[4:] != b"PAR1":
            raise ValueError(f"{path} does not end with the Parquet magic")
        (md_len,) = struct.unpack_from("<I", tail, 0)
        if md_len > size - 8:
            raise ValueError(f"{path}: footer length {md_len} exceeds file size {size}")
        fh.seek(size - 8 - md_len)
        return fh.read(md_len)


def schema_elements(path):
    """Every `SchemaElement` of `path`'s footer, depth-first, root first.

    The same list, in the same order, with the same key names and enum spellings
    that hyparquet's `parquetMetadata(...).schema` produces for the same file.
    """
    raw = _Reader(_footer_slice(path)).struct(stop_after=2)
    if 2 not in raw:
        raise ValueError(f"{path}: footer carries no schema (thrift field 2)")
    return [_element(e) for e in raw[2]]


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


def geometry_leaf_paths(path, column="geometry"):
    """Dotted leaf paths under `column`, in file order.

    The order the manifest's span assumes: for GeoArrow that is the `x` leaf then
    the `y` leaf, written adjacently, which is why one byte range addresses both.
    Used to assert that assumption rather than trust it.
    """
    md = pq.ParquetFile(path).metadata
    prefix = column + "."
    return [md.schema.column(i).path for i in range(len(md.schema.names))
            if md.schema.column(i).path == column
            or md.schema.column(i).path.startswith(prefix)]
