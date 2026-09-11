"""Level-of-detail assignment. One ladder, three selectors, one per data shape.

    ladder   Ladder           the level budgets, and both ways of cutting a ranking
    density  DensitySelector  points: nested quadtree grids with a sublinear per-cell quota
    feature  AreaSelector     shapes: rank by area, cut at byte budgets or counts
             ClassSelector    networks: rank by class then length, or whole classes

`FeatureSelector.for_name` builds the right shape selector from a config's selector name.

LOD here selects whole FEATURES. Per-vertex decimation is not part of the pipeline: the
opt-in `vertex_err` column records each vertex's Douglas-Peucker importance beside the
geometry (`core/simplify.py`) and leaves the dropping to the reader, so no vertex is ever
removed at write time.
"""
from .density import DensitySelector
from .feature import AreaSelector, ClassSelector, FeatureSelector, FeatureStats
from .ladder import Ladder

__all__ = ["AreaSelector", "ClassSelector", "DensitySelector", "FeatureSelector",
           "FeatureStats", "Ladder"]
