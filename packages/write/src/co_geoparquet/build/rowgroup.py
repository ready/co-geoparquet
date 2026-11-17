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

import numpy as np
import pyarrow as pa

from ..io.writer import LEVEL_COLUMN

#: Same default as `GeometryConfig.target_bytes`.
DEFAULT_TARGET_BYTES = 262_144

#: The hidden per-row column the cut reads beside the sort's level (`LEVEL_COLUMN`) when
#: the build budgets bytes: each row's raw geometry bytes.
BYTES_COLUMN = "_bytes"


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


def find_take(level, byte_per_row, row_group_size, target_bytes, final):
    """How many of the pending rows to close as the next row group, or `None` when
    nothing yet forces a close and more rows may still extend it - unless `final`, when
    whatever is pending is flushed.

    Bytes close AT the row that crosses `target_bytes`, never later, so a row group is
    never more than one feature's geometry over budget.
    """
    n = len(level)
    forced = []
    level_diff = np.flatnonzero(level != level[0])
    if len(level_diff):
        forced.append(int(level_diff[0]))
    if target_bytes is not None:
        over = np.flatnonzero(np.cumsum(byte_per_row) >= target_bytes)
        if len(over):
            forced.append(int(over[0]) + 1)
    if n >= row_group_size:
        forced.append(row_group_size)
    if forced:
        return min(forced)
    return n if final else None


class RowGroupCutter:
    """Cuts a stream of `(level, hilbert)`-sorted tables into row groups.

    `push` takes the next table and yields every row group it completes; `finish` yields
    the rest. Rows are carried across pushes until a boundary is certain, so where a
    group closes never depends on how the input happened to be batched.
    """

    def __init__(self, row_group_size, target_bytes=None):
        self.row_group_size = row_group_size
        self.target_bytes = target_bytes
        self._pending = None

    def push(self, table):
        if table.num_rows:
            self._pending = (table if self._pending is None
                             else pa.concat_tables([self._pending, table]))
            yield from self._cut(final=False)

    def finish(self):
        yield from self._cut(final=True)

    def _cut(self, final):
        while self._pending is not None and self._pending.num_rows:
            t = self._pending
            level = t.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
            size = (t.column(BYTES_COLUMN).to_numpy(zero_copy_only=False)
                    if self.target_bytes is not None else None)
            take = find_take(level, size, self.row_group_size, self.target_bytes, final)
            if take is None:
                return
            yield t.slice(0, take)
            self._pending = t.slice(take)
        self._pending = None
