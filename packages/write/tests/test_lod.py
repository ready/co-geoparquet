import numpy as np
import pytest
from co_geoparquet.lod import DensitySelector, Ladder


@pytest.fixture
def clustered():
    """Half the points in a tight cluster, half spread out - like a city plus countryside."""
    rng = np.random.default_rng(7)
    city_x = rng.normal(1.2e9, 2e6, 50_000)
    city_y = rng.normal(1.0e9, 2e6, 50_000)
    rural_x = rng.uniform(1.0e9, 1.4e9, 50_000)
    rural_y = rng.uniform(0.9e9, 1.2e9, 50_000)
    x = np.concatenate([city_x, rural_x]).astype(np.int32)
    y = np.concatenate([city_y, rural_y]).astype(np.int32)
    return x, y


def test_every_point_gets_exactly_one_level(clustered):
    x, y = clustered
    lv = DensitySelector().levels(x, y, [1_000, 5_000, 20_000])
    assert lv.dtype == np.uint8
    assert len(lv) == len(x)
    assert lv.max() <= 3


def test_cumulative_counts_hit_the_targets_exactly(clustered):
    x, y = clustered
    targets = [1_000, 5_000, 20_000]
    lv = DensitySelector().levels(x, y, targets)
    for i, t in enumerate(targets):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_grid_adapts_when_the_target_is_smaller_than_the_cell_count(clustered):
    """A tiny L0 target cannot be met on a fine grid, because ceil() gives every
    non-empty cell at least one point. The grid must coarsen instead of overshooting."""
    x, y = clustered
    lv = DensitySelector(base_exp=7).levels(x, y, [200, 5_000])
    assert int((lv == 0).sum()) == 200


def test_final_level_absorbs_the_remainder(clustered):
    x, y = clustered
    lv = DensitySelector().levels(x, y, [1_000, 5_000, 20_000])
    assert int((lv <= 3).sum()) == len(x)


def test_assignment_is_deterministic(clustered):
    x, y = clustered
    a = DensitySelector().levels(x, y, [1_000, 5_000])
    b = DensitySelector().levels(x, y, [1_000, 5_000])
    assert np.array_equal(a, b)


def test_alpha_sits_between_a_flat_lattice_and_proportional_sampling(clustered):
    """The city is 50% of the points but a tiny fraction of the occupied cells.
    A flat lattice would give it ~cell share; proportional sampling gives it ~point share.
    alpha=0.6 must land strictly between - that is the entire purpose of alpha."""
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    lv = DensitySelector(alpha=0.6).levels(x, y, [2_000, 10_000])
    share = is_city[lv == 0].mean()
    assert share > 0.02, "city flattened to a lattice"
    assert share < 0.40, "city as dominant as proportional sampling"


def test_higher_alpha_gives_the_dense_region_a_bigger_share(clustered):
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    share = {}
    for a in (0.4, 0.6, 1.0):
        lv = DensitySelector(alpha=a).levels(x, y, [2_000, 10_000])
        share[a] = is_city[lv == 0].mean()
    assert share[0.4] < share[0.6] < share[1.0], share


def test_point_targets_grow_by_the_ratio():
    t = Ladder(level_bytes=2 * 2**20, ratio=4).point_targets(20_000_000)
    assert t == [131_072, 524_288, 2_097_152, 8_388_608]
    assert all(t[i + 1] == t[i] * 4 for i in range(len(t) - 1))


def test_level_zero_is_the_byte_budget_divided_by_the_size_of_a_point():
    """The ladder's one input is a BYTE budget -- what the reader fetches before it can draw
    -- not a guess at how many features a GPU will hold. A point is two float64, so the
    conversion is exact and no measurement is involved."""
    for level_bytes in (256 * 1024, 2 * 2**20, 8 * 2**20):
        assert Ladder(level_bytes=level_bytes).point_targets(50_000_000)[0] == (
            level_bytes // Ladder.BYTES_PER_VERTEX)


def test_points_and_geometry_share_one_budget():
    """The point ladder and the geometry ladder start from the same number, which is the
    whole point of deriving it: one rule, not two."""
    t = Ladder().point_targets(50_000_000)
    assert t[0] == Ladder.DEFAULT_LEVEL_BYTES // Ladder.BYTES_PER_VERTEX
    assert t[1] == t[0] * Ladder.DEFAULT_LEVEL_RATIO


def test_the_top_level_always_reaches_the_dataset():
    """Every feature must appear by the final level, whatever the size."""
    for n in (200_000, 1_000_000, 19_677_188, 125_449_230, 2_545_162_734):
        t = Ladder().point_targets(n)
        assert t[-1] < n, "last target must leave a remainder for the final level"
        assert t[-1] * 4 >= n, "ladder should not be longer than needed"


def test_a_small_dataset_needs_no_ladder():
    assert Ladder().point_targets(50_000) == []


def test_a_bigger_budget_means_fewer_levels():
    small = Ladder(level_bytes=256 * 1024).point_targets(20_000_000)
    big = Ladder(level_bytes=8 * 2**20).point_targets(20_000_000)
    assert len(small) > len(big)


def test_level_assignment_is_order_invariant():
    """Same points in a different row order must get the same levels.

    Ingest runs DuckDB with preserve_insertion_order=false, so row order genuinely varies
    between runs of the same input. When the LOD tiebreaker was keyed on row position that
    made the whole artifact irreproducible - three builds of one CSV gave three different
    bytes-per-point figures.
    """
    rng = np.random.default_rng(7)
    n = 50_000
    x = rng.integers(0, 1 << 31, n, dtype=np.int64)
    y = rng.integers(0, 1 << 31, n, dtype=np.int64)
    targets = [1_000, 5_000, 20_000]

    base = DensitySelector().levels(x, y, targets)
    perm = rng.permutation(n)
    shuffled = DensitySelector().levels(x[perm], y[perm], targets)

    assert (shuffled == base[perm]).all()


def test_uniform_is_uniform_and_content_keyed():
    import numpy as np

    rng = np.random.default_rng(3)
    x = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    y = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    u = DensitySelector.uniform(x, y)

    assert u.min() >= 0.0 and u.max() < 1.0
    assert abs(u.mean() - 0.5) < 0.01
    # identical coordinates give identical draws, wherever they sit in the array
    assert DensitySelector.uniform(x[:10], y[:10])[3] == u[3]
