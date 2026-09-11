"""Configuration objects and pipeline classes over the build primitives.

Both paths write one row per feature — FeaturePipeline for points, VertexPipeline
for lines and polygons (named for history; it no longer chunks by vertex). LOD
selects which features appear at a given level in both; neither decimates a
feature's own vertices.

These classes orchestrate and never compute. Every algorithm lives in `build/`
and `lod/`; anything here that starts doing arithmetic on coordinates belongs
one layer down.
"""
import time
import warnings
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .build import feature as _build_feature
from .build import stream as _build_stream
from .build import vertex as _build_vertex
from .core.hilbert import xy_to_hilbert
from .core.quantize import lonlat_to_xy
from .io import sources as _sources
from .io.geoparquet import _find_geometry_column
from .lod.feature import (DEFAULT_LEVEL_BYTES, DEFAULT_LEVEL_RATIO, levels_by_area,
                          levels_by_area_bytes, levels_by_class, levels_by_class_bytes)

_VALID_ENCODINGS = ("geoarrow", "wkb")


@dataclass(frozen=True)
class BuildConfig:
    """`lod_column` writes the per-row `lod_level: uint8` column into the output
    Parquet. OFF by default: manifest 0.2's layer index IS the level (a row group
    never straddles one) and the geometry span deliberately excludes the column,
    so this format's own reader never fetches it - writing it would add a column
    to someone's data for nobody. Turn it on for a consumer that wants LOD
    filtering in a plain GeoParquet reader (`WHERE lod_level <= 1`); the manifest
    header then records `lod_column: true` so a reader can tell without the
    footer. Either way the level still decides row order and row-group
    boundaries internally - only the output column is optional.

    `vertex_err` writes the per-vertex `vertex_err: list<uint8>` column - each
    vertex's Douglas-Peucker importance, log-quantised, in order-31 grid units -
    immediately before `geometry`, and records `byte_length_verr` per row group in
    the manifest so a reader can fetch it in the same range as the geometry. Also
    OFF by default, and for a plainer reason than `lod_column`: it is roughly a
    byte per vertex of data nothing in the current read path uses yet, and it only
    means anything for lines and polygons. Declared here rather than on
    `VertexConfig` so `co_geoparquet.build(..., vertex_err=True)` and `co-geoparquet build
    --vertex-err` are accepted whatever the input geometry turns out to be; a
    POINT build warns and ignores it (a point has no chord to deviate from)
    rather than failing.
    """
    out_parquet: Path
    out_manifest: Path
    row_group_size: int = 10_000
    threads: int = 10
    memory_limit: str = "24GB"
    encoding: str = "geoarrow"
    lod_column: bool = False
    vertex_err: bool = False
    #: Passthrough attribute columns whose byte ranges the manifest addresses, so a reader
    #: can fetch one without reading the Parquet footer. `None` (the default) addresses every
    #: eligible column; a tuple narrows it; `()` addresses none. Each addressed column adds
    #: two arrays of one value per row group to the manifest -- measured at about a fifth of
    #: its size per column -- which is what narrowing is for on a wide input. Both pipelines
    #: honour it; see docs/FORMAT.md, "Attribute columns".
    attribute_offsets: tuple[str, ...] | None = None

    def __post_init__(self):
        if self.encoding not in _VALID_ENCODINGS:
            raise ValueError(
                f"encoding must be one of {_VALID_ENCODINGS!r}, got {self.encoding!r}")


@dataclass(frozen=True)
class FeatureConfig(BuildConfig):
    """One row per feature. LOD selects which features appear."""
    targets: tuple | None = None
    alpha: float = 0.6
    streaming: bool = False
    batch_rows: int = 200_000
    spill_dir: Path | None = None


@dataclass(frozen=True)
class BuildResult:
    parquet: Path
    manifest: Path
    rows: int
    features: int | None
    levels: int
    parquet_bytes: int
    manifest_bytes: int
    seconds: float
    stages: dict = field(default_factory=dict)


#: Internal columns FeaturePipeline appends to carry quantized coordinates and the
#: Hilbert index into the low-level builder (build/feature.py, build/stream.py).
#: Reserved so they can never collide with a passthrough attribute column from
#: the input GeoParquet - `x` and `y` in particular are extremely common
#: attribute names, and a plain "x"/"y" collision either crashes
#: (ArrowInvalid: Multiple matches for FieldRef.Name(x)) or, worse, resolves
#: silently to the wrong column later on. See build/feature.py's
#: `resolve_leaf_index` for the other half of this fix.
COGP_X = "__cogp_x"
COGP_Y = "__cogp_y"
COGP_HILBERT = "__cogp_hilbert"
# The SOURCE lon/lat, carried through so the writer never has to reconstruct a coordinate
# from its quantized form. `__cogp_x`/`__cogp_y` are index inputs -- they feed the Hilbert
# key and the density quota, both of which work in grid space -- and they are lossy by
# construction (18.7mm). Writing the de-quantized grid value back out made every point
# artifact unfaithful to its source for no benefit: the output is float64 either way, so it
# was paying 16 bytes per vertex to store ~31 bits per axis. See build/vertex.py, which has
# always read source coordinates and is bit-faithful as a result.
COGP_LON = "__cogp_lon"
COGP_LAT = "__cogp_lat"
_RESERVED_INTERNAL_COLUMNS = (COGP_X, COGP_Y, COGP_HILBERT, COGP_LON, COGP_LAT)
_RESERVED_PREFIX = "__cogp_"


def _check_no_reserved_columns(names):
    collisions = [n for n in names if n.startswith(_RESERVED_PREFIX)]
    if collisions:
        raise ValueError(
            f"input column(s) {collisions} use the {_RESERVED_PREFIX!r} prefix, "
            "which co-geoparquet reserves for its own internal columns. Rename them in "
            "the input before building."
        )


def _resolve_geometry_column(src):
    """The geometry column name for a GeoParquet file, via the same precedence
    `io/geoparquet.py`'s `_find_geometry_column` already uses for `.build()`
    (explicit arg, then `geo` metadata's primary_column, then a literal
    'geometry') - reused rather than duplicated, so `.levels()` (which reads a
    raw path straight through DuckDB) and `.build()` (which reads via
    `read_geoparquet`) cannot silently disagree on which column is geometry.

    Reads only the Parquet schema, not any row data - `.levels()` stays a cheap
    DuckDB scan, it does not materialise coordinates the way `.build()` does.

    Falls back to a literal 'wkb' column, if present, when `_find_geometry_column`
    finds nothing: plain Parquet with a `wkb` column and no `geo` metadata at all
    is `.levels()`'s own pre-existing convention (matching `areas_from_wkb`'s old
    hardcoded default, and the convention `io/sources.py`'s own tests use) and
    must keep working, not just the GeoParquet case this fix adds.
    """
    schema = pq.ParquetFile(str(src)).schema_arrow
    table_like = SimpleNamespace(column_names=schema.names,
                                 schema=SimpleNamespace(metadata=schema.metadata))
    try:
        return _find_geometry_column(table_like, None)
    except ValueError:
        if "wkb" in schema.names:
            return "wkb"
        raise


class FeaturePipeline:
    """build -> write, for data whose features occupy one row each (GeoParquet points)."""

    def __init__(self, config: FeatureConfig):
        self.config = config

    def _quantize_and_index(self, source):
        """Quantize lon/lat to the int32 grid and Hilbert-index it.

        Mirrors what the old CSV/Parquet `ingest` step did, but starting from an
        already-decoded `GeoSource` instead of a file: a row with a non-finite
        coordinate (e.g. a NaN point) is kept in the output but marked
        unrenderable with `hilbert = -1`, exactly as `co_geoparquet.io.ingest` used to.
        """
        _check_no_reserved_columns(source.table.column_names)

        lon = np.asarray(source.x, dtype=np.float64)
        lat = np.asarray(source.y, dtype=np.float64)
        good = np.isfinite(lon) & np.isfinite(lat)

        x = np.zeros(len(lon), dtype=np.int32)
        y = np.zeros(len(lon), dtype=np.int32)
        x[good], y[good] = lonlat_to_xy(lon[good], lat[good])

        h = np.full(len(lon), -1, dtype=np.int64)
        h[good] = xy_to_hilbert(x[good], y[good])

        table = source.table.drop_columns([source.geometry_column])
        table = table.append_column(COGP_X, pa.array(x))
        table = table.append_column(COGP_Y, pa.array(y))
        table = table.append_column(COGP_HILBERT, pa.array(h))
        # Exact source coordinates, for the writer to emit verbatim. A non-finite input
        # stays non-finite here rather than being coerced: those rows are already marked
        # unrenderable by `hilbert = -1` and land in the NULL_LEVEL tail.
        table = table.append_column(COGP_LON, pa.array(lon))
        table = table.append_column(COGP_LAT, pa.array(lat))
        # The source table's schema metadata still carries the GeoParquet `geo` key,
        # which names `source.geometry_column` as the primary geometry column - a
        # column this table no longer has. DuckDB's Parquet reader (build_streaming's
        # path) auto-detects that key and errors on the dangling reference, so drop
        # it: this temporary file is quantized ints, not GeoParquet.
        return table.replace_schema_metadata(None)

    def build_from_source(self, source) -> BuildResult:
        """Build from an already-decoded `GeoSource` — no re-read of the GeoParquet file.

        `source.depth` must be 0 (points): one row per feature is exactly what a
        point occupies. Lines and polygons go through `VertexPipeline` instead.
        """
        if source.depth != 0:
            raise ValueError(
                f"FeaturePipeline handles points only (depth 0), got depth {source.depth}; "
                "lines and polygons are chunked by VertexPipeline instead.")

        cfg = self.config
        t0 = time.perf_counter()

        if cfg.vertex_err:
            # Not an error: `vertex_err` lives on BuildConfig so one flag works
            # for any input (see BuildConfig), and a user pointing it at a point
            # file has asked for something that does not exist rather than
            # something wrong. A point IS its own geometry - there is no chord it
            # deviates from - so there is nothing to record.
            warnings.warn(
                "vertex_err=True has no effect on a point build: a point has no "
                "vertex error to record. Ignoring it; the output carries no "
                f"{_build_vertex.VERTEX_ERR_COLUMN!r} column.",
                UserWarning, stacklevel=3)

        table = self._quantize_and_index(source)
        # A staging file, not an output: the quantized table written where both
        # builders below can read it back (the streaming one reads it through
        # DuckDB, which needs a path rather than an in-memory table). It is
        # removed after a successful build - see below.
        ingested = Path(str(cfg.out_parquet) + ".ingested.parquet")
        pq.write_table(table, ingested, compression="zstd")

        common = dict(row_group_size=cfg.row_group_size,
                      targets=cfg.targets and list(cfg.targets), alpha=cfg.alpha,
                      lod_column=cfg.lod_column,
                      attribute_offsets=cfg.attribute_offsets)

        if cfg.streaming:
            stats = _build_stream.build_streaming(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest),
                memory_limit=cfg.memory_limit, threads=cfg.threads,
                batch_rows=cfg.batch_rows, spill_dir=cfg.spill_dir,
                encoding=cfg.encoding, **common)
        else:
            stats = _build_feature.build(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest),
                encoding=cfg.encoding, **common)

        # The staging file has served its purpose: a build writes TWO files and
        # nothing else. Deliberately AFTER the builder returned rather than in a
        # `finally`, so a failed build keeps it - it is what the failing call read,
        # and it can be handed straight back to `co_geoparquet.build.feature.build()` to
        # reproduce the failure without re-quantizing. It is a full second copy of
        # the input (4.5 GB on the Overture US points artifact), which is why
        # leaving it behind on success was worth a bug fix rather than a shrug.
        # `missing_ok` because a builder is free to consume it.
        ingested.unlink(missing_ok=True)

        seconds = time.perf_counter() - t0

        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=None, levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})

    def build(self, src) -> BuildResult:
        """Build from a GeoParquet path. Reads it, then delegates to `build_from_source`."""
        from .io.geoparquet import read_geoparquet
        return self.build_from_source(read_geoparquet(src))

    def run(self, src) -> BuildResult:
        return self.build(src)


@dataclass(frozen=True)
class VertexConfig(BuildConfig):
    """One row per feature (GeoParquet line/polygon). LOD selects which features
    appear, same as FeatureConfig; there is no vertex-level decimation anymore, so
    unlike the old chunked path there is no `tolerances` or chunking threshold to
    configure.

    `level_bytes`/`level_ratio` are the LOD ladder's cumulative geometry-byte
    budgets: level L holds features up to `level_bytes * level_ratio**L` of
    accumulated raw geometry (16 B/vertex), and `n_feature_levels` of them are
    budgeted before one remainder level. This is what bounds first paint, since
    the reader always fetches all of level 0 - see `lod.feature` and
    docs/superpowers/specs/2026-09-03-byte-capped-lod-ladder-design.md.
    `level_bytes=None` restores the count-based ladder (a fraction of the feature
    count by area, or whole classes), which is what anyone who needs unpunctured
    road classes wants.

    `oversize_span` still overrides the ladder afterwards - a feature wider than it
    is forced to level 0 whatever the budget said, because every viewport it touches
    needs it - so level 0 can exceed `level_bytes` by exactly those features. That
    interaction is unchanged by the byte cap.

    `target_bytes` is a different budget with a similar name: it closes a ROW
    GROUP, downstream of the ladder, and is unaffected by `level_bytes`.
    """
    n_feature_levels: int = 4
    oversize_span: int = 2**31 // 64
    selector: str = "area"
    class_order: tuple[str, ...] | None = None
    streaming: bool = False
    target_bytes: int = 262_144
    batch_size: int = 100_000
    level_bytes: int | None = DEFAULT_LEVEL_BYTES
    level_ratio: int = DEFAULT_LEVEL_RATIO


class VertexPipeline:
    """WKB -> feature levels -> one-row-per-feature GeoParquet geometry artifact."""

    def __init__(self, config: VertexConfig):
        self.config = config

    def levels(self, src):
        """One LOD level per feature, in file row order.

        The byte ladder (`cfg.level_bytes`, the default) needs the selector's
        ranking key, each feature's vertex count and its renderability; all three
        come out of ONE DuckDB scan (`io.sources.geometry_stats_from_wkb`) because
        this path has no cheap sidecar to re-read the way the streaming path does.
        The count ladder needs only the ranking key, so it keeps the narrower
        queries: ST_Area, or nothing at all but the class column.
        """
        cfg = self.config
        self._check_selector()
        if cfg.level_bytes:
            stats = _sources.geometry_stats_from_wkb(
                src, wkb_col=_resolve_geometry_column(src),
                area=cfg.selector == "area", length=cfg.selector == "class",
                threads=cfg.threads, memory_limit=cfg.memory_limit)
            classes = (None if cfg.selector == "area" else
                       pq.read_table(src, columns=["class"]).column("class").to_pylist())
            return self._levels_from_stats(stats, classes)

        if cfg.selector == "area":
            wkb_col = _resolve_geometry_column(src)
            areas = _sources.areas_from_wkb(
                src, wkb_col=wkb_col, threads=cfg.threads, memory_limit=cfg.memory_limit)
            return levels_by_area(areas, n_levels=cfg.n_feature_levels)
        classes = pq.read_table(src, columns=["class"]).column("class").to_pylist()
        return levels_by_class(classes, list(cfg.class_order), cfg.n_feature_levels)

    def _levels_from_source(self, source):
        """Same as `levels()`, but from an already-decoded `GeoSource` — no file to re-read."""
        cfg = self.config
        self._check_selector()
        if cfg.level_bytes:
            wkb = np.asarray(
                source.table.column(source.geometry_column).to_pylist(), dtype=object)
            stats = _sources.geometry_stats_from_wkb_array(
                wkb, area=cfg.selector == "area", length=cfg.selector == "class",
                threads=cfg.threads, memory_limit=cfg.memory_limit)
            classes = (None if cfg.selector == "area"
                       else source.table.column("class").to_pylist())
            return self._levels_from_stats(stats, classes)

        if cfg.selector == "area":
            wkb = np.asarray(
                source.table.column(source.geometry_column).to_pylist(), dtype=object)
            areas = _sources.areas_from_wkb_array(
                wkb, threads=cfg.threads, memory_limit=cfg.memory_limit)
            return levels_by_area(areas, n_levels=cfg.n_feature_levels)
        classes = source.table.column("class").to_pylist()
        return levels_by_class(classes, list(cfg.class_order), cfg.n_feature_levels)

    def _check_selector(self):
        """Validate the selector/class_order pair before any scan runs, so both
        `levels()` and `_levels_from_source()` reject the same inputs the same way."""
        cfg = self.config
        if cfg.selector not in ("area", "class"):
            raise ValueError(
                f"unknown selector {cfg.selector!r}; expected 'area' or 'class'")
        if cfg.selector == "class" and cfg.class_order is None:
            raise ValueError(
                "selector='class' requires class_order: pass the class names in "
                "priority order, coarsest first. There is no default taxonomy."
            )

    def _levels_from_stats(self, stats, classes):
        """Cut the byte ladder over one `io.sources.geometry_stats_from_wkb` result.

        Shared by both entry points, and it is the same pair of calls
        `build/vertex_stream.py`'s `assign_levels` makes over the sidecar's columns
        - the two paths must cut the identical ladder or the byte-identity
        guarantee between them breaks.
        """
        cfg = self.config
        if cfg.selector == "area":
            return levels_by_area_bytes(
                stats["area"], stats["npoints"], level_bytes=cfg.level_bytes,
                n_levels=cfg.n_feature_levels, ratio=cfg.level_ratio,
                renderable=stats["renderable"])
        return levels_by_class_bytes(
            classes, list(cfg.class_order), stats["npoints"], lengths=stats["length"],
            level_bytes=cfg.level_bytes, n_levels=cfg.n_feature_levels,
            ratio=cfg.level_ratio, renderable=stats["renderable"])

    def build_from_source(self, source) -> BuildResult:
        """Build from an already-decoded `GeoSource` — no re-read of the GeoParquet file."""
        cfg = self.config
        t0 = time.perf_counter()
        lv = self._levels_from_source(source)

        stats = _build_vertex.build_geometry(
            source, lv, str(cfg.out_parquet), str(cfg.out_manifest),
            row_group_size=cfg.row_group_size, oversize_span=cfg.oversize_span,
            target_bytes=cfg.target_bytes, encoding=cfg.encoding,
            level_bytes=cfg.level_bytes, level_ratio=cfg.level_ratio,
            lod_column=cfg.lod_column, vertex_err=cfg.vertex_err,
            attribute_offsets=cfg.attribute_offsets)

        seconds = time.perf_counter() - t0
        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=stats["features"], levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})

    def build(self, src) -> BuildResult:
        """Build from a GeoParquet path.

        `cfg.streaming=False` (default): reads the whole file through
        `read_geoparquet`, then delegates to `build_from_source` - the
        in-memory path.

        `cfg.streaming=True`: routes straight to `build/vertex_stream.py`'s
        `build_geometry_streaming` over `src` itself, never calling
        `read_geoparquet` - that call decodes every feature's full coordinate
        array up front (`io.prepare._coords_and_counts`), exactly the cost the
        streaming path exists to avoid for large line/polygon inputs (a road
        segment reaches 4,057 vertices). Points don't have this problem
        (`FeaturePipeline`'s own streaming path still reads through
        `read_geoparquet` - see its docstring) so this branch is specific to
        `VertexPipeline`.
        """
        if self.config.streaming:
            return self._build_streaming(src)
        from .io.geoparquet import read_geoparquet
        return self.build_from_source(read_geoparquet(src))

    def _build_streaming(self, src) -> BuildResult:
        cfg = self.config
        from .build import vertex_stream as _build_vertex_stream

        t0 = time.perf_counter()
        class_column = "class" if cfg.selector == "class" else None
        stats = _build_vertex_stream.build_geometry_streaming(
            str(src), str(cfg.out_parquet), str(cfg.out_manifest),
            selector=cfg.selector, class_column=class_column,
            n_levels=cfg.n_feature_levels, class_order=cfg.class_order,
            level_bytes=cfg.level_bytes, level_ratio=cfg.level_ratio,
            oversize_span=cfg.oversize_span, row_group_size=cfg.row_group_size,
            target_bytes=cfg.target_bytes, threads=cfg.threads,
            sidecar_memory_limit=cfg.memory_limit, sort_memory_limit=cfg.memory_limit,
            batch_size=cfg.batch_size, encoding=cfg.encoding,
            lod_column=cfg.lod_column, vertex_err=cfg.vertex_err,
            attribute_offsets=cfg.attribute_offsets)
        seconds = time.perf_counter() - t0

        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=stats["features"], levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})

    def run(self, src) -> BuildResult:
        return self.build(src)


def _peek_geometry_depth(src, threads=10, memory_limit="24GB"):
    """The GeoArrow nesting depth of `src`'s geometry column, without decoding
    the file's geometry: a `LIMIT 1` DuckDB scan, same convention as
    `io/sidecar.py`'s own geometry-column auto-detection. Lets `build()`'s
    `streaming=True` branch pick FeaturePipeline vs VertexPipeline the way
    `source.depth == 0` does for the non-streaming path, without paying
    `read_geoparquet`'s full-file decode first - the very cost `streaming=True`
    exists to avoid for line/polygon input.
    """
    from .io.prepare import geometry_depth
    from .io.sidecar import _detect_geometry_column
    from .io.sources import connect

    geom_col = _detect_geometry_column(src, None)
    con = connect(threads=threads, memory_limit=memory_limit, spatial=False)
    src_str = str(src).replace("'", "''")
    t = con.execute(f'SELECT "{geom_col}" FROM read_parquet(\'{src_str}\') LIMIT 1'
                    ).to_arrow_table()
    wkb = np.asarray(t.column(0).to_pylist(), dtype=object)
    return geometry_depth(wkb)


def build(src, out_parquet, out_manifest=None, *, encoding="geoarrow", **kw):
    """Build a cloud-optimized artifact from a GeoParquet file.

    The geometry's GeoArrow nesting depth selects the pipeline: depth 0 (points)
    goes through FeaturePipeline, depth >= 1 (lines, polygons) through
    VertexPipeline. Both write one row per feature.

    `encoding` is `"geoarrow"` (default) or `"wkb"` — see `BuildConfig.encoding`.
    This function does not resolve it independently: it is forwarded straight
    into `FeatureConfig`/`VertexConfig`, whose own default is the same
    `"geoarrow"`, so calling `co_geoparquet.build()` and constructing a config directly
    always agree on the default with no separate resolution path to drift.
    """
    out_parquet = Path(out_parquet)
    out_manifest = Path(out_manifest) if out_manifest else out_parquet.with_suffix(".gpqm")

    if kw.get("streaming", False):
        # Peek the depth cheaply (a LIMIT-1 scan) instead of `read_geoparquet`'s
        # full decode - for line/polygon input that decode is exactly what
        # streaming=True exists to avoid. Points stay on `read_geoparquet` (see
        # `VertexPipeline.build`'s docstring: FeaturePipeline's own streaming
        # path already reads through it, and a point's decode is cheap - one
        # coordinate per feature, not one per vertex).
        from .io.geoparquet import read_geoparquet
        depth = _peek_geometry_depth(src)
        if depth == 0:
            cfg = FeatureConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                               encoding=encoding, **kw)
            return FeaturePipeline(cfg).build_from_source(read_geoparquet(src))
        cfg = VertexConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                           encoding=encoding, **kw)
        return VertexPipeline(cfg).build(src)

    from .io.geoparquet import read_geoparquet
    source = read_geoparquet(src)

    if source.depth == 0:
        cfg = FeatureConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                           encoding=encoding, **kw)
        return FeaturePipeline(cfg).build_from_source(source)
    cfg = VertexConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                       encoding=encoding, **kw)
    return VertexPipeline(cfg).build_from_source(source)
