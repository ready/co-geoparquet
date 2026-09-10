"""Paged manifest (GPQM2) - COPC's hierarchy-page idea applied to our linear index.

The flat manifest (co_geoparquet.manifest.format) is one gzip blob: to plan any view the client must
download the directory for *every* row group in the dataset. At 10M points that is 10.9 KB
(the ca-fabric manifest under layout 0.2; 14.7 KB under 0.1) and irrelevant. It grows
linearly - 125M Overture points is 128.4 KB across 12,546 row groups - so at 1B points it
is around a megabyte fetched before the first pixel, and a wide feature artifact gets there
sooner: 16.1M California buildings is already 139.7 KB.

COPC solves this with a tree of hierarchy pages, each independently addressable, so a
reader walks only the branches it needs. Our index is linear rather than an octree, which
makes the same idea simpler: one flat root directory of pages, each page covering a
contiguous Hilbert span. Binary-search the root, range-fetch only the pages that intersect
the viewport.

    magic      8   b"GPQM2\\0\\0\\0"
    hdr_len    u32
    header     JSON, UTF-8
    root_len   u32
    root       PageRef[]  - 34 bytes each, uncompressed, always fetched
    pages      independently gzipped blocks, byte-addressable via PageRef

    PageRef { layer u16; n u32; h_start i64; h_end i64; offset u64; size u32 }

Each page holds the same arrays as the flat manifest's current field set
(`format._FIELDS_02`), for its slice of row groups. Unlike the flat manifest this
format is not self-describing per page - the field set is fixed at module level
here, since `unpack_page` is handed a page blob with no header to read it from.
"""
import gzip
import json
import struct
from dataclasses import dataclass

import numpy as np

from .format import _FIELDS_02 as _FIELDS, Layer, decode_varints, encode_varints

MAGIC = b"GPQM2\0\0\0"
PAGEREF = struct.Struct("<HIqqQI")   # layer, n, h_start, h_end, offset, size
DEFAULT_PAGE_SIZE = 256


@dataclass
class PageRef:
    layer: int
    n: int
    h_start: int
    h_end: int
    offset: int
    size: int


def _pack_page(layer, lo, hi):
    """Serialise row groups [lo, hi) of a Layer into one gzipped block.

    Uses the same delta+varint encoding as the flat manifest: paging and encoding are
    orthogonal, and a page of a monotone array delta-codes just as well as the whole thing.
    """
    buf = []
    for arr in ([layer.hilbert_start[lo:hi + 1]]
                + [getattr(layer, n)[lo:hi] for n, _ in _FIELDS]):
        enc = encode_varints(arr)
        buf.append(struct.pack("<I", len(enc)))
        buf.append(enc)
    return gzip.compress(b"".join(buf), 9)


def unpack_page(blob, n):
    """Inverse of _pack_page. Returns a Layer holding just this page's row groups."""
    raw = gzip.decompress(blob)
    pos = 0
    arrays = []
    for count in [n + 1] + [n] * len(_FIELDS):
        (blen,) = struct.unpack_from("<I", raw, pos)
        pos += 4
        vals, _ = decode_varints(raw, pos, count)
        pos += blen
        arrays.append(vals)
    kw = {name: arrays[i + 1].astype(code) for i, (name, code) in enumerate(_FIELDS)}
    return Layer(hilbert_start=arrays[0], **kw)


def write_paged(manifest, path, page_size=DEFAULT_PAGE_SIZE):
    hdr = dict(manifest.header)
    hdr["page_size"] = page_size
    hdr["format"] = "GPQM2"
    hdr_bytes = json.dumps(hdr, separators=(",", ":")).encode()

    refs, blobs = [], []
    for li, layer in enumerate(manifest.layers):
        n_rg = len(layer.row_count)
        for lo in range(0, n_rg, page_size):
            hi = min(lo + page_size, n_rg)
            blobs.append(_pack_page(layer, lo, hi))
            refs.append(PageRef(li, hi - lo, int(layer.hilbert_start[lo]),
                                int(layer.hilbert_start[hi]), 0, len(blobs[-1])))

    root_len = PAGEREF.size * len(refs)
    body_start = 8 + 4 + len(hdr_bytes) + 4 + root_len
    off = body_start
    for r, b in zip(refs, blobs):
        r.offset, r.size = off, len(b)
        off += len(b)

    with open(path, "wb") as fh:
        fh.write(MAGIC)
        fh.write(struct.pack("<I", len(hdr_bytes)))
        fh.write(hdr_bytes)
        fh.write(struct.pack("<I", root_len))
        for r in refs:
            fh.write(PAGEREF.pack(r.layer, r.n, r.h_start, r.h_end, r.offset, r.size))
        for b in blobs:
            fh.write(b)
    return {"pages": len(refs), "root_bytes": body_start, "total_bytes": off}


def read_root(blob):
    """Parse header + root directory. This is all a client fetches up front."""
    if blob[:8] != MAGIC:
        raise ValueError("not a GPQM2 manifest")
    (hdr_len,) = struct.unpack_from("<I", blob, 8)
    header = json.loads(blob[12:12 + hdr_len])
    pos = 12 + hdr_len
    (root_len,) = struct.unpack_from("<I", blob, pos)
    pos += 4
    if len(blob) < pos + root_len:
        raise ValueError("blob too short: fetch at least root_bytes")
    refs = [PageRef(*PAGEREF.unpack_from(blob, pos + i * PAGEREF.size))
            for i in range(root_len // PAGEREF.size)]
    return header, refs


def root_size(path):
    """Bytes a client must read to get header + root directory."""
    with open(path, "rb") as fh:
        head = fh.read(12)
        (hdr_len,) = struct.unpack_from("<I", head, 8)
        fh.seek(12 + hdr_len)
        (root_len,) = struct.unpack("<I", fh.read(4))
    return 12 + hdr_len + 4 + root_len


def pages_for_ranges(refs, ranges, layer=None):
    """Which pages intersect these Hilbert ranges - the only ones worth fetching."""
    out = []
    for i, r in enumerate(refs):
        if layer is not None and r.layer != layer:
            continue
        if any(s < r.h_end and e > r.h_start for s, e in ranges):
            out.append(i)
    return out
