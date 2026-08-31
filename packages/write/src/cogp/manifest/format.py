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
# in order, so adding a field does not need a new magic number. Files written before the
# header carried `fields` fall back to _BASE_FIELDS.
_BASE_FIELDS = (
    ("row_start", "<i8"),
    ("byte_offset_x", "<i8"),
    ("byte_length_x", "<i4"),
    ("byte_offset_y", "<i8"),
    ("byte_length_y", "<i4"),
    ("row_count", "<i4"),
)
# Two ways to make row-group lookup correct once features have size.
#
# EXACT: four arrays holding the row group's bounding box. Costs +72% on the manifest.
# DILATED: one array holding the row group's largest feature extent. The Hilbert
#   breakpoints already say which row groups hold *centroids* in a region, and a feature
#   can stick out by at most that extent - so expand the query box instead of storing the
#   index box. Costs +17%, i.e. 4x cheaper, at the price of slight over-fetch.
#
# Either way the values come free from GeoParquet 1.1's bbox covering: Parquet keeps
# per-row-group min/max statistics on bbox.xmin/xmax/ymin/ymax, so the build reads them
# rather than computing them. They are copied into the manifest because fetching the
# Parquet footer to get them costs 33-198x the manifest (the geoparquet-tiling research
# repo's docs/RESULTS.md §18).
_BBOX_FIELDS = (
    ("bbox_xmin", "<i8"),
    ("bbox_ymin", "<i8"),
    ("bbox_xmax", "<i8"),
    ("bbox_ymax", "<i8"),
)
_EXTENT_FIELDS = (("max_extent", "<i8"),)
# WKB artifacts have one binary `geometry` leaf column, not an x/y pair - there is
# nothing for byte_offset_y to address. Added as its own field-pair group, exactly
# how _BBOX_FIELDS/_EXTENT_FIELDS are declared, and threaded through the same
# `fields=` mechanism so GPQM3's magic never needs to change (docs/FORMAT.md).
_GEOM_FIELDS = (
    ("byte_offset_geom", "<i8"),
    ("byte_length_geom", "<i4"),
)
_FIELDS = _BASE_FIELDS + _BBOX_FIELDS
_EXACT_FIELDS = _FIELDS
_DILATED_FIELDS = _BASE_FIELDS + _EXTENT_FIELDS
# WKB counterparts of the field groups above: same shape, x/y pair swapped for the
# single geom pair.
_WKB_BASE_FIELDS = (
    ("row_start", "<i8"),
    ("byte_offset_geom", "<i8"),
    ("byte_length_geom", "<i4"),
    ("row_count", "<i4"),
)
_WKB_DILATED_FIELDS = _WKB_BASE_FIELDS + _EXTENT_FIELDS
_DTYPE = dict(_FIELDS + _EXTENT_FIELDS + _GEOM_FIELDS)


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
    # GeoArrow builds populate these (a real x/y coordinate pair); WKB builds
    # populate byte_offset_geom/byte_length_geom instead and leave these zeroed.
    byte_offset_x: np.ndarray = None
    byte_length_x: np.ndarray = None
    byte_offset_y: np.ndarray = None
    byte_length_y: np.ndarray = None
    bbox_xmin: np.ndarray = None
    bbox_ymin: np.ndarray = None
    bbox_xmax: np.ndarray = None
    bbox_ymax: np.ndarray = None
    max_extent: np.ndarray = None
    # WKB builds populate these instead of byte_offset_x/y; GeoArrow builds leave
    # them zeroed. See _GEOM_FIELDS.
    byte_offset_geom: np.ndarray = None
    byte_length_geom: np.ndarray = None

    def __post_init__(self):
        """Whichever of these a given build doesn't populate; zeros keep the array
        shapes uniform so every Layer has every attribute regardless of which
        field group its manifest actually serialises."""
        n = len(self.row_count)
        for f, _ in (("byte_offset_x", None), ("byte_length_x", None),
                     ("byte_offset_y", None), ("byte_length_y", None)) + \
                _BBOX_FIELDS + _EXTENT_FIELDS + _GEOM_FIELDS:
            if getattr(self, f) is None:
                setattr(self, f, np.zeros(n, dtype=np.int64))

    def has_bbox(self):
        return bool(np.any(self.bbox_xmax != self.bbox_xmin))

    def has_extent(self):
        return bool(np.any(self.max_extent > 0))

    def has_geom_field(self):
        return bool(np.any(self.byte_length_geom > 0))


@dataclass
class Manifest:
    header: dict
    layers: list


def _fields_from_header(header):
    """The field list a manifest declares, decoded the same way read_manifest does."""
    names = header.get("fields")
    if not names:
        return None
    return [(n, _DTYPE.get(n, "<i8")) for n in names]


def write_manifest(m, path, fields=None):
    # When the caller does not say, believe the manifest over the default. A
    # DILATED manifest carries `max_extent` and no bbox arrays; the old
    # unconditional `_FIELDS` default (base + bbox) meant a plain
    # read_manifest -> write_manifest round-trip silently declared the wrong
    # field set and wrote zeros over real `max_extent` values, with no error.
    # Every build call site passes `fields` explicitly and is unaffected; this
    # only changes the round-trip case, which was broken.
    if fields is None:
        fields = _fields_from_header(m.header) or _FIELDS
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
    with gzip.open(path, "wb", compresslevel=9) as fh:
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

    names = header.get("fields") or [n for n, _ in _BASE_FIELDS]
    fields = [(n, _DTYPE.get(n, "<i8")) for n in names]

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
        layers.append(Layer(hilbert_start=arrays[0], **kw))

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
        for name, code in _BASE_FIELDS:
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


def row_groups_for_bbox(layer, x0, y0, x1, y1):
    """Row groups whose bbox intersects the query box.

    A feature's extent is not its centroid's Hilbert value, so once features have size the
    Hilbert breakpoints stop being a sufficient spatial filter. Linear scan: at ~10k row
    groups this is microseconds and an interval tree would not pay for itself.
    """
    hit = ~((layer.bbox_xmax < x0) | (layer.bbox_xmin > x1)
            | (layer.bbox_ymax < y0) | (layer.bbox_ymin > y1))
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
    it is injected rather than imported to keep this module free of cogp.core.ranges.
    """
    dx0, dy0, dx1, dy1 = dilate_bbox(layer, x0, y0, x1, y1)
    return row_groups_for_ranges(layer, hilbert_ranges_fn(dx0, dy0, dx1, dy1))
