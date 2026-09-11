"""Byte-bounded row-group planning, shared by `build/vertex.py`'s in-memory
path and `build/vertex_stream.py`'s streaming path: a row group closes when
EITHER `row_group_size` rows or `target_bytes` of accumulated geometry bytes
have been reached, whichever comes first, and never straddles an LOD level.

Both paths must use the SAME closing rule (`find_take`) rather than two
separate implementations, so they agree row-group-for-row-group whenever
`target_bytes` doesn't happen to bind differently for reasons other than the
rule itself (e.g. one path batching rows differently than the other).

`build/feature.py` (the point path) is NOT built on this module. Points are
fixed-width, so a row-count-only plan (`_row_group_plan_a`/`_chunk_bounds`,
defined there) is exactly right, and that path's output has a byte-identity
obligation to `geoparquet-tiling/tests/test_migration_parity.py` - left
untouched.
"""
import numpy as np

#: Same default as `VertexConfig.target_bytes` - the byte budget a row group
#: closes against (in addition to `row_group_size`), so an outsized geometry
#: row group - the atomic fetch unit - never forces a reader to pull far more
#: than a viewport needs.
DEFAULT_TARGET_BYTES = 262_144


def find_take(level, byte_per_row, row_group_size, target_bytes, final):
    """How many of the pending rows (a prefix of `level`/`byte_per_row`) to
    close as the next row group, or `None` if nothing in the buffer yet FORCES
    a close (more data might still extend this group) - unless `final`, where
    whatever is present must be flushed regardless (there is no more data, or
    none is expected, to wait for).

    A close is forced by whichever comes first: an LOD level change (`level`
    differs from `level[0]`), accumulated geometry bytes reaching
    `target_bytes` (`byte_per_row`'s running sum, closing AT the row that
    crosses the line - never later - so a row group is never more than one
    feature's geometry over budget), or the row count reaching
    `row_group_size`.
    """
    n = len(level)
    level_diff = np.flatnonzero(level != level[0])
    cum = np.cumsum(byte_per_row)
    byte_over = np.flatnonzero(cum >= target_bytes)

    genuine = []
    if len(level_diff):
        genuine.append(int(level_diff[0]))
    if len(byte_over):
        genuine.append(int(byte_over[0]) + 1)
    if n >= row_group_size:
        genuine.append(row_group_size)

    if genuine:
        return min(genuine)
    return n if final else None


def plan_byte_bounded_row_groups(level, byte_per_row, row_group_size, target_bytes):
    """Full-array row-group plan over an already `(level, hilbert)`-sorted
    array: apply `find_take` repeatedly until every row is covered.

    Unlike the streaming path - which must wait for more batches when no
    boundary is visible yet in what has arrived so far - the whole array is
    already in memory here, so every call is `final=True`: there is no more
    data to wait for, and each step always makes forward progress.

    Returns `[(level, lo, hi), ...]` row-index bounds covering
    `[0, len(level))`, in order. `level` may include a distinguished "not a
    real LOD level" sentinel (e.g. `NULL_LEVEL`) for a trailing block of
    unrenderable rows - it is planned exactly like any other level value here;
    a caller decides separately which entries feed a manifest layer.
    """
    n = len(level)
    # The same closing rule as `find_take`, evaluated with two precomputed arrays instead of
    # by re-scanning the remaining suffix on every row group.
    #
    # Calling `find_take(level[lo:], byte_per_row[lo:], ...)` in a loop is quadratic: each
    # call runs `flatnonzero` and `cumsum` over everything left, so the total is
    # O(n^2 / row_group_size). Measured on this machine at row_group_size=10,000: 0.026 s at
    # 400k rows, 0.41 s at 1.6M, 6.5 s at 6.4M -- 4x the rows for 16x the time, which puts a
    # 125M-row build into tens of minutes of planning alone. The boundaries this produces are
    # identical; only the work to find them changes.
    cum = np.cumsum(byte_per_row)
    # Row indices where the level changes, so the next change after `lo` is one lookup.
    changes = np.flatnonzero(level[1:] != level[:-1]) + 1

    plan = []
    lo = 0
    while lo < n:
        # First level change strictly after `lo`; `n` when this is the last level.
        ci = int(np.searchsorted(changes, lo, side="right"))
        take = (int(changes[ci]) if ci < len(changes) else n) - lo

        # First row at which the bytes accumulated since `lo` reach the budget, closing AT
        # that row so a row group is never more than one feature's geometry over budget.
        base = int(cum[lo - 1]) if lo > 0 else 0
        over = int(np.searchsorted(cum, base + target_bytes, side="left"))
        if over < n:
            take = min(take, over - lo + 1)

        take = min(take, row_group_size)
        plan.append((int(level[lo]), lo, lo + take))
        lo += take
    return plan
