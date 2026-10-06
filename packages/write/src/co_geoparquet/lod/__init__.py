"""Level-of-detail assignment. One ladder, one base, three selectors - one per data shape.

    ladder            Ladder            the level budgets, and both ways of cutting a ranking
    selector          Selector          what every selector is: it holds a Ladder and
                                        answers `levels()` with one uint8 per feature
    density_selector  DensitySelector   points: nested quadtree grids with a sublinear
                                        per-cell quota
    feature_selector  AreaSelector      shapes: rank by area, cut at byte budgets or counts
                      ClassSelector     networks: rank by class then length, or whole classes
                      LengthSelector    lines without a class: rank by length
                      CoverageSelector  even coverage: per-cell quota, longest first per cell
                      StrokeSelector    lines as whole strokes, chained by good continuation

The two branches take different inputs by design - `DensitySelector` bins the quantized
coordinates themselves, `FeatureSelector` ranks per-feature measurements already taken
(`FeatureStats`) - so `Selector` declares the shape of the ANSWER rather than of the
question. See its docstring.

`FeatureSelector.for_name` builds the right shape selector from a config's selector name.

LOD here selects whole FEATURES. Per-vertex decimation is not part of the pipeline: the
opt-in `vertex_err` column records each vertex's Douglas-Peucker importance beside the
geometry (`core/simplify.py`) and leaves the dropping to the reader, so no vertex is ever
removed at write time.
"""
from .density_selector import DensitySelector
from .feature_selector import (AreaSelector, ClassSelector, CoverageSelector, FeatureSelector,
                               FeatureStats, LengthSelector, StrokeSelector)
from .ladder import Ladder
from .selector import Selector

__all__ = ["AreaSelector", "ClassSelector", "CoverageSelector", "DensitySelector",
           "FeatureSelector", "FeatureStats", "Ladder", "LengthSelector", "Selector",
           "StrokeSelector"]
