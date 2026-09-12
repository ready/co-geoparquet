"""The algorithms that write an artifact. One builder per LOD strategy.

    builder           ArtifactBuilder   the output contract every build shares
    density_builder   DensityBuilder    points: a spatial quota per cell
                                        (`lod.DensitySelector`), one row per feature
    feature_builder   FeatureBuilder    shapes: rank by area or class and cut at byte
                                        or count budgets (`lod.FeatureSelector`),
                                        geometry chunked by vertex level
    rowgroup                            byte-bounded row-group planning, shared

Both stream - neither materialises the sorted table - so streaming does not distinguish
them; see `builder.py` for what does. `feature_builder` also exposes its pipeline stages
(`assign_levels`, `stream_sorted`, `spilling_sort`) as functions, because each has its own
contract and is exercised on its own.
"""
from .builder import ArtifactBuilder
from .density_builder import DensityBuilder
from .feature_builder import (FeatureBuilder, assign_levels, spilling_sort,
                              stream_sorted)

__all__ = ["ArtifactBuilder", "DensityBuilder", "FeatureBuilder",
           "assign_levels", "spilling_sort", "stream_sorted"]
