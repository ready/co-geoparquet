"""Level-of-detail assignment. One ladder, three selectors, one per data shape.

    ladder   Ladder           the level budgets, and both ways of cutting a ranking
    density  DensitySelector  points: nested quadtree grids with a sublinear per-cell quota
    feature  AreaSelector     shapes: rank by area, cut at byte budgets or counts
             ClassSelector    networks: rank by class then length, or whole classes
    vertex                    split one feature's vertices into additive level-chunks

`FeatureSelector.for_name` builds the right shape selector from a config's selector name.
`lod.vertex` is not wired into any pipeline; it remains a tested, documented module for
possible future per-level simplification.
"""
from .density import DensitySelector
from .feature import AreaSelector, ClassSelector, FeatureSelector, FeatureStats
from .ladder import Ladder

__all__ = ["AreaSelector", "ClassSelector", "DensitySelector", "FeatureSelector",
           "FeatureStats", "Ladder"]
