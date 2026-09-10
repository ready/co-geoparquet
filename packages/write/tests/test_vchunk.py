import numpy as np
import pytest
from co_geoparquet.core.simplify import vertex_errors
from co_geoparquet.lod.vertex import chunk, reconstruct, vertex_levels

TOLS = [64.0, 16.0, 4.0, 1.0]


def _ring(n=400, seed=0):
    rng = np.random.default_rng(seed)
    t = np.linspace(0, 2 * np.pi, n)
    r = 1000 + rng.uniform(-120, 120, n)
    return (r * np.cos(t)), (r * np.sin(t))


def test_endpoints_land_in_level_zero():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    assert lv[0] == 0 and lv[-1] == 0
    assert lv.dtype == np.uint8


def test_levels_are_nested_by_construction():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    for L in range(len(TOLS)):
        assert set(np.flatnonzero(lv <= L).tolist()) <= set(np.flatnonzero(lv <= L + 1).tolist())


def test_every_vertex_gets_exactly_one_chunk():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    seqs = np.concatenate([c[1] for c in chunk(xs, ys, lv)])
    assert sorted(seqs.tolist()) == list(range(len(xs))), "vertices must not duplicate or vanish"


def test_seq_is_ascending_within_each_chunk():
    """Ring order inside a chunk is what preserves delta compression."""
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    for level, seq, _, _ in chunk(xs, ys, lv):
        assert np.all(np.diff(seq) > 0), f"level {level} chunk is not in ring order"


def test_full_reconstruction_is_exact():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    gx, gy = reconstruct(chunk(xs, ys, lv), max_level=255)
    assert np.allclose(gx, xs) and np.allclose(gy, ys)


@pytest.mark.parametrize("L", [0, 1, 2, 3])
def test_partial_reconstruction_is_a_subsequence_of_the_original(L):
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    gx, gy = reconstruct(chunk(xs, ys, lv), max_level=L)
    keep = np.flatnonzero(lv <= L)
    assert np.allclose(gx, xs[keep]) and np.allclose(gy, ys[keep])
    assert len(gx) >= 2


def test_coarser_levels_hold_fewer_vertices():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    counts = [len(reconstruct(chunk(xs, ys, lv), max_level=L)[0]) for L in range(4)]
    assert counts == sorted(counts)
    assert counts[0] < counts[-1], "the ladder must actually thin the geometry"


def test_tiny_geometry_is_emitted_whole_at_level_zero():
    """Splitting a 3-vertex geometry into chunks costs more in row overhead than the
    vertices it defers, so anything at or below MIN_CHUNK_VERTICES is sent whole."""
    xs = np.array([0.0, 10.0, 20.0])
    ys = np.array([0.0, 1.0, 0.0])
    chunks = chunk(xs, ys, vertex_levels(vertex_errors(xs, ys), TOLS))
    assert len(chunks) == 1 and chunks[0][0] == 0
    assert np.array_equal(chunks[0][1], [0, 1, 2]), "all vertices must be present"


def test_the_chunking_threshold_is_configurable():
    xs, ys = _ring(n=120, seed=2)
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    assert len(chunk(xs, ys, lv, min_vertices=0)) > 1
    assert len(chunk(xs, ys, lv, min_vertices=500)) == 1


def test_whole_emission_still_reconstructs_exactly():
    xs = np.array([0.0, 10.0, 20.0, 30.0])
    ys = np.array([0.0, 1.0, -1.0, 0.0])
    gx, gy = reconstruct(chunk(xs, ys, vertex_levels(vertex_errors(xs, ys), TOLS)), 255)
    assert np.array_equal(gx, xs) and np.array_equal(gy, ys)


def test_reconstruct_below_the_lowest_level_returns_empty():
    xs, ys = _ring()
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    gx, gy = reconstruct([c for c in chunk(xs, ys, lv) if c[0] > 0], max_level=-1)
    assert len(gx) == 0 and len(gy) == 0


def test_a_median_sized_building_is_never_chunked():
    """Real footprints have a median of 10 vertices; chunking them costs rows and a seq
    index for no compression gain (RESULTS §20). The default threshold must skip them."""
    xs, ys = _ring(n=10, seed=9)
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    assert len(chunk(xs, ys, lv)) == 1


def test_a_long_boundary_is_still_chunked():
    """The tail - coastlines, admin boundaries - is where chunking earns its keep."""
    xs, ys = _ring(n=800, seed=10)
    lv = vertex_levels(vertex_errors(xs, ys), TOLS)
    assert len(chunk(xs, ys, lv)) > 1
