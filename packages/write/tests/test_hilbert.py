import numpy as np
import pytest
from co_geoparquet.core.hilbert import ORDER, xy_to_hilbert


@pytest.mark.parametrize("order", [1, 2, 3, 4, 5])
def test_is_a_bijection_onto_the_index_range(order):
    n = 1 << order
    gx, gy = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    d = xy_to_hilbert(gx.ravel().astype(np.int32), gy.ravel().astype(np.int32), order)
    assert np.array_equal(np.sort(d), np.arange(n * n, dtype=np.int64))


@pytest.mark.parametrize("order", [1, 2, 3, 4, 5])
def test_consecutive_indices_are_manhattan_adjacent(order):
    n = 1 << order
    gx, gy = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
    x = gx.ravel().astype(np.int32)
    y = gy.ravel().astype(np.int32)
    d = xy_to_hilbert(x, y, order)
    o = np.argsort(d)
    steps = np.abs(np.diff(x[o].astype(np.int64))) + np.abs(np.diff(y[o].astype(np.int64)))
    assert np.all(steps == 1)


def test_order_31_produces_62_bit_indices_in_int64():
    x = np.array([0, 2**31 - 1], dtype=np.int32)
    y = np.array([0, 2**31 - 1], dtype=np.int32)
    d = xy_to_hilbert(x, y, 31)
    assert d.dtype == np.int64
    assert d.min() >= 0
    assert d.max() < 2**62


def test_order_31_has_no_ties_on_distinct_dense_points():
    # The failure mode that ruled out ST_Hilbert: distinct points colliding.
    rng = np.random.default_rng(1)
    x = rng.integers(10**9, 10**9 + 100_000, 200_000).astype(np.int32)
    y = rng.integers(10**9, 10**9 + 100_000, 200_000).astype(np.int32)
    pts = np.unique(np.stack([x, y], axis=1), axis=0)
    d = xy_to_hilbert(pts[:, 0].copy(), pts[:, 1].copy(), 31)
    assert len(np.unique(d)) == len(pts)


def test_default_order_is_31():
    assert ORDER == 31
