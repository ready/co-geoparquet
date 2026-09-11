"""Semantic comparison of two GPQM3 manifests.

Two manifests of the same content ARE byte-identical now - `write_manifest`
gzips with `mtime=0` and no FNAME - but a byte comparison still answers the wrong
question, because it cannot distinguish "different content" from "the same
content with a different `parquet` basename in the header", which is the normal
case when comparing a streaming build against an in-memory one.

It used to be worse: `gzip.open(path, "wb")` set the `FNAME` flag and embedded
the output filename, and wrote the current clock into the 4-byte `MTIME` field,
so identical content differed raw on every rebuild and differed in SIZE too,
since gzip compresses two different filename strings to two different lengths. A
`byte_identity_report.json` produced during that work reported
`manifest_bytes_identical: false` for every dataset on exactly that basis while
every manifest's decompressed content was in fact identical. Both container
fields are gone; this module remains so the streaming-vs-in-memory guarantee is
checked one canonical way instead of being re-derived, differently, per caller.

Two header fields are expected to differ between two builds of the same input and
are ignored by default:

  `parquet`    each build records its own companion Parquet filename.
  `streaming`  written only by the streaming builds (`build/stream.py`,
               `build/vertex_stream.py`); absent from in-memory manifests.

The Parquet files themselves have no such container and ARE compared
byte-for-byte - use a plain checksum for those, not this.
"""
import json
import sys
from dataclasses import dataclass, field

import numpy as np

from .format import read_manifest

#: Header keys that legitimately differ between two builds of the same input.
EXPECTED_HEADER_DIFFS = ("parquet", "streaming")


@dataclass
class ManifestDiff:
    """Field-by-field difference between two manifests. Falsy when equivalent."""
    header_changed: dict = field(default_factory=dict)
    header_only_in_a: list = field(default_factory=list)
    header_only_in_b: list = field(default_factory=list)
    layer_count: tuple = None          # (len(a.layers), len(b.layers)) when unequal
    layer_diffs: list = field(default_factory=list)   # (layer_index, array_name, detail)
    ignored: dict = field(default_factory=dict)       # what was skipped, and its values

    @property
    def equivalent(self):
        return not (self.header_changed or self.header_only_in_a
                    or self.header_only_in_b or self.layer_count
                    or self.layer_diffs)

    def __bool__(self):
        return not self.equivalent

    def describe(self):
        if self.equivalent:
            ig = ", ".join(f"{k}={v[0]!r}/{v[1]!r}" for k, v in self.ignored.items())
            return f"equivalent (ignored: {ig})" if ig else "equivalent"
        out = []
        for k, (va, vb) in self.header_changed.items():
            out.append(f"header[{k}]: {va!r} != {vb!r}")
        for k in self.header_only_in_a:
            out.append(f"header[{k}]: present in A only")
        for k in self.header_only_in_b:
            out.append(f"header[{k}]: present in B only")
        if self.layer_count:
            out.append(f"layer count: {self.layer_count[0]} != {self.layer_count[1]}")
        for idx, name, detail in self.layer_diffs:
            out.append(f"layer[{idx}].{name}: {detail}")
        return "\n".join(out)


def _array_names(layer):
    """Populated array attributes of a Layer, in a stable order.

    A GeoArrow layer carries the x/y byte-range pair; a WKB layer carries the
    single geom pair and leaves x/y as None. Comparing only what is populated
    keeps this correct for both encodings without branching on the encoding.
    """
    names = ["hilbert_start", "row_start", "row_count"]
    names += [n for n in vars(layer) if n not in names]
    return [n for n in names if getattr(layer, n, None) is not None]


def compare_manifests(path_a, path_b, ignore=EXPECTED_HEADER_DIFFS):
    """Compare two manifests semantically. Returns a falsy ManifestDiff if equal."""
    a, b = read_manifest(path_a), read_manifest(path_b)
    d = ManifestDiff()

    ignore = set(ignore)
    for k in sorted(ignore & (set(a.header) | set(b.header))):
        d.ignored[k] = (a.header.get(k, "<absent>"), b.header.get(k, "<absent>"))

    ka, kb = set(a.header) - ignore, set(b.header) - ignore
    d.header_only_in_a = sorted(ka - kb)
    d.header_only_in_b = sorted(kb - ka)
    for k in sorted(ka & kb):
        if a.header[k] != b.header[k]:
            d.header_changed[k] = (a.header[k], b.header[k])

    if len(a.layers) != len(b.layers):
        d.layer_count = (len(a.layers), len(b.layers))
        return d

    for i, (la, lb) in enumerate(zip(a.layers, b.layers)):
        na, nb = _array_names(la), _array_names(lb)
        if set(na) != set(nb):
            d.layer_diffs.append(
                (i, "arrays", f"populated set differs: {sorted(set(na) ^ set(nb))}"))
            continue
        for name in na:
            xa = np.asarray(getattr(la, name))
            xb = np.asarray(getattr(lb, name))
            if xa.shape != xb.shape:
                d.layer_diffs.append((i, name, f"length {xa.size} != {xb.size}"))
            elif not np.array_equal(xa, xb):
                where = np.flatnonzero(xa != xb)
                d.layer_diffs.append(
                    (i, name, f"{where.size} of {xa.size} values differ, "
                              f"first at index {int(where[0])}: "
                              f"{xa[where[0]]} != {xb[where[0]]}"))
    return d


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    as_json = "--json" in argv
    if as_json:
        argv.remove("--json")
    if len(argv) != 2:
        print("usage: python -m co_geoparquet.manifest.compare [--json] A.gpqm B.gpqm",
              file=sys.stderr)
        return 2
    d = compare_manifests(argv[0], argv[1])
    if as_json:
        print(json.dumps({
            "equivalent": d.equivalent,
            "header_changed": {k: list(v) for k, v in d.header_changed.items()},
            "header_only_in_a": d.header_only_in_a,
            "header_only_in_b": d.header_only_in_b,
            "layer_count": list(d.layer_count) if d.layer_count else None,
            "layer_diffs": [[i, n, t] for i, n, t in d.layer_diffs],
            "ignored": {k: list(v) for k, v in d.ignored.items()},
        }, indent=2))
    else:
        print(d.describe())
    return 0 if d.equivalent else 1


if __name__ == "__main__":
    raise SystemExit(main())
