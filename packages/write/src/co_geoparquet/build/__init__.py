"""The algorithms that write an artifact: one write, one builder per data shape.

    builder           ArtifactBuilder   the write every artifact shares - row groups,
                                        Parquet, manifest - and the hooks a shape fills in
    density_builder   DensityBuilder    points: a spatial quota per cell
                                        (`lod.density_levels`), read through `PointSource`
    feature_builder   FeatureBuilder    lines and polygons: ranked by area, class or stroke
                                        and cut at byte or count budgets (`lod.assign`)
    rowgroup          RowGroupCutter    where a row group closes, and the `RowGroup` record

Both stream - neither materialises the sorted table. `feature_builder` also exposes its
stages (`assign_levels`, `stream_sorted`, `spilling_sort`) as functions, because each has
its own contract and is exercised on its own.
"""
from .builder import ArtifactBuilder, SortedInput
from .density_builder import DensityBuilder, PointSource
from .feature_builder import (FeatureBuilder, assign_levels, spilling_sort,
                              stream_sorted)
from .rowgroup import RowGroup, RowGroupCutter

__all__ = ["ArtifactBuilder", "DensityBuilder", "FeatureBuilder", "PointSource",
           "RowGroup", "RowGroupCutter", "SortedInput",
           "assign_levels", "spilling_sort", "stream_sorted"]
