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
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .build import feature as _build_feature
from .build import stream as _build_stream
from .build import vertex as _build_vertex
from .core.hilbert import xy_to_hilbert
from .core.quantize import lonlat_to_xy
from .io import sources as _sources
from .lod.feature import levels_by_area, levels_by_class

_VALID_ENCODINGS = ("geoarrow", "wkb")


@dataclass(frozen=True)
class BuildConfig:
    out_parquet: Path
    out_manifest: Path
    row_group_size: int = 10_000
    threads: int = 10
    memory_limit: str = "24GB"
    encoding: str = "geoarrow"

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
_RESERVED_INTERNAL_COLUMNS = (COGP_X, COGP_Y, COGP_HILBERT)
_RESERVED_PREFIX = "__cogp_"


def _check_no_reserved_columns(names):
    collisions = [n for n in names if n.startswith(_RESERVED_PREFIX)]
    if collisions:
        raise ValueError(
            f"input column(s) {collisions} use the {_RESERVED_PREFIX!r} prefix, "
            "which cogp reserves for its own internal columns. Rename them in "
            "the input before building."
        )


class FeaturePipeline:
    """build -> write, for data whose features occupy one row each (GeoParquet points)."""

    def __init__(self, config: FeatureConfig):
        self.config = config

    def _quantize_and_index(self, source):
        """Quantize lon/lat to the int32 grid and Hilbert-index it.

        Mirrors what the old CSV/Parquet `ingest` step did, but starting from an
        already-decoded `GeoSource` instead of a file: a row with a non-finite
        coordinate (e.g. a NaN point) is kept in the output but marked
        unrenderable with `hilbert = -1`, exactly as `cogp.io.ingest` used to.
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

        table = self._quantize_and_index(source)
        ingested = Path(str(cfg.out_parquet) + ".ingested.parquet")
        pq.write_table(table, ingested, compression="zstd")

        common = dict(row_group_size=cfg.row_group_size,
                      targets=cfg.targets and list(cfg.targets), alpha=cfg.alpha)

        if cfg.streaming:
            if cfg.encoding != "geoarrow":
                raise NotImplementedError(
                    f"encoding={cfg.encoding!r} is not supported with streaming=True; "
                    "build/stream.py only implements the GeoArrow output path. Use "
                    "streaming=False for a WKB build."
                )
            stats = _build_stream.build_streaming(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest),
                memory_limit=cfg.memory_limit, threads=cfg.threads,
                batch_rows=cfg.batch_rows, spill_dir=cfg.spill_dir, **common)
        else:
            stats = _build_feature.build(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest),
                encoding=cfg.encoding, **common)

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
    configure."""
    n_feature_levels: int = 4
    oversize_span: int = 2**31 // 64
    selector: str = "area"
    class_order: tuple[str, ...] | None = None


class VertexPipeline:
    """WKB -> feature levels -> one-row-per-feature GeoParquet geometry artifact."""

    def __init__(self, config: VertexConfig):
        self.config = config

    def levels(self, src):
        """One LOD level per feature, in file row order.

        Areas come from DuckDB's ST_Area; the class selector needs no geometry
        at all, only the class column.
        """
        cfg = self.config
        if cfg.selector == "area":
            areas = _sources.areas_from_wkb(
                src, threads=cfg.threads, memory_limit=cfg.memory_limit)
            return levels_by_area(areas, n_levels=cfg.n_feature_levels)
        if cfg.selector == "class":
            if cfg.class_order is None:
                raise ValueError(
                    "selector='class' requires class_order: pass the class names in "
                    "priority order, coarsest first. There is no default taxonomy."
                )
            classes = pq.read_table(src, columns=["class"]).column("class").to_pylist()
            return levels_by_class(classes, list(cfg.class_order), cfg.n_feature_levels)
        raise ValueError(f"unknown selector {cfg.selector!r}; expected 'area' or 'class'")

    def _levels_from_source(self, source):
        """Same as `levels()`, but from an already-decoded `GeoSource` — no file to re-read."""
        cfg = self.config
        if cfg.selector == "area":
            wkb = np.asarray(
                source.table.column(source.geometry_column).to_pylist(), dtype=object)
            areas = _sources.areas_from_wkb_array(
                wkb, threads=cfg.threads, memory_limit=cfg.memory_limit)
            return levels_by_area(areas, n_levels=cfg.n_feature_levels)
        if cfg.selector == "class":
            if cfg.class_order is None:
                raise ValueError(
                    "selector='class' requires class_order: pass the class names in "
                    "priority order, coarsest first. There is no default taxonomy."
                )
            classes = source.table.column("class").to_pylist()
            return levels_by_class(classes, list(cfg.class_order), cfg.n_feature_levels)
        raise ValueError(f"unknown selector {cfg.selector!r}; expected 'area' or 'class'")

    def build_from_source(self, source) -> BuildResult:
        """Build from an already-decoded `GeoSource` — no re-read of the GeoParquet file."""
        cfg = self.config
        if cfg.encoding != "geoarrow":
            raise NotImplementedError(
                f"encoding={cfg.encoding!r} is not supported by VertexPipeline "
                "(lines/polygons); build/vertex.py only implements the GeoArrow "
                "output path."
            )
        t0 = time.perf_counter()
        lv = self._levels_from_source(source)

        stats = _build_vertex.build_geometry(
            source, lv, str(cfg.out_parquet), str(cfg.out_manifest),
            row_group_size=cfg.row_group_size, oversize_span=cfg.oversize_span)

        seconds = time.perf_counter() - t0
        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=stats["features"], levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})

    def build(self, src) -> BuildResult:
        """Build from a GeoParquet path. Reads it, then delegates to `build_from_source`."""
        from .io.geoparquet import read_geoparquet
        return self.build_from_source(read_geoparquet(src))

    def run(self, src) -> BuildResult:
        return self.build(src)


def build(src, out_parquet, out_manifest=None, *, encoding="geoarrow", **kw):
    """Build a cloud-optimized artifact from a GeoParquet file.

    The geometry's GeoArrow nesting depth selects the pipeline: depth 0 (points)
    goes through FeaturePipeline, depth >= 1 (lines, polygons) through
    VertexPipeline. Both write one row per feature.

    `encoding` is `"geoarrow"` (default) or `"wkb"` — see `BuildConfig.encoding`.
    This function does not resolve it independently: it is forwarded straight
    into `FeatureConfig`/`VertexConfig`, whose own default is the same
    `"geoarrow"`, so calling `cogp.build()` and constructing a config directly
    always agree on the default with no separate resolution path to drift.
    """
    from .io.geoparquet import read_geoparquet

    out_parquet = Path(out_parquet)
    out_manifest = Path(out_manifest) if out_manifest else out_parquet.with_suffix(".gpqm")
    source = read_geoparquet(src)

    if source.depth == 0:
        cfg = FeatureConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                           encoding=encoding, **kw)
        return FeaturePipeline(cfg).build_from_source(source)
    cfg = VertexConfig(out_parquet=out_parquet, out_manifest=out_manifest,
                       encoding=encoding, **kw)
    return VertexPipeline(cfg).build_from_source(source)
