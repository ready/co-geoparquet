"""Command-line interface for co-geoparquet.

    co-geoparquet build INPUT.parquet OUTPUT.parquet [options]
    co-geoparquet inspect ARTIFACT.gpqm

Both subcommands are thin shells. `build` does argument parsing and reporting
only; every option maps straight onto a `BuildConfig`/`PointConfig`/
`GeometryConfig` field (see `pipeline.py`) and is forwarded, unmodified, into
`co_geoparquet.build()` — which already knows how to pick PointPipeline vs
GeometryPipeline, validate the config, and run it. `inspect` reads a `.gpqm` via
`co_geoparquet.manifest.format.Manifest.read` and formats what is already there; it
computes nothing new.

Option coverage, against the dataclass fields in `pipeline.py`:

  BuildConfig      out_manifest, row_group_size, threads, memory_limit,
                   encoding, lod_column, vertex_err, attribute_offsets, spill_dir
                   — all exposed (--manifest, --row-group-size, --threads,
                   --memory-limit, --encoding, --lod-column, --vertex-err,
                   --attribute-offsets, --spill-dir). `out_parquet` is the
                   positional OUTPUT argument, not a flag.

  PointConfig    (points) adds targets, alpha, batch_rows — all exposed
                   (--targets, --alpha, --batch-rows).

  GeometryConfig     (lines/polygons) adds n_feature_levels, oversize_span,
                   selector, class_order, target_bytes, batch_size,
                   level_bytes, level_ratio.
                   All exposed EXCEPT `oversize_span`: it is a threshold in
                   the same quantized int32 units core/quantize.py uses
                   internally (default 2**31 // 64), not a unit a CLI user
                   has any principled way to pick — the dataclass default
                   already covers the pathological case it exists for (an
                   oversize feature gets forced to level 0 regardless), and
                   exposing it risks a user silently mis-tuning oversize
                   promotion. Left out.

A flag whose Config does not apply to the input actually being built (e.g.
--selector on a point file, which is PointConfig-only) is forwarded anyway
and rejected by the dataclass itself with a TypeError — cli.py does not
duplicate that check, only formats the message (see `main`).
"""
import argparse
import base64
import gzip
import sys
import warnings
from pathlib import Path

from .lod import SELECTOR_NAMES
from .manifest.footer import embed_footer
from .manifest.format import Manifest
from .pipeline import build as _build

_EXPECTED_ERRORS = (FileNotFoundError, ValueError, TypeError)


def _csv_ints(s):
    return tuple(int(v.strip()) for v in s.split(","))


def _csv_strs(s):
    return tuple(v.strip() for v in s.split(","))


def _level_bytes(s):
    """`--level-bytes` accepts a byte budget, or `0`/`none` for the count ladder.

    Parsed here rather than as argparse's `type=` because the count ladder IS
    `level_bytes=None`, which argparse cannot tell apart from "the flag was never
    given" - and those two mean different things (`_build_kwargs` forwards only
    what the user actually set, so the GeometryConfig default owns the rest).
    """
    v = s.strip().lower()
    if v in ("none", "0"):
        return None
    n = int(v)
    if n < 0:
        raise ValueError(f"--level-bytes must not be negative, got {s!r}")
    return n


def _add_build_args(sub):
    sub.add_argument("input", type=Path, help="source GeoParquet file")
    sub.add_argument("output", type=Path, help="output Parquet path")
    sub.add_argument(
        "--manifest", type=Path, default=None,
        help="manifest output path (default: OUTPUT with its suffix replaced by .gpqm)")
    sub.add_argument(
        "--encoding", choices=("geoarrow", "wkb"), default=None,
        help="geometry encoding to write (default: geoarrow)")
    sub.add_argument(
        "--lod-column", action="store_true", default=None, dest="lod_column",
        help="also write the per-row lod_level column into the output Parquet "
             "(default: off — the manifest's layer index is the level, so no co-geoparquet "
             "reader reads it; turn it on for LOD filtering in a plain GeoParquet "
             "reader)")
    sub.add_argument(
        "--vertex-err", action="store_true", default=None, dest="vertex_err",
        help="[lines/polygons] also write the per-vertex vertex_err column - each "
             "vertex's Douglas-Peucker importance as a log-quantised byte, in "
             "order-31 grid units, aligned with the geometry's vertices (default: "
             "off). Ignored with a warning on a point input, which has no vertex "
             "error to record")
    sub.add_argument(
        "--row-group-size", type=int, default=None, dest="row_group_size", metavar="N",
        help="rows per Parquet row group within one LOD level (default: 10000)")
    sub.add_argument(
        "--threads", type=int, default=None, metavar="N",
        help="DuckDB worker threads (default: 10)")
    sub.add_argument(
        "--memory-limit", default=None, dest="memory_limit", metavar="SIZE",
        help="DuckDB memory limit, e.g. 24GB (default: 24GB)")
    sub.add_argument(
        "--target-bytes", type=int, default=None, dest="target_bytes", metavar="N",
        help="[lines/polygons] byte budget per row group before it closes (default: 262144)")
    sub.add_argument(
        "--selector", choices=SELECTOR_NAMES, default=None,
        help="[lines/polygons] feature LOD selector (default: stroke for lines, auto for "
             "polygons)")
    sub.add_argument(
        "--class-order", type=_csv_strs, default=None, dest="class_order", metavar="A,B,C",
        help="[lines/polygons] comma-separated values of the input's `class` column, "
             "coarsest first; required with --selector=class. With the stroke selector "
             "(lines' default) it ranks strokes by class before length and chains "
             "segments only within one class")
    sub.add_argument(
        "--feature-levels", type=int, default=None, dest="n_feature_levels", metavar="N",
        help="[lines/polygons] number of budgeted LOD levels before the remainder level "
             "(default: as many as the data needs; 4 with --level-bytes none)")
    sub.add_argument(
        "--level-bytes", default=None, dest="level_bytes", metavar="N",
        help="[lines/polygons] cumulative geometry-byte budget for LOD level 0, the "
             "first paint a reader always fetches; each level above gets "
             "--level-ratio times more (default: 2097152). 0 or 'none' selects the "
             "older count-based ladder instead")
    sub.add_argument(
        "--level-ratio", type=int, default=None, dest="level_ratio", metavar="N",
        help="[lines/polygons] factor between consecutive LOD levels' byte budgets "
             "(default: 4)")
    sub.add_argument(
        "--attribute-offsets", default=None, dest="attribute_offsets", metavar="A,B|none",
        help="passthrough columns whose byte ranges the manifest addresses, "
             "so a reader can fetch them without reading the Parquet footer (default: every "
             "eligible column; 'none' disables). Each column grows the manifest by about "
             "a fifth, so narrow this on a wide input")
    sub.add_argument(
        "--batch-size", type=int, default=None, dest="batch_size", metavar="N",
        help="[lines/polygons] rows per streamed batch (default: 100000)")
    sub.add_argument(
        "--targets", type=_csv_ints, default=None, metavar="N,N,...",
        help="[points] comma-separated cumulative row-count ladder for LOD levels, "
             "e.g. 1000,5000,20000 (default: derived from occupied overview cells)")
    sub.add_argument(
        "--alpha", type=float, default=None, metavar="F",
        help="[points] density/rank blend for LOD assignment, 0..1 (default: 0.6)")
    sub.add_argument(
        "--batch-rows", type=int, default=None, dest="batch_rows", metavar="N",
        help="[points] rows per streamed batch (default: 200000)")
    sub.add_argument(
        "--spill-dir", type=Path, default=None, dest="spill_dir", metavar="DIR",
        help="directory DuckDB spills its sort to when it outgrows --memory-limit "
             "(default: its own temporary directory)")


def _add_inspect_args(sub):
    sub.add_argument("manifest", type=Path, help="path to a .gpqm manifest file")
    sub.add_argument(
        "--rows", type=int, default=8, metavar="N",
        help="row groups to preview per layer (default: 8)")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="co-geoparquet",
        description="Build and inspect cloud-optimized GeoParquet artifacts.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser(
        "build", help="build a cloud-optimized artifact from a GeoParquet file")
    _add_build_args(p_build)

    p_inspect = sub.add_parser(
        "inspect", help="print a readable summary of a .gpqm manifest")
    _add_inspect_args(p_inspect)

    p_embed = sub.add_parser(
        "embed-footer",
        help="add a trimmed Parquet footer to an existing artifact's .gpqm manifest")
    p_embed.add_argument("parquet", type=Path, nargs="+",
                         help="artifact .parquet file(s); each manifest is the .gpqm beside it")

    return parser


def _cmd_embed_footer(args, out=None):
    out = sys.stdout if out is None else out
    for parquet in args.parquet:
        manifest = parquet.with_suffix(".gpqm")
        if not parquet.exists() or not manifest.exists():
            raise FileNotFoundError(f"need both {parquet.name} and {manifest.name}")
        before = manifest.stat().st_size
        header = embed_footer(parquet, manifest)
        footer_bytes = len(base64.b64decode(header["footer"]))
        print(f"{manifest.name}: {before:,} -> {manifest.stat().st_size:,} B "
              f"(footer {footer_bytes:,} B, parquet {header['parquet_bytes']:,} B)", file=out)
    return 0


def _build_kwargs(args):
    """Only the options the user actually set, so `co_geoparquet.build()`'s own
    PointConfig/GeometryConfig defaults apply to everything else — the CLI
    never hardcodes a default a dataclass already owns."""
    kw = {}
    if args.lod_column:
        kw["lod_column"] = True
    if args.vertex_err:
        kw["vertex_err"] = True
    if args.row_group_size is not None:
        kw["row_group_size"] = args.row_group_size
    if args.threads is not None:
        kw["threads"] = args.threads
    if args.memory_limit is not None:
        kw["memory_limit"] = args.memory_limit
    if args.target_bytes is not None:
        kw["target_bytes"] = args.target_bytes
    if args.selector is not None:
        kw["selector"] = args.selector
    if args.class_order is not None:
        kw["class_order"] = args.class_order
    if args.n_feature_levels is not None:
        kw["n_feature_levels"] = args.n_feature_levels
    if args.level_bytes is not None:
        kw["level_bytes"] = _level_bytes(args.level_bytes)
    if args.level_ratio is not None:
        kw["level_ratio"] = args.level_ratio
    if args.attribute_offsets is not None:
        kw["attribute_offsets"] = (
            () if args.attribute_offsets == "none"
            else tuple(n.strip() for n in args.attribute_offsets.split(",") if n.strip()))
    if args.batch_size is not None:
        kw["batch_size"] = args.batch_size
    if args.targets is not None:
        kw["targets"] = args.targets
    if args.alpha is not None:
        kw["alpha"] = args.alpha
    if args.batch_rows is not None:
        kw["batch_rows"] = args.batch_rows
    if args.spill_dir is not None:
        kw["spill_dir"] = args.spill_dir
    return kw


def _cmd_build(args, out=None):
    out = sys.stdout if out is None else out
    if not args.input.exists():
        raise FileNotFoundError(f"input file not found: {args.input}")

    encoding = args.encoding or "geoarrow"
    kw = _build_kwargs(args)

    result = _build(args.input, args.output, args.manifest, encoding=encoding, **kw)

    print(f"wrote {result.parquet}", file=out)
    print(f"  rows            {result.rows:,}", file=out)
    if result.features is not None:
        print(f"  features        {result.features:,}", file=out)
    print(f"  levels          {result.levels}", file=out)
    print(f"  parquet bytes   {result.parquet_bytes:,}", file=out)
    print(f"  manifest bytes  {result.manifest_bytes:,}", file=out)
    print(f"  seconds         {result.seconds:.2f}", file=out)
    print(f"manifest: {result.manifest}", file=out)
    return 0


def _format_str(fmt_bytes):
    if fmt_bytes == Manifest.MAGIC:
        return "GPQM3 (delta+varint)"
    return repr(fmt_bytes)


def _cmd_inspect(args, out=None):
    out = sys.stdout if out is None else out
    if not args.manifest.exists():
        raise FileNotFoundError(f"manifest file not found: {args.manifest}")

    with gzip.open(args.manifest, "rb") as fh:
        magic = fh.read(8)
    m = Manifest.read(args.manifest)
    disk_bytes = args.manifest.stat().st_size
    total_rows = sum(int(l.row_count.sum()) for l in m.layers)

    print(f"file          {args.manifest}", file=out)
    print(f"format        {_format_str(magic)}", file=out)
    print(f"on disk       {disk_bytes:,} B gzipped", file=out)
    print(f"layers        {len(m.layers)}", file=out)
    print(f"row groups    {sum(len(l.row_count) for l in m.layers):,}", file=out)
    print(f"total rows    {total_rows:,}", file=out)
    print(f"encoding      {m.header.get('encoding', 'geoarrow')}", file=out)
    print(file=out)

    print("header:", file=out)
    for k, v in m.header.items():
        # `parquet_schema` is a list of a dozen-odd thrift schema elements - the
        # one header value that is structural rather than scalar. Summarised to
        # its leaf columns, which is what a reader actually looks at; the raw
        # list would bury every other key.
        if k == "parquet_schema" and isinstance(v, list):
            leaves = ", ".join(f"{e.get('name')} {e.get('type')}"
                               for e in v if e.get("type"))
            v = f"{len(v)} elements, leaves: {leaves}"
        # `footer` is kilobytes to megabytes of base64: its decoded size is the news.
        if k == "footer" and isinstance(v, str):
            v = f"{len(base64.b64decode(v)):,} B trimmed Parquet footer (base64)"
        print(f"  {k:<18} {v}", file=out)
    print(file=out)

    for li, layer in enumerate(m.layers):
        n = len(layer.row_count)
        rows = int(layer.row_count.sum())
        row_start_end = (int(layer.row_start[0]), int(layer.row_start[-1] + layer.row_count[-1]))
        # 0.2 writes one span for both encodings, so the layer arrays no longer
        # tell them apart - the header's `encoding` key does.
        kind = m.header.get("encoding", "geoarrow")
        extras = []
        if layer.has_num_values():
            extras.append("num_values")
        if layer.has_extent():
            extras.append("dilated-extent")
        if layer.has_verr():
            extras.append("vertex-err")
        extras_str = f", {'/'.join(extras)}" if extras else ""
        print(f"-- layer L{li}: {n} row groups, {rows:,} rows "
              f"(rows {row_start_end[0]:,}..{row_start_end[1]:,}, {kind}{extras_str})", file=out)
        show = list(range(min(args.rows, n)))
        if n > args.rows:
            show.append(n - 1)
        prev = None
        for i in show:
            if prev is not None and i != prev + 1:
                print(f"   ...  ({i - prev - 1} row groups omitted)", file=out)
            off, length = int(layer.byte_offset_geom[i]), int(layer.byte_length_geom[i])
            nv = (f"  values {int(layer.num_values[i]):>8,}"
                  if layer.has_num_values() else "")
            # Printed as the range it addresses, since that is how a reader uses
            # it: the vertex_err chunk ends where the geometry span begins.
            vr = (f"  verr {off - int(layer.byte_length_verr[i]):,}"
                  f"+{int(layer.byte_length_verr[i]):,}"
                  if layer.has_verr() else "")
            print(f"   rg {i:>5}  hilbert_start {int(layer.hilbert_start[i]):>20,}  "
                  f"row_start {int(layer.row_start[i]):>10,}  "
                  f"rows {int(layer.row_count[i]):>8,}  "
                  f"geom {off:,}+{length:,}{nv}{vr}", file=out)
            prev = i
        print(f"   end        hilbert_start {int(layer.hilbert_start[-1]):>20,}  <- sentinel",
              file=out)
        print(file=out)

    return 0


def _show_warning(message, category, filename, lineno, file=None, line=None):
    """Print a library warning the way errors are printed, without Python's file:line."""
    print(f"co-geoparquet: warning: {message}", file=sys.stderr)


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    with warnings.catch_warnings():
        warnings.showwarning = _show_warning
        try:
            if args.command == "build":
                return _cmd_build(args)
            if args.command == "inspect":
                return _cmd_inspect(args)
            if args.command == "embed-footer":
                return _cmd_embed_footer(args)
        except _EXPECTED_ERRORS as exc:
            print(f"co-geoparquet: error: {exc}", file=sys.stderr)
            return 1

    parser.error(f"unknown command {args.command!r}")  # pragma: no cover - argparse guards this
    return 2


if __name__ == "__main__":
    sys.exit(main())
