"""Configuration objects and pipeline classes over the build primitives.

Named by row grain, which is the real difference between the two paths:

    FeaturePipeline  one row per feature                        LOD selects features
    VertexPipeline   one row per (feature, part, vertex level)  LOD also decimates vertices

These classes orchestrate and never compute. Every algorithm lives in `build/`
and `lod/`; anything here that starts doing arithmetic on coordinates belongs
one layer down.
"""
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

from .build import feature as _build_feature
from .build import stream as _build_stream
from .build import vertex as _build_vertex
from .io import ingest as _ingest
from .io import sources as _sources
from .io.prepare import features_from_wkb
from .lod.feature import levels_by_area, levels_by_class

ROAD_ORDER = ("motorway", "trunk", "primary", "secondary", "tertiary", "residential",
              "unclassified", "living_street", "service", "pedestrian", "footway",
              "path", "track", "cycleway", "steps", "unknown")


@dataclass(frozen=True)
class BuildConfig:
    out_parquet: Path
    out_manifest: Path
    row_group_size: int = 10_000
    threads: int = 10
    memory_limit: str = "24GB"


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


class FeaturePipeline:
    """ingest -> build, for data whose features occupy one row each."""

    def __init__(self, config: FeatureConfig):
        self.config = config

    def ingest(self, src, *, types=None, dedup=True):
        """Quantize and Hilbert-index a source into `<out_parquet>.ingested.parquet`.

        `dedup` is exposed uniformly for both source kinds, but CSV sources cannot
        actually turn it off: `cogp.io.ingest.ingest` always applies
        `SELECT DISTINCT *` with no toggle. `dedup=False` on a CSV source is
        rejected with `ValueError` rather than silently deduplicating anyway.
        Pass a Parquet source to control dedup.
        """
        cfg = self.config
        out = Path(str(cfg.out_parquet) + ".ingested.parquet")
        src = str(src)
        common = dict(threads=cfg.threads, memory_limit=cfg.memory_limit)

        if src.endswith(".parquet"):
            stats = _ingest.ingest_parquet(src, str(out), dedup=dedup, **common)
        else:
            if not dedup:
                raise ValueError(
                    "dedup=False is not supported for CSV sources: cogp.io.ingest.ingest "
                    "always applies SELECT DISTINCT *. Pass a Parquet source to control dedup."
                )
            stats = _ingest.ingest(src, str(out), types=types, **common)

        self._ingest_stats = stats
        return out

    def build(self, ingested: Path) -> BuildResult:
        cfg = self.config
        t0 = time.perf_counter()
        common = dict(row_group_size=cfg.row_group_size,
                      targets=cfg.targets and list(cfg.targets), alpha=cfg.alpha)

        if cfg.streaming:
            stats = _build_stream.build_streaming(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest),
                memory_limit=cfg.memory_limit, threads=cfg.threads,
                batch_rows=cfg.batch_rows, spill_dir=cfg.spill_dir, **common)
        else:
            stats = _build_feature.build(
                str(ingested), str(cfg.out_parquet), str(cfg.out_manifest), **common)

        seconds = time.perf_counter() - t0
        stages = dict(getattr(self, "_ingest_stats", {}))
        stages["build"] = seconds

        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=None, levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages=stages)

    def run(self, src) -> BuildResult:
        return self.build(self.ingest(src))


@dataclass(frozen=True)
class VertexConfig(BuildConfig):
    """One row per (feature, part, vertex level). LOD also decimates vertices."""
    tolerances: tuple = (64.0, 16.0, 4.0, 1.0)
    n_feature_levels: int = 4
    target_bytes: int = 262_144
    min_vertices: int = 100
    oversize_span: int = 2**31 // 64
    selector: str = "area"
    class_order: tuple = ROAD_ORDER


class VertexPipeline:
    """WKB -> feature levels -> chunked geometry artifact."""

    def __init__(self, config: VertexConfig):
        self.config = config

    def levels(self, src):
        """One LOD level per feature, in file row order.

        Areas come from DuckDB's ST_Area (C5); the class selector needs no geometry
        at all, only the class column.
        """
        cfg = self.config
        if cfg.selector == "area":
            areas = _sources.areas_from_wkb(
                src, threads=cfg.threads, memory_limit=cfg.memory_limit)
            return levels_by_area(areas, n_levels=cfg.n_feature_levels)
        if cfg.selector == "class":
            classes = pq.read_table(src, columns=["class"]).column("class").to_pylist()
            return levels_by_class(classes, list(cfg.class_order), cfg.n_feature_levels)
        raise ValueError(f"unknown selector {cfg.selector!r}; expected 'area' or 'class'")

    def build(self, src) -> BuildResult:
        cfg = self.config
        t0 = time.perf_counter()
        lv = self.levels(src)
        wkb = pq.read_table(src, columns=["wkb"]).column("wkb").to_pylist()
        feats, _, _ = features_from_wkb(np.asarray(wkb, dtype=object), lv)

        stats = _build_vertex.build_geometry(
            feats, str(cfg.out_parquet), str(cfg.out_manifest),
            tolerances=list(cfg.tolerances), n_feature_levels=cfg.n_feature_levels,
            target_bytes=cfg.target_bytes, min_vertices=cfg.min_vertices,
            oversize_span=cfg.oversize_span)

        seconds = time.perf_counter() - t0
        return BuildResult(
            parquet=Path(cfg.out_parquet), manifest=Path(cfg.out_manifest),
            rows=stats["rows"], features=stats["features"], levels=stats["layers"],
            parquet_bytes=stats["parquet_bytes"],
            manifest_bytes=stats["manifest_bytes"],
            seconds=seconds, stages={"build": seconds})

    def run(self, src) -> BuildResult:
        return self.build(src)
