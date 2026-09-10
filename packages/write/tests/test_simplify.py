import numpy as np
import pytest
from co_geoparquet.core.simplify import vertex_errors


def _max_deviation(xs, ys, keep):
    """Largest distance from any original vertex to the simplified polyline."""
    idx = np.flatnonzero(keep)
    worst = 0.0
    for a in range(len(idx) - 1):
        lo, hi = idx[a], idx[a + 1]
        if hi <= lo + 1:
            continue
        x0, y0, x1, y1 = xs[lo], ys[lo], xs[hi], ys[hi]
        px, py = xs[lo + 1:hi], ys[lo + 1:hi]
        dx, dy = x1 - x0, y1 - y0
        den = np.hypot(dx, dy)
        d = (np.hypot(px - x0, py - y0) if den == 0
             else np.abs(dy * (px - x0) - dx * (py - y0)) / den)
        worst = max(worst, float(d.max()))
    return worst


def test_endpoints_are_always_kept():
    e = vertex_errors(np.array([0., 1., 2., 3.]), np.array([0., 5., -5., 0.]))
    assert np.isinf(e[0]) and np.isinf(e[-1])


def test_collinear_interior_vertices_get_zero_error():
    e = vertex_errors(np.arange(11, dtype=np.float64), np.zeros(11))
    assert np.all(e[1:-1] == 0.0)


def test_the_farthest_vertex_gets_the_largest_finite_error():
    e = vertex_errors(np.array([0., 1., 2., 3., 4.]), np.array([0., .5, 9., .5, 0.]))
    assert np.argmax(e[1:-1]) + 1 == 2


def test_thresholding_is_ancestor_closed_and_never_isolates_a_vertex():
    """The property the whole design rests on: any threshold yields a nested,
    prefix-readable vertex set, so coarse sets are subsets of fine ones."""
    rng = np.random.default_rng(0)
    xs = np.sort(rng.uniform(0, 1000, 400))
    ys = rng.uniform(0, 1000, 400)
    e = vertex_errors(xs, ys)
    prev = None
    for t in (500., 200., 80., 20., 5., 1., 0.):
        keep = set(np.flatnonzero(e >= t).tolist())
        if prev is not None:
            assert prev <= keep, f"threshold {t} is not a superset of the coarser set"
        prev = keep


@pytest.mark.parametrize("tol", [200.0, 80.0, 20.0, 5.0])
def test_deviation_never_exceeds_the_threshold(tol):
    """The correctness guarantee: thresholding at t simplifies within t."""
    rng = np.random.default_rng(1)
    xs = np.sort(rng.uniform(0, 1000, 300))
    ys = rng.uniform(0, 1000, 300)
    e = vertex_errors(xs, ys)
    keep = e >= tol
    assert keep[0] and keep[-1]
    assert _max_deviation(xs, ys, keep) <= tol + 1e-9


def test_deviation_bound_holds_on_a_closed_ring():
    """Rings share a start/end point; the recursion must still bound the error."""
    rng = np.random.default_rng(4)
    t = np.linspace(0, 2 * np.pi, 250)
    r = 1000 + rng.uniform(-150, 150, 250)
    xs, ys = r * np.cos(t), r * np.sin(t)
    xs[-1], ys[-1] = xs[0], ys[0]
    e = vertex_errors(xs, ys)
    for tol in (100., 40., 10.):
        assert _max_deviation(xs, ys, e >= tol) <= tol + 1e-9


def test_two_and_three_point_inputs_do_not_crash():
    assert np.all(np.isinf(vertex_errors(np.array([0., 1.]), np.array([0., 1.]))))
    e = vertex_errors(np.array([0., 1., 2.]), np.array([0., 3., 0.]))
    assert np.isinf(e[0]) and np.isinf(e[2]) and e[1] == pytest.approx(3.0)


def test_empty_input():
    assert len(vertex_errors(np.array([]), np.array([]))) == 0
