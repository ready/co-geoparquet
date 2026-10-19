"""Cloud-optimized GeoParquet — the write side.

Builds a Hilbert-sorted, LOD-levelled Parquet artifact plus a GPQM3 manifest that
lets a reader fetch only the byte ranges a viewport needs. Reading and rendering
live in the sibling `@ready.net/co-geoparquet-layers` package (`packages/layers`).
"""
__version__ = "0.1.5"  # x-release-please-version

from .pipeline import (BuildConfig, BuildResult, FeatureConfig,  # noqa: E402
                       FeaturePipeline, VertexConfig, VertexPipeline, build)

__all__ = ["BuildConfig", "BuildResult", "FeatureConfig", "FeaturePipeline",
           "VertexConfig", "VertexPipeline", "build", "__version__"]
