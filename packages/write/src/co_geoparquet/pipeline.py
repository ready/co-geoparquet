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

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .build import DensityBuilder
from .core.hilbert import xy_to_hilbert
from .core.quantize import lonlat_to_xy
from .io.geometry import GeoArrowGeometry
from .io.reader import GeoParquetReader
from .io.writer import (COGP_HILBERT, COGP_LAT, COGP_LON, COGP_X, COGP_Y,
                        RESERVED_PREFIX, VALID_ENCODINGS, VERTEX_ERR_COLUMN)
from .lod import Ladder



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
        if self.encoding not in VALID_ENCODINGS:
            raise ValueError(
                f"encoding must be one of {VALID_ENCODINGS!r}, got {self.encoding!r}")


@dataclass(frozen=True)
class FeatureConfig(BuildConfig):
    """One row per feature. LOD selects which features appear."""
    targets: tuple | None = None
    alpha: float = 0.6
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




def _check_no_reserved_columns(names):
    collisions = [n for n in names if n.startswith(RESERVED_PREFIX)]
    if collisions:
        raise ValueError(
            f"input column(s) {collisions} use the {RESERVED_PREFIX!r} prefix, "
            "which co-geoparquet reserves for its own internal columns. Rename them in "
            "the input before building."
        )


class _Pipeline:
    """What both pipelines share: they hold a config, and `run` is an alias for `build`.

    `run` existed twice, identically, as a two-line method. It stays as the name callers
    use; it is just not written out once per subclass any more.
    """

    def __init__(self, config: BuildConfig):
        self.config = config

    def build(self, src) -> BuildResult:
        raise NotImplementedError

    def run(self, src) -> BuildResult:
        return self.build(src)


class FeaturePipeline(_Pipeline):
    """build -> write, for data whose features occupy one row each (GeoParquet points)."""

    def _quantize_batch(self, batch, geometry_column):
        """One batch of source rows, quantized to the int32 grid and Hilbert-indexed.

        A row with a non-finite coordinate (e.g. a NaN point) is kept in the
        output but marked unrenderable with `hilbert = -1`.

        A point is one vertex, so the whole transform is elementwise and a batch
        boundary cannot change any row's result - which is what lets this read
        in batches at all.
        """
        wkb = np.asarray(batch.column(geometry_column).to_pylist(), dtype=object)
        geom = GeoArrowGeometry.from_wkb(wkb)
        lon, lat = geom.coords()

        good = np.isfinite(lon) & np.isfinite(lat)
        x = np.zeros(len(lon), dtype=np.int32)
        y = np.zeros(len(lon), dtype=np.int32)
        x[good], y[good] = lonlat_to_xy(lon[good], lat[good])

        h = np.full(len(lon), -1, dtype=np.int64)
        h[good] = xy_to_hilbert(x[good], y[good])

        out = pa.table(batch).drop_columns([geometry_column])
        out = out.append_column(COGP_X, pa.array(x))
        out = out.append_column(COGP_Y, pa.array(y))
        out = out.append_column(COGP_HILBERT, pa.array(h))
        # Exact source coordinates, for the writer to emit verbatim. A non-finite
        # input stays non-finite here rather than being coerced: those rows are
        # already marked unrenderable by `hilbert = -1` and land in the
        # NULL_LEVEL tail.
        out = out.append_column(COGP_LON, pa.array(lon))
        out = out.append_column(COGP_LAT, pa.array(lat))
        return out

    def _write_staging(self, src, geometry_column, path, batch_rows=200_000):
        """Quantize `src` (a `GeoParquetReader`) batch by batch into the staging
        Parquet at `path`.

        The staging file is what `build/density_builder.py` reads back through DuckDB, so
        it carries no `geo` metadata: that key still names the source's geometry
        column, which this file does not have, and DuckDB's Parquet reader
        errors on the dangling reference.
        """
        _check_no_reserved_columns(src.schema.names)

        writer = None
        try:
            for batch in src.batches(batch_rows):
                table = self._quantize_batch(batch, geometry_column)
                table = table.replace_schema_metadata(None)
                if writer is None:
                    writer = pq.ParquetWriter(str(path), table.schema,
                                              compression="zstd")
                writer.write_table(table)
            if writer is None:
                # `src.batches()` yields zero batches for a 0-row file, so there
                # is no batch to quantize and infer a schema from - and, unlike a
                # populated batch, an empty one can't be handed to
                # `_quantize_batch` either: GeoArrow's own type inference fails
                # on an empty WKB array the same way `GeoParquetReader.depth`'s
                # own empty-column guard does. Build the post-quantize schema by
                # hand instead and write zero rows, so `DensityBuilder` reaches
                # its own "input stream was empty" guard rather than being
                # handed a staging path that was never created.
                schema = src.schema.remove(
                    src.schema.get_field_index(geometry_column))
                for name, dtype in ((COGP_X, pa.int32()), (COGP_Y, pa.int32()),
                                    (COGP_HILBERT, pa.int64()),
                                    (COGP_LON, pa.float64()), (COGP_LAT, pa.float64())):
                    schema = schema.append(pa.field(name, dtype))
                # Same metadata strip as the populated-batch path above (see the
                # docstring): a lingering `geo` key would still name a column
                # this file does not have.
                schema = schema.with_metadata(None)
                writer = pq.ParquetWriter(str(path), schema, compression="zstd")
                writer.write_table(schema.empty_table())
        finally:
            if writer is not None:
                writer.close()

    def build(self, src) -> BuildResult:
        """Build from a GeoParquet path or an open `GeoParquetReader`, reading
        it in batches.

        A point occupies one row, so the quantize step is elementwise and the
        source never has to be held whole.
        """
        if not isinstance(src, GeoParquetReader):
            with GeoParquetReader(src, threads=self.config.threads,
                                 memory_limit=self.config.memory_limit) as reader:
                return self.build(reader)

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
                f"{VERTEX_ERR_COLUMN!r} column.",
                UserWarning, stacklevel=3)

        geometry_column = src.geometry_column
        # A staging file, not an output: the quantized rows written where
        # build/density_builder.py can read them back through DuckDB, which needs a path
        # rather than an in-memory table. Removed after a successful build.
        ingested = Path(str(cfg.out_parquet) + ".ingested.parquet")
        self._write_staging(src, geometry_column, ingested,
                            batch_rows=cfg.batch_rows)

        stats = DensityBuilder(
            cfg.out_parquet, cfg.out_manifest,
            memory_limit=cfg.memory_limit, threads=cfg.threads,
            batch_rows=cfg.batch_rows, spill_dir=cfg.spill_dir,
            encoding=cfg.encoding, row_group_size=cfg.row_group_size,
            targets=cfg.targets and list(cfg.targets), alpha=cfg.alpha,
            lod_column=cfg.lod_column,
            attribute_offsets=cfg.attribute_offsets).build(str(ingested))

        # Deliberately AFTER the builder returned rather than in a `finally`, so
        # a failed build keeps it - it is what the failing call read, and it can
        # be handed straight back to reproduce the failure without re-quantizing.
        # It is a full second copy of the input (4.5 GB on the Overture US points
        # artifact), which is why leaving it behind on success was worth a bug
        # fix rather than a shrug. `missing_ok` because a builder is free to
        # consume it.
        ingested.unlink(missing_ok=True)

        seconds = time.perf_counter() - t0
        return self._result(stats, seconds)

    def _result(self, stats, seconds) -> BuildResult:
        cfg = self.config
        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=None, levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})



@dataclass(frozen=True)
class VertexConfig(BuildConfig):
    """One row per feature (GeoParquet line/polygon). LOD selects which features
    appear, same as FeatureConfig; there is no vertex-level decimation, so there is
    no `tolerances` or chunking threshold to configure.

    `level_bytes`/`level_ratio` are the LOD ladder's cumulative geometry-byte
    budgets: level L holds features up to `level_bytes * level_ratio**L` of
    accumulated raw geometry (16 B/vertex), and `n_feature_levels` of them are
    budgeted before one remainder level. This is what bounds first paint, since
    the reader always fetches all of level 0 - see `lod.feature_selector` and
    docs/MEASUREMENTS.md section 2, which records what the ladder produces on the
    published artifacts.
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
    #: `None` picks by geometry family: `"stroke"` for lines, `"area"` for polygons
    #: (`lod.feature_selector.default_selector`).
    selector: str | None = None
    class_order: tuple[str, ...] | None = None
    target_bytes: int = 262_144
    batch_size: int = 100_000
    level_bytes: int | None = Ladder.DEFAULT_LEVEL_BYTES
    level_ratio: int = Ladder.DEFAULT_LEVEL_RATIO


class VertexPipeline(_Pipeline):
    """WKB -> feature levels -> one-row-per-feature GeoParquet geometry artifact."""

    def build(self, src) -> BuildResult:
        """Build from a GeoParquet path or an open `GeoParquetReader`, streaming.

        The source is never decoded whole: `build/feature_builder.py` reads it in
        batches, which is what keeps a line/polygon input tractable (a road
        segment reaches 4,057 vertices).
        """
        if not isinstance(src, GeoParquetReader):
            with GeoParquetReader(src, threads=self.config.threads,
                                 memory_limit=self.config.memory_limit) as reader:
                return self.build(reader)
        return self._DensityBuilder(src)

    def _DensityBuilder(self, src) -> BuildResult:
        cfg = self.config
        from .build import FeatureBuilder

        t0 = time.perf_counter()
        class_column = "class" if cfg.selector == "class" else None
        stats = FeatureBuilder(
            cfg.out_parquet, cfg.out_manifest,
            selector=cfg.selector, class_column=class_column,
            n_levels=cfg.n_feature_levels, class_order=cfg.class_order,
            level_bytes=cfg.level_bytes, level_ratio=cfg.level_ratio,
            oversize_span=cfg.oversize_span, row_group_size=cfg.row_group_size,
            target_bytes=cfg.target_bytes, threads=cfg.threads,
            sidecar_memory_limit=cfg.memory_limit, sort_memory_limit=cfg.memory_limit,
            batch_size=cfg.batch_size, encoding=cfg.encoding,
            lod_column=cfg.lod_column, vertex_err=cfg.vertex_err,
            attribute_offsets=cfg.attribute_offsets).build(src)
        seconds = time.perf_counter() - t0

        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=stats["features"], levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})



def build(src, out_parquet, out_manifest=None, *, encoding="geoarrow", **kw):
    """Build a cloud-optimized artifact from a GeoParquet file.

    The geometry's GeoArrow nesting depth selects the pipeline: depth 0 (points)
    goes through FeaturePipeline, depth >= 1 (lines, polygons) through
    VertexPipeline. Both write one row per feature, and both stream.

    `encoding` is `"geoarrow"` (default) or `"wkb"` — see `BuildConfig.encoding`.
    This function does not resolve it independently: it is forwarded straight
    into `FeatureConfig`/`VertexConfig`, whose own default is the same
    `"geoarrow"`, so calling `co_geoparquet.build()` and constructing a config
    directly always agree on the default with no separate resolution path to
    drift.
    """
    out_parquet = Path(out_parquet)
    out_manifest = Path(out_manifest) if out_manifest else out_parquet.with_suffix(".gpqm")

    # Resolve from `kw` (not yet a BuildConfig) rather than re-hardcoding 10/"24GB"
    # here: a caller's `--threads`/`--memory-limit` must reach the depth peek and
    # the sidecar scan, the heaviest DuckDB pass in a streaming build, not just
    # the pipeline's own connections downstream.
    threads = kw.get("threads", BuildConfig.threads)
    memory_limit = kw.get("memory_limit", BuildConfig.memory_limit)
    with GeoParquetReader(src, threads=threads, memory_limit=memory_limit) as reader:
        depth = reader.depth
        cls = FeatureConfig if depth == 0 else VertexConfig
        pipe = FeaturePipeline if depth == 0 else VertexPipeline
        cfg = cls(out_parquet=out_parquet, out_manifest=out_manifest,
                  encoding=encoding, **kw)
        return pipe(cfg).build(reader)
