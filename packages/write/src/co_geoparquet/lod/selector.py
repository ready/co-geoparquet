"""What every LOD selector is, independent of what it measures.

A selector answers one question - which level does each feature belong to - and the
answer always has the same shape: one `uint8` per feature, in the caller's input order,
where 0 is the coarsest level a viewer fetches first and higher numbers are progressively
finer. `NULL_LEVEL` marks a feature no level should ever draw.

What it takes to answer differs by data shape, and deliberately is not unified here.
`DensitySelector` needs the quantized coordinates themselves, because it bins points
spatially and a quota per cell is the whole method. `FeatureSelector` needs per-feature
measurements already taken (`FeatureStats`), because ranking shapes by area or class never
looks at a coordinate. Giving them one signature would mean passing one of them something
it has no use for, so `levels()` is declared here as a contract on the RESULT and left to
subclasses to shape its inputs.

What IS shared is the `Ladder`: the level budgets, and both ways of cutting a ranking into
them. Every selector holds one, and `Ladder()` is the default for all of them.
"""
from .ladder import Ladder


class Selector:
    """Base for every LOD selector: it holds a `Ladder` and promises `levels()`."""

    def __init__(self, ladder=None):
        self.ladder = Ladder() if ladder is None else ladder

    def levels(self, *args, **kwargs):
        """One LOD level per feature, in input order, as `uint8`.

        Subclasses shape the arguments - see the class docstring for why they differ.
        """
        raise NotImplementedError
