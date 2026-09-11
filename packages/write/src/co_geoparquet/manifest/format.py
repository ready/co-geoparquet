"""Binary manifest: per-layer row-group directory over a Hilbert-sorted Parquet file.

This module reads and writes GPQM3: a gzip-compressed sidecar whose header is a JSON
object carrying a `fields` list that names the per-row-group arrays each layer stores, in
order (including `row_start`), so a new field can be added without changing the magic.
Each array - `hilbert_start` plus one entry per `fields` name - is delta-encoded, then
zigzag-encoded, then written as LEB128 varints, rather than as fixed-width ints.

Full byte layout, the header schema, and the varint encoding are specified in
`docs/FORMAT.md`.

Three classes carry the whole format:

* `FieldSet` - the ordered `(name, dtype)` list a manifest declares, and the only place
  that knows which field groups exist and how they compose.
* `Layer` - one LOD level's arrays, with `array()` reaching both the declared fields and
  the indexed attribute ones, plus the spatial queries over `hilbert_start`.
* `Manifest` - header plus layers, with `Manifest.read()` and `Manifest.write()`.

`Varints` holds the wire codec the three share.
"""
import gzip
import json
import os
import struct
from dataclasses import dataclass

import numpy as np


class FieldSet:
    """The ordered `(name, dtype)` specs for the per-row-group arrays a manifest carries.

    The manifest is self-describing: the header lists these names, in order, so adding a
    field does not need a new magic number. This class is the single place that knows
    which groups exist, in what order they compose, and how wide each name is on the wire.
    """

    #: Manifest 0.2 declares ONE base group for every encoding. 0.1 had two - an x/y
    #: byte-range pair for GeoArrow and a single geom pair for WKB - which was two layouts
    #: describing one fetch: the `x` and `y` leaves are written adjacently, so a reader
    #: always asked for a single range either way. `byte_offset_geom`/`byte_length_geom`
    #: now address that range for both encodings: for GeoArrow the x leaf followed
    #: immediately by the y leaf, for WKB the one binary leaf. `num_values` is the Parquet
    #: `num_values` of each geometry leaf chunk (x and y are equal by construction), which
    #: is what lets a reader find the x/y boundary INSIDE the span by walking x's page
    #: headers - see docs/FORMAT.md, "Splitting x from y inside the span".
    #:
    #: The span deliberately excludes `lod_level`: a row group never straddles a level, so
    #: the layer index IS the level and a reader must not read that column.
    _BASE = (
        ("row_start", "<i8"),
        ("row_count", "<i4"),
        ("byte_offset_geom", "<i8"),
        ("byte_length_geom", "<i4"),
        ("num_values", "<i4"),
    )
    #: One array holding the row group's largest feature extent, for vertex-grain
    #: artifacts. The Hilbert breakpoints already say which row groups hold *centroids* in
    #: a region, and a feature can stick out by at most that extent - so a reader expands
    #: the query box instead of the manifest storing the index box. Measured at +17% on
    #: the manifest against +72% for four per-row-group bbox arrays, i.e. 4x cheaper, at
    #: the price of slight over-fetch.
    _EXTENT = (("max_extent", "<i8"),)
    #: One array holding the byte length of the row group's `vertex_err` chunk, for an
    #: artifact built with `vertex_err=True` (off by default). No matching OFFSET array:
    #: the column is written immediately before `geometry`, so its chunk ends exactly where
    #: the geometry span begins and `byte_offset_geom - byte_length_verr` addresses it -
    #: which also means a reader wanting both fetches one contiguous range.
    #: `io/writer.py`'s `verr_length` asserts that adjacency at write time.
    _VERR = (("byte_length_verr", "<i4"),)

    #: Every fixed name any version has declared, so `Manifest.read` narrows each array to
    #: the width it was written at. A name missing here decodes as int64.
    _DTYPE = dict(_BASE + _EXTENT + _VERR)

    #: The groups compose as a PREFIX CHAIN - base, then extent, then verr, then the
    #: indexed attribute pairs - and a new group is APPENDED, never inserted. That is what
    #: lets a fixture written before a group existed still decode as a prefix of the newer
    #: list, with `header.fields` telling a reader which groups are actually present.
    _OPTIONAL = _BASE[2:] + _EXTENT + _VERR

    __slots__ = ("specs",)

    def __init__(self, specs=()):
        self.specs = tuple((str(n), str(d)) for n, d in specs)

    @classmethod
    def base(cls):
        """The five fields every manifest declares, whatever the encoding."""
        return cls(cls._BASE)

    @classmethod
    def for_attributes(cls, n):
        """The `(name, dtype)` pairs for `n` addressed attribute columns, in field order.

        Indexed rather than column-named: a column name is arbitrary user data (spaces,
        dots, non-ASCII) and a field name is a wire contract, so `header.attributes`
        carries the names and the field carries the position.
        """
        specs = []
        for i in range(n):
            specs.append((f"byte_offset_attr{i}", "<i8"))
            specs.append((f"byte_length_attr{i}", "<i4"))
        return cls(specs)

    @classmethod
    def for_artifact(cls, extent=False, vertex_err=False, attributes=0):
        """The set a build declares, composed in prefix-chain order.

        `extent` adds `max_extent` (vertex-grain builds), `vertex_err` adds
        `byte_length_verr`, and `attributes` appends that many offset/length pairs.
        """
        specs = cls._BASE
        if extent:
            specs += cls._EXTENT
        if vertex_err:
            specs += cls._VERR
        return cls(specs) + cls.for_attributes(attributes)

    @classmethod
    def from_names(cls, names):
        """Rebuild a set from the names a header declares, at the widths they were
        written."""
        return cls((n, cls.dtype_for(n)) for n in names)

    @classmethod
    def from_header(cls, header):
        """The set a manifest header declares, or None when it declares none."""
        names = header.get("fields")
        return cls.from_names(names) if names else None

    @classmethod
    def dtype_for(cls, name):
        """Wire width for a field name, including the indexed attribute fields `_DTYPE`
        cannot enumerate. An unknown name falls back to int64, which never loses
        precision."""
        if name in cls._DTYPE:
            return cls._DTYPE[name]
        if name.startswith("byte_offset_attr"):
            return "<i8"
        if name.startswith("byte_length_attr"):
            return "<i4"
        return "<i8"

    @classmethod
    def optional_names(cls):
        """The fixed names a `Layer` zero-fills when a build does not populate them."""
        return tuple(n for n, _ in cls._OPTIONAL)

    @property
    def names(self):
        """The names, in order - exactly what goes into `header["fields"]`."""
        return [n for n, _ in self.specs]

    def __iter__(self):
        return iter(self.specs)

    def __len__(self):
        return len(self.specs)

    def __add__(self, other):
        return FieldSet(self.specs + tuple(other))

    def __eq__(self, other):
        if isinstance(other, FieldSet):
            return self.specs == other.specs
        if isinstance(other, (tuple, list)):
            return self.specs == tuple(tuple(s) for s in other)
        return NotImplemented

    def __hash__(self):
        return hash(self.specs)

    def __repr__(self):
        return f"FieldSet({list(self.names)!r})"


class Varints:
    """The wire codec: first-order deltas, zigzagged, LEB128."""

    @staticmethod
    def _zigzag(a):
        return (a << np.int64(1)) ^ (a >> np.int64(63))

    @classmethod
    def encode(cls, values):
        """LEB128 of zigzagged first-order deltas. Monotone arrays collapse to small
        deltas."""
        a = np.asarray(values, dtype=np.int64)
        d = cls._zigzag(np.diff(np.concatenate([[0], a])).astype(np.int64))
        out = bytearray()
        for v in d.tolist():
            v &= (1 << 64) - 1
            while True:
                b = v & 0x7F
                v >>= 7
                out.append(b | (0x80 if v else 0))
                if not v:
                    break
        return bytes(out)

    @staticmethod
    def decode(buf, pos, count):
        """Inverse of `encode`. Returns (int64 array, new position)."""
        out = np.empty(count, dtype=np.int64)
        acc = 0
        for i in range(count):
            v = 0
            shift = 0
            while True:
                b = buf[pos]
                pos += 1
                v |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            v &= (1 << 64) - 1
            acc += (v >> 1) ^ -(v & 1)
            out[i] = acc
        return out, pos


@dataclass
class Layer:
    """One LOD level: the row-group directory for that level's slice of the file."""

    hilbert_start: np.ndarray
    row_start: np.ndarray
    row_count: np.ndarray
    # 0.2: one geometry span and its value count, for every encoding.
    byte_offset_geom: np.ndarray = None
    byte_length_geom: np.ndarray = None
    num_values: np.ndarray = None
    max_extent: np.ndarray = None
    # 0.2's second optional field group: the `vertex_err` chunk's byte length,
    # present only on an artifact built with `vertex_err=True`.
    byte_length_verr: np.ndarray = None

    def __post_init__(self):
        """Whichever of these a given build doesn't populate; zeros keep the array
        shapes uniform so every Layer has every attribute regardless of which
        field group its manifest actually serialises."""
        n = len(self.row_count)
        for f in FieldSet.optional_names():
            if getattr(self, f) is None:
                setattr(self, f, np.zeros(n, dtype=np.int64))

    def array(self, name):
        """The array for one field name - declared or indexed-attribute alike.

        The dataclass declares the fixed field set; the `byte_offset_attrN` arrays are
        attached by `set_array`, so this is the one access path `Manifest.write` needs.
        """
        try:
            return getattr(self, name)
        except AttributeError:
            raise KeyError(
                f"layer carries no array {name!r}; it has "
                f"{sorted(k for k in vars(self) if k != 'hilbert_start')}") from None

    def set_array(self, name, values):
        """Attach an array under `name`, including names the dataclass does not
        declare."""
        setattr(self, name, values)

    def has_extent(self):
        return bool(np.any(self.max_extent > 0))

    def has_verr(self):
        """True when this layer carries a `vertex_err` chunk length, i.e. the
        companion Parquet has the opt-in per-vertex error column."""
        return bool(np.any(self.byte_length_verr > 0))

    def has_geom_field(self):
        """True when this layer carries a geometry span -- one byte range covering the
        geometry column's chunks, which every layer has."""
        return bool(np.any(self.byte_length_geom > 0))

    def has_num_values(self):
        return bool(np.any(self.num_values > 0))

    def row_groups_for_ranges(self, ranges):
        """The row groups this layer's Hilbert breakpoints select for `ranges`."""
        if len(ranges) == 0:
            return np.empty(0, dtype=np.int64)
        starts = self.hilbert_start
        n = len(starts) - 1
        hit = np.zeros(n, dtype=bool)
        for s, e in ranges:
            lo = int(np.searchsorted(starts, s, side="right")) - 1
            hi = int(np.searchsorted(starts, e, side="left"))
            lo = max(lo, 0)
            hi = min(hi, n)
            if hi > lo:
                hit[lo:hi] = True
        return np.flatnonzero(hit).astype(np.int64)

    def dilate_bbox(self, x0, y0, x1, y1):
        """Expand a query box by this layer's largest feature extent.

        Cheaper than storing per-row-group boxes: one array instead of four (+17% on the
        manifest against +72%). The result is conservative - it over-fetches by at most
        the dilation - but never misses a feature, because no feature reaches further from
        its centroid than the extent recorded for its row group.
        """
        d = int(self.max_extent.max()) if len(self.max_extent) else 0
        return x0 - d, y0 - d, x1 + d, y1 + d


@dataclass
class Manifest:
    """A GPQM3 sidecar: a JSON header plus one `Layer` per LOD level."""

    MAGIC = b"GPQM3\0\0\0"

    header: dict
    layers: list

    @property
    def fields(self):
        """The `FieldSet` this manifest's header declares, or None when it declares
        none."""
        return FieldSet.from_header(self.header)

    @classmethod
    def read(cls, path):
        with gzip.open(path, "rb") as fh:
            raw = fh.read()
        if raw[:8] != cls.MAGIC:
            raise ValueError("not a gpqm manifest")
        (hdr_len,) = struct.unpack_from("<I", raw, 8)
        pos = 12
        header = json.loads(raw[pos:pos + hdr_len])
        pos += hdr_len

        fields = FieldSet.from_names(header["fields"])

        layers = []
        while pos < len(raw):
            (n,) = struct.unpack_from("<I", raw, pos)
            pos += 4
            arrays = []
            for count in [n + 1] + [n] * len(fields):
                (blen,) = struct.unpack_from("<I", raw, pos)
                pos += 4
                vals, _ = Varints.decode(raw, pos, count)
                pos += blen
                arrays.append(vals)
            kw = {name: arrays[i + 1].astype(code)
                  for i, (name, code) in enumerate(fields)}
            declared = {k: v for k, v in kw.items() if k in Layer.__dataclass_fields__}
            layer = Layer(hilbert_start=arrays[0], **declared)
            for name, values in kw.items():
                if name not in declared:
                    layer.set_array(name, values)
            layers.append(layer)

        return cls(header=header, layers=layers)

    def write(self, path, fields=None):
        """Serialise to `path`. Returns the file size in bytes.

        Gzipped with `mtime=0` through a plain file object, deliberately: `gzip.open`
        stamps the current clock into the 4-byte MTIME field and sets FNAME to the
        output filename, so two manifests with identical content used to differ raw -
        and differ in SIZE, since gzip compresses two different filename strings to
        two different lengths. That churned every conformance fixture on every
        regeneration and made byte-identity tests flake across a second boundary
        (`tests/test_vertex_array_entry.py`). With neither field carried, identical
        content is identical bytes, whatever the file is called and whenever it is
        written.
        """
        # When the caller does not say, believe the manifest over the default. A
        # geometry manifest carries `max_extent`; a fixed default would mean a plain
        # read -> write round-trip silently declared the wrong field set and wrote
        # zeros over real values, with no error. Every build call site passes `fields`
        # explicitly and is unaffected.
        if fields is None:
            fields = self.fields or FieldSet.base()
        header = dict(self.header)
        header["fields"] = [n for n, _ in fields]
        hdr = json.dumps(header, separators=(",", ":")).encode()
        buf = [self.MAGIC, struct.pack("<I", len(hdr)), hdr]
        for layer in self.layers:
            buf.append(struct.pack("<I", len(layer.row_count)))
            for arr in [layer.hilbert_start] + [layer.array(n) for n, _ in fields]:
                enc = Varints.encode(arr)
                buf.append(struct.pack("<I", len(enc)))
                buf.append(enc)
        # filename="" as well as mtime=0: GzipFile otherwise takes the name off the
        # file object it was handed, which puts it right back in the FNAME field.
        with open(path, "wb") as raw:
            with gzip.GzipFile(filename="", fileobj=raw, mode="wb",
                               compresslevel=9, mtime=0) as fh:
                fh.write(b"".join(buf))
        return os.path.getsize(path)
