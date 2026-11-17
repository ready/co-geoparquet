"""The algorithms that write an artifact: one write, one builder per data shape.

    builder            ArtifactBuilder   the write every artifact shares - row groups,
                                         Parquet, manifest - and the hooks a shape fills in
    point_builder      PointBuilder      points: a spatial quota per cell
                                         (`lod.density_levels`), read through `PointSource`
    geometry_builder   GeometryBuilder   lines and polygons, decoded per sorted batch
    stages                               lines and polygons, Stages 1-3: the per-feature
                                         table, its levels (`lod.assign`), the sort
    rowgroup           RowGroupCutter    where a row group closes, and the `RowGroup` record

A builder is made from its build's config (`pipeline.PointConfig` for points,
`pipeline.GeometryConfig` for lines and polygons). Both stream - neither materialises the
sorted table.
"""
from .builder import ArtifactBuilder, SortedInput
from .geometry_builder import GeometryBuilder
from .point_builder import PointBuilder, PointSource
from .rowgroup import RowGroup, RowGroupCutter
from .stages import assign_levels, spilling_sort, stream_sorted

__all__ = ["ArtifactBuilder", "GeometryBuilder", "PointBuilder", "PointSource",
           "RowGroup", "RowGroupCutter", "SortedInput",
           "assign_levels", "spilling_sort", "stream_sorted"]
