"""Binary manifest: per-layer row-group directory over a Hilbert-sorted Parquet file.

This module reads and writes GPQM3: a gzip-compressed sidecar whose header is a JSON
object carrying a `fields` list that names the per-row-group arrays each layer stores, in
order (including `row_start`), so a new field can be added without changing the magic.
Each array - `hilbert_start` plus one entry per `fields` name - is delta-encoded, then
zigzag-encoded, then written as LEB128 varints, rather than as fixed-width ints.

Full byte layout, the header schema, and the varint encoding are specified in
`docs/FORMAT.md`.
"""
import gzip
import json
import os
import struct
from dataclasses import dataclass

import numpy as np

MAGIC = b"GPQM3\0\0\0"
LEGACY_MAGIC = b"GPQM1\0\0\0"

# The manifest is self-describing: the header lists the per-row-group arrays it carries,
# in order, so adding a field does not need a new magic number.
#
# Manifest 0.2 declares ONE field set for every encoding. 0.1 had two - an x/y byte-range
# pair for GeoArrow and a single geom pair for WKB - which was two layouts describing one
# fetch: the `x` and `y` leaves are written adjacently, so a reader always asked for a
# single range either way. `byte_offset_geom`/`byte_length_geom` now address that range
# for both encodings: for GeoArrow the x leaf followed immediately by the y leaf, for WKB
# the one binary leaf. `num_values` is the Parquet `num_values` of each geometry leaf
# chunk (x and y are equal by construction), which is what lets a reader find the x/y
# boundary INSIDE the span by walking x's page headers - see docs/FORMAT.md, "Splitting
# x from y inside the span".
#
# The span deliberately excludes `lod_level`: a row group never straddles a level, so the
# layer index IS the level and a reader must not read that column.
_FIELDS_02 = (
    ("row_start", "<i8"),
    ("row_count", "<i4"),
    ("byte_offset_geom", "<i8"),
    ("byte_length_geom", "<i4"),
    ("num_values", "<i4"),
)
# One array holding the row group's largest feature extent, for vertex-grain artifacts.
# The Hilbert breakpoints already say which row groups hold *centroids* in a region, and
# a feature can stick out by at most that extent - so a reader expands the query box
# instead of the manifest storing the index box. Measured at +17% on the manifest against
# +72% for four per-row-group bbox arrays, i.e. 4x cheaper, at the price of slight
# over-fetch. (Those four `bbox_*` arrays were declared here through 0.1 and written by
# nothing; 0.2 removes them.)
_EXTENT_FIELDS = (("max_extent", "<i8"),)
_DILATED_FIELDS_02 = _FIELDS_02 + _EXTENT_FIELDS

# One array holding the byte length of the row group's `vertex_err` chunk, for an
# artifact built with `vertex_err=True` (off by default). No matching OFFSET array:
# the column is written immediately before `geometry`, so its chunk ends exactly
# where the geometry span begins and `byte_offset_geom - byte_length_verr`
# addresses it - which also means a reader wanting both fetches one contiguous
# range. `io/writer.py`'s `verr_length` asserts that adjacency at write time.
#
# APPENDED, never inserted: the field groups compose as a prefix chain
# (_FIELDS_02, then max_extent, then this), so every fixture written before a
# group existed still decodes as a prefix of the newer list, and `header.fields`
# tells a reader which groups are actually present.
_VERR_FIELDS = (("byte_length_verr", "<i4"),)
_FIELDS_02_VERR = _FIELDS_02 + _VERR_FIELDS
_DILATED_FIELDS_02_VERR = _DILATED_FIELDS_02 + _VERR_FIELDS

# 0.1's GeoArrow field set. READ-ONLY: no writer emits it any more, and it is kept
# because `header.fields` is self-describing, so 0.1 artifacts (the shipped
# `conformance/fixtures/small_points.gpqm` among them) must keep decoding. It is also
# the fallback for GPQM1 and for a header with no `fields` key at all, both of which
# predate the list.
_FIELDS_01 = (
    ("row_start", "<i8"),
    ("byte_offset_x", "<i8"),
    ("byte_length_x", "<i4"),
    ("byte_offset_y", "<i8"),
    ("byte_length_y", "<i4"),
    ("row_count", "<i4"),
)
# Every name any version has declared, so `read_manifest` narrows each array to the width
# it was written at whichever version wrote it. A name missing here decodes as int64.
_DTYPE = dict(_FIELDS_02 + _EXTENT_FIELDS + _VERR_FIELDS + _FIELDS_01)


def attr_field_names(n):
    """The `(name, dtype)` pairs for `n` addressed attribute columns, in field order.

    Indexed rather than column-named: a column name is arbitrary user data (spaces, dots,
    non-ASCII) and a field name is a wire contract, so `header.attributes` carries the names
    and the field carries the position. APPENDED after every other field group, per the
    prefix-chain rule above, so a fixture written before attributes existed still decodes as
    a prefix of the newer list.
    """
    out = []
    for i in range(n):
        out.append((f"byte_offset_attr{i}", "<i8"))
        out.append((f"byte_length_attr{i}", "<i4"))
    return tuple(out)


def _dtype_for(name):
    """Wire width for a field name, including the indexed attribute fields `_DTYPE` cannot
    enumerate. An unknown name falls back to int64, which never loses precision."""
    if name in _DTYPE:
        return _DTYPE[name]
    if name.startswith("byte_offset_attr"):
        return "<i8"
    if name.startswith("byte_length_attr"):
        return "<i4"
    return "<i8"


def _zigzag(a):
    return (a << np.int64(1)) ^ (a >> np.int64(63))


def _unzigzag(a):
    return (a >> np.uint64(1)).astype(np.int64) ^ -(a & np.uint64(1)).astype(np.int64)


def encode_varints(values):
    """LEB128 of zigzagged first-order deltas. Monotone arrays collapse to small deltas."""
    a = np.asarray(values, dtype=np.int64)
    d = _zigzag(np.diff(np.concatenate([[0], a])).astype(np.int64))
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


def decode_varints(buf, pos, count):
    """Inverse of encode_varints. Returns (int64 array, new position)."""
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
    # 0.1's GeoArrow x/y pair. Populated only when reading a 0.1 manifest, so
    # `co-geoparquet inspect` can still show what such an artifact actually carries; no
    # writer sets them. A 0.1 layer's 0.2-equivalent span is
    # [byte_offset_x, byte_offset_y + byte_length_y) - the reader derives it,
    # rather than this class inventing a byte_offset_geom the file never had.
    byte_offset_x: np.ndarray = None
    byte_length_x: np.ndarray = None
    byte_offset_y: np.ndarray = None
    byte_length_y: np.ndarray = None

    def __post_init__(self):
        """Whichever of these a given build doesn't populate; zeros keep the array
        shapes uniform so every Layer has every attribute regardless of which
        field group its manifest actually serialises."""
        n = len(self.row_count)
        for f, _ in (_FIELDS_02[2:] + _EXTENT_FIELDS + _VERR_FIELDS
                      + _FIELDS_01[1:-1]):
            if getattr(self, f) is None:
                setattr(self, f, np.zeros(n, dtype=np.int64))

    def has_extent(self):
        return bool(np.any(self.max_extent > 0))

    def has_verr(self):
        """True when this layer carries a `vertex_err` chunk length, i.e. the
        companion Parquet has the opt-in per-vertex error column."""
        return bool(np.any(self.byte_length_verr > 0))

    def has_geom_field(self):
        """True when this layer carries a geometry span - every 0.2 layer, and a
        0.1 WKB one. In 0.1 this told the encodings apart; since 0.2 both write
        the span, so the header's `encoding` key is what distinguishes them."""
        return bool(np.any(self.byte_length_geom > 0))

    def has_num_values(self):
        return bool(np.any(self.num_values > 0))

    def has_legacy_xy(self):
        """True for a 0.1 GeoArrow layer: it carries the x/y pair, not a span."""
        return bool(np.any(self.byte_length_x > 0))


@dataclass
class Manifest:
    header: dict
    layers: list


def _fields_from_header(header):
    """The field list a manifest declares, decoded the same way read_manifest does."""
    names = header.get("fields")
    if not names:
        return None
    return [(n, _dtype_for(n)) for n in names]


def write_manifest(m, path, fields=None):
    """Serialise `m` to `path`. Returns the file size in bytes.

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
    # read_manifest -> write_manifest round-trip silently declared the wrong
    # field set and wrote zeros over real values, with no error. Every build call
    # site passes `fields` explicitly and is unaffected.
    if fields is None:
        fields = _fields_from_header(m.header) or _FIELDS_02
    header = dict(m.header)
    header["fields"] = [n for n, _ in fields]
    hdr = json.dumps(header, separators=(",", ":")).encode()
    buf = [MAGIC, struct.pack("<I", len(hdr)), hdr]
    for layer in m.layers:
        buf.append(struct.pack("<I", len(layer.row_count)))
        for arr in [layer.hilbert_start] + [getattr(layer, n) for n, _ in fields]:
            enc = encode_varints(arr)
            buf.append(struct.pack("<I", len(enc)))
            buf.append(enc)
    # filename="" as well as mtime=0: GzipFile otherwise takes the name off the
    # file object it was handed, which puts it right back in the FNAME field.
    with open(path, "wb") as raw:
        with gzip.GzipFile(filename="", fileobj=raw, mode="wb",
                           compresslevel=9, mtime=0) as fh:
            fh.write(b"".join(buf))
    return os.path.getsize(path)


def read_manifest(path):
    with gzip.open(path, "rb") as fh:
        raw = fh.read()
    if raw[:8] == LEGACY_MAGIC:
        return _read_legacy(raw)
    if raw[:8] != MAGIC:
        raise ValueError("not a gpqm manifest")
    (hdr_len,) = struct.unpack_from("<I", raw, 8)
    pos = 12
    header = json.loads(raw[pos:pos + hdr_len])
    pos += hdr_len

    names = header.get("fields") or [n for n, _ in _FIELDS_01]
    fields = [(n, _dtype_for(n)) for n in names]

    layers = []
    while pos < len(raw):
        (n,) = struct.unpack_from("<I", raw, pos)
        pos += 4
        arrays = []
        for count in [n + 1] + [n] * len(fields):
            (blen,) = struct.unpack_from("<I", raw, pos)
            pos += 4
            vals, _ = decode_varints(raw, pos, count)
            pos += blen
            arrays.append(vals)
        kw = {name: arrays[i + 1].astype(code) for i, (name, code) in enumerate(fields)}
        # `Layer` declares the fixed field set; the indexed attribute arrays are attached
        # after construction so `write_manifest`'s `getattr(layer, name)` finds them exactly
        # as it finds the declared ones, and `__post_init__`'s zero-filling stays untouched.
        declared = {k: v for k, v in kw.items() if k in Layer.__dataclass_fields__}
        layer = Layer(hilbert_start=arrays[0], **declared)
        for name, values in kw.items():
            if name not in declared:
                setattr(layer, name, values)
        layers.append(layer)

    return Manifest(header=header, layers=layers)


def _read_legacy(raw):
    """GPQM1: raw fixed-width arrays. Kept so old artifacts still load."""
    (hdr_len,) = struct.unpack_from("<I", raw, 8)
    pos = 12
    header = json.loads(raw[pos:pos + hdr_len])
    pos += hdr_len
    layers = []
    while pos < len(raw):
        (n,) = struct.unpack_from("<I", raw, pos)
        pos += 4
        hs = np.frombuffer(raw, dtype="<i8", count=n + 1, offset=pos).copy()
        pos += 8 * (n + 1)
        vals = {}
        for name, code in _FIELDS_01:
            width = np.dtype(code).itemsize
            vals[name] = np.frombuffer(raw, dtype=code, count=n, offset=pos).copy()
            pos += width * n
        layers.append(Layer(hilbert_start=hs, **vals))
    return Manifest(header=header, layers=layers)


def row_groups_for_ranges(layer, ranges):
    if len(ranges) == 0:
        return np.empty(0, dtype=np.int64)
    starts = layer.hilbert_start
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


def dilate_bbox(layer, x0, y0, x1, y1):
    """Expand a query box by the layer's largest feature extent.

    Cheaper than storing per-row-group boxes: one array instead of four (+17% on the
    manifest against +72%). The result is conservative - it over-fetches by at most the
    dilation - but never misses a feature, because no feature reaches further from its
    centroid than the extent recorded for its row group.
    """
    d = int(layer.max_extent.max()) if len(layer.max_extent) else 0
    return x0 - d, y0 - d, x1 + d, y1 + d


def row_groups_for_extent(layer, x0, y0, x1, y1, hilbert_ranges_fn):
    """Row groups that may hold a feature intersecting the box, via query dilation.

    `hilbert_ranges_fn(x0, y0, x1, y1)` supplies the Hilbert ranges for the dilated box;
    it is injected rather than imported to keep this module free of co_geoparquet.core.ranges.
    """
    dx0, dy0, dx1, dy1 = dilate_bbox(layer, x0, y0, x1, y1)
    return row_groups_for_ranges(layer, hilbert_ranges_fn(dx0, dy0, dx1, dy1))
