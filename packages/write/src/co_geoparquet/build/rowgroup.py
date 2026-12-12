"""Row groups: where one closes, and what is recorded about each.

A row group is the atomic fetch unit, so its size is a reader's cost. One closes at
whichever comes first: an LOD level change (a row group never straddles one - the
manifest's layer index IS the level), `row_group_size` rows, or - for geometry, whose
rows are not fixed width (an LA building averages 11.6 vertices, a road segment reaches
4,057) - `target_bytes` of raw geometry. Points are fixed width, so they cut on the
first two alone.

Raw geometry means coordinate volume, 16 B per vertex (two float64), not compressed page
size: that is not known until after a row group is written, too late to decide where it
closes. 16 B per vertex is `target_bytes`' own unit (262,144 B = 16,384 vertices).
"""
from dataclasses import dataclass

import pyarrow as pa

from .._writer import RowGroupBoundaries
from ..columns import BYTES_COLUMN, LEVEL_COLUMN

#: Same default as `GeometryConfig.target_bytes`.
DEFAULT_TARGET_BYTES = 262_144


@dataclass(frozen=True)
class RowGroup:
    """One written row group, as the manifest records it."""
    level: int
    hilbert_first: int
    hilbert_last: int
    row_start: int
    row_count: int
    #: The largest quantized feature extent in the group (geometry only).
    max_extent: int | None = None


class RowGroupCutter:
    """Cuts a stream of `(level, hilbert)`-sorted tables into row groups.

    `push` takes the next table and yields every row group it completes; `finish` yields
    the rest. Rows are carried across pushes until a boundary is certain, so where a
    group closes never depends on how the input happened to be batched.
    """

    def __init__(self, row_group_size, target_bytes=None):
        self.target_bytes = target_bytes
        self._boundaries = RowGroupBoundaries(row_group_size, target_bytes)
        self._pending = []

    def push(self, table):
        if not table.num_rows:
            return
        levels = _column_array(table, LEVEL_COLUMN)
        sizes = _column_array(table, BYTES_COLUMN) if self.target_bytes is not None else None
        start = 0
        for end in self._boundaries.push(levels, sizes):
            if end > start:
                self._pending.append(table.slice(start, end - start))
            yield self._take_pending()
            start = end
        if start < table.num_rows:
            self._pending.append(table.slice(start))

    def finish(self):
        self._boundaries.reset()
        if self._pending:
            yield self._take_pending()

    def _take_pending(self):
        tables, self._pending = self._pending, []
        return tables[0] if len(tables) == 1 else pa.concat_tables(tables)


def _column_array(table, name):
    column = table.column(name)
    return column.chunk(0) if column.num_chunks == 1 else column.combine_chunks()
