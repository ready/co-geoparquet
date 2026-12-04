"""A minimal, schema-less Thrift compact-protocol codec: enough to trim a Parquet footer.

`decode_struct` turns compact-protocol bytes into a `Struct` - an ordered list of
`(field_id, type, value)` - without knowing the struct's schema, and `encode_struct` writes
one back. Fields this module has never heard of survive untouched, so trimming a footer
removes exactly what the caller removes and nothing else, and the same input always encodes
to the same bytes.

Why not fastparquet's thrift objects, which `footer.py` reads the schema through: their
`to_bytes()` does not round-trip. An unmodified `FileMetaData` re-serialised by fastparquet
2026.9 is rejected by pyarrow ("Couldn't deserialize thrift") and differs between two calls
on the same input, so it cannot be the source of bytes a reader hands to a Parquet decoder.
"""
import struct

# Compact-protocol element types.
BOOL_TRUE, BOOL_FALSE, BYTE, I16, I32, I64, DOUBLE, BINARY, LIST, SET, MAP, STRUCT = range(1, 13)


class Struct:
    """An ordered thrift struct: `fields` is a list of `[field_id, type, value]`."""

    __slots__ = ("fields",)

    def __init__(self, fields=None):
        self.fields = fields if fields is not None else []

    def get(self, fid, default=None):
        for f in self.fields:
            if f[0] == fid:
                return f[2]
        return default

    def set(self, fid, value):
        for f in self.fields:
            if f[0] == fid:
                f[2] = value
                return
        raise KeyError(fid)

    def drop(self, *fids):
        self.fields = [f for f in self.fields if f[0] not in fids]


class List:
    """A thrift list or set: element type plus values."""

    __slots__ = ("elem_type", "values", "is_set")

    def __init__(self, elem_type, values, is_set=False):
        self.elem_type = elem_type
        self.values = values
        self.is_set = is_set


class _Reader:
    def __init__(self, buf):
        self.buf = memoryview(buf)
        self.pos = 0

    def byte(self):
        b = self.buf[self.pos]
        self.pos += 1
        return b

    def varint(self):
        out = shift = 0
        while True:
            b = self.byte()
            out |= (b & 0x7F) << shift
            if not b & 0x80:
                return out
            shift += 7

    def zigzag(self):
        v = self.varint()
        return (v >> 1) ^ -(v & 1)

    def value(self, t):
        if t in (BOOL_TRUE, BOOL_FALSE):  # only inside a collection: one byte
            return self.byte() == BOOL_TRUE
        if t == BYTE:
            b = self.byte()
            return b - 256 if b > 127 else b
        if t in (I16, I32, I64):
            return self.zigzag()
        if t == DOUBLE:
            (v,) = struct.unpack_from("<d", self.buf, self.pos)
            self.pos += 8
            return v
        if t == BINARY:
            n = self.varint()
            v = bytes(self.buf[self.pos:self.pos + n])
            self.pos += n
            return v
        if t in (LIST, SET):
            head = self.byte()
            n, et = head >> 4, head & 0x0F
            if n == 15:
                n = self.varint()
            return List(et, [self.value(et) for _ in range(n)], is_set=(t == SET))
        if t == MAP:
            n = self.varint()
            if n == 0:
                return ("map", 0, 0, [])
            kv = self.byte()
            kt, vt = kv >> 4, kv & 0x0F
            return ("map", kt, vt, [(self.value(kt), self.value(vt)) for _ in range(n)])
        if t == STRUCT:
            return self.struct()
        raise ValueError(f"unknown thrift compact type {t} at byte {self.pos}")

    def struct(self):
        fields = []
        last = 0
        while True:
            head = self.byte()
            if head == 0:
                return Struct(fields)
            t = head & 0x0F
            delta = head >> 4
            fid = last + delta if delta else self.zigzag()
            if t in (BOOL_TRUE, BOOL_FALSE):
                fields.append([fid, t, t == BOOL_TRUE])
            else:
                fields.append([fid, t, self.value(t)])
            last = fid


class _Writer:
    def __init__(self):
        self.out = bytearray()

    def varint(self, v):
        while True:
            b = v & 0x7F
            v >>= 7
            if v:
                self.out.append(b | 0x80)
            else:
                self.out.append(b)
                return

    def zigzag(self, v):
        self.varint((v << 1) ^ (v >> 63))

    def value(self, t, v):
        if t in (BOOL_TRUE, BOOL_FALSE):  # inside a collection
            self.out.append(BOOL_TRUE if v else BOOL_FALSE)
        elif t == BYTE:
            self.out.append(v & 0xFF)
        elif t in (I16, I32, I64):
            self.zigzag(v)
        elif t == DOUBLE:
            self.out += struct.pack("<d", v)
        elif t == BINARY:
            self.varint(len(v))
            self.out += v
        elif t in (LIST, SET):
            n = len(v.values)
            if n < 15:
                self.out.append((n << 4) | v.elem_type)
            else:
                self.out.append(0xF0 | v.elem_type)
                self.varint(n)
            for x in v.values:
                self.value(v.elem_type, x)
        elif t == MAP:
            _, kt, vt, items = v
            self.varint(len(items))
            if items:
                self.out.append((kt << 4) | vt)
                for k, x in items:
                    self.value(kt, k)
                    self.value(vt, x)
        elif t == STRUCT:
            self.struct(v)
        else:
            raise ValueError(f"unknown thrift compact type {t}")

    def struct(self, s):
        last = 0
        for fid, t, v in s.fields:
            wire_t = (BOOL_TRUE if v else BOOL_FALSE) if t in (BOOL_TRUE, BOOL_FALSE) else t
            delta = fid - last
            if 0 < delta <= 15:
                self.out.append((delta << 4) | wire_t)
            else:
                self.out.append(wire_t)
                self.zigzag(fid)
            if t not in (BOOL_TRUE, BOOL_FALSE):
                self.value(t, v)
            last = fid
        self.out.append(0)


def decode_struct(buf):
    """Decode one compact-protocol struct from the start of `buf`."""
    return _Reader(buf).struct()


def encode_struct(s):
    """Encode a `Struct` back to compact-protocol bytes."""
    w = _Writer()
    w.struct(s)
    return bytes(w.out)
