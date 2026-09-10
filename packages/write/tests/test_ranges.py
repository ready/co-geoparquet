import numpy as np
import pytest
from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.core.ranges import hilbert_ranges


def _covered(d, ranges):
    return np.any([(d >= s) & (d < e) for s, e in ranges], axis=0)


@pytest.mark.parametrize("box", [(0, 0, 3, 3), (2, 1, 5, 6), (7, 7, 7, 7), (0, 0, 7, 7)])
def test_every_point_inside_the_bbox_is_covered(box):
    order = 3
    x0, y0, x1, y1 = box
    n = 1 << order
    gx, gy = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    x, y = gx.ravel().astype(np.int32), gy.ravel().astype(np.int32)
    d = xy_to_hilbert(x, y, order)
    inside = (x >= x0) & (x <= x1) & (y >= y0) & (y <= y1)
    ranges = hilbert_ranges(x0, y0, x1, y1, order=order, max_ranges=64, max_depth=order)
    assert _covered(d[inside], ranges).all(), "range set must be complete"


def test_full_extent_collapses_to_a_single_range():
    order = 5
    ranges = hilbert_ranges(0, 0, (1 << order) - 1, (1 << order) - 1, order=order,
                            max_ranges=32, max_depth=order)
    assert ranges == [(0, 4**order)]


def test_ranges_are_sorted_and_disjoint():
    ranges = hilbert_ranges(3, 4, 90, 70, order=8, max_ranges=64, max_depth=8)
    assert all(s < e for s, e in ranges)
    assert all(ranges[i][1] <= ranges[i + 1][0] for i in range(len(ranges) - 1))


def test_max_ranges_is_respected_and_stays_complete():
    order = 6
    x0, y0, x1, y1 = 5, 9, 40, 33
    n = 1 << order
    gx, gy = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    x, y = gx.ravel().astype(np.int32), gy.ravel().astype(np.int32)
    d = xy_to_hilbert(x, y, order)
    inside = (x >= x0) & (x <= x1) & (y >= y0) & (y <= y1)
    for cap in (1, 2, 4, 8, 64):
        ranges = hilbert_ranges(x0, y0, x1, y1, order=order, max_ranges=cap, max_depth=order)
        assert len(ranges) <= cap
        assert _covered(d[inside], ranges).all(), f"merging to {cap} ranges dropped points"


def test_disjoint_bbox_returns_nothing():
    assert hilbert_ranges(100, 100, 200, 200, order=3, max_ranges=8, max_depth=3) == []
