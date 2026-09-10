import numpy as np
import pytest
from co_geoparquet.lod.density import assign_lod_levels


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
    lv = assign_lod_levels(x, y, targets=[1_000, 5_000, 20_000])
    assert lv.dtype == np.uint8
    assert len(lv) == len(x)
    assert lv.max() <= 3


def test_cumulative_counts_hit_the_targets_exactly(clustered):
    x, y = clustered
    targets = [1_000, 5_000, 20_000]
    lv = assign_lod_levels(x, y, targets=targets)
    for i, t in enumerate(targets):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_grid_adapts_when_the_target_is_smaller_than_the_cell_count(clustered):
    """A tiny L0 target cannot be met on a fine grid, because ceil() gives every
    non-empty cell at least one point. The grid must coarsen instead of overshooting."""
    x, y = clustered
    lv = assign_lod_levels(x, y, targets=[200, 5_000], base_exp=7)
    assert int((lv == 0).sum()) == 200


def test_final_level_absorbs_the_remainder(clustered):
    x, y = clustered
    lv = assign_lod_levels(x, y, targets=[1_000, 5_000, 20_000])
    assert int((lv <= 3).sum()) == len(x)


def test_assignment_is_deterministic(clustered):
    x, y = clustered
    a = assign_lod_levels(x, y, targets=[1_000, 5_000])
    b = assign_lod_levels(x, y, targets=[1_000, 5_000])
    assert np.array_equal(a, b)


def test_alpha_sits_between_a_flat_lattice_and_proportional_sampling(clustered):
    """The city is 50% of the points but a tiny fraction of the occupied cells.
    A flat lattice would give it ~cell share; proportional sampling gives it ~point share.
    alpha=0.6 must land strictly between - that is the entire purpose of alpha."""
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    lv = assign_lod_levels(x, y, targets=[2_000, 10_000], alpha=0.6)
    share = is_city[lv == 0].mean()
    assert share > 0.02, "city flattened to a lattice"
    assert share < 0.40, "city as dominant as proportional sampling"


def test_higher_alpha_gives_the_dense_region_a_bigger_share(clustered):
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    share = {}
    for a in (0.4, 0.6, 1.0):
        lv = assign_lod_levels(x, y, targets=[2_000, 10_000], alpha=a)
        share[a] = is_city[lv == 0].mean()
    assert share[0.4] < share[0.6] < share[1.0], share


def test_derive_targets_grows_by_the_ratio():
    from co_geoparquet.lod.density import derive_targets
    t = derive_targets(20_000_000, screen_budget=125_000, ratio=4)
    assert t == [125_000, 500_000, 2_000_000, 8_000_000]
    assert all(t[i + 1] == t[i] * 4 for i in range(len(t) - 1))


def test_the_top_level_always_reaches_the_dataset():
    """Every feature must appear by the final level, whatever the size."""
    from co_geoparquet.lod.density import derive_targets
    for n in (200_000, 1_000_000, 19_677_188, 125_449_230, 2_545_162_734):
        t = derive_targets(n, screen_budget=125_000)
        assert t[-1] < n, "last target must leave a remainder for the final level"
        assert t[-1] * 4 >= n, "ladder should not be longer than needed"


def test_a_small_dataset_needs_no_ladder():
    from co_geoparquet.lod.density import derive_targets
    assert derive_targets(50_000, screen_budget=125_000) == []


def test_screen_budget_sets_level_zero():
    """Level 0 is sized by what you can draw, not by the data."""
    from co_geoparquet.lod.density import derive_targets
    for budget in (20_000, 125_000, 500_000):
        assert derive_targets(20_000_000, screen_budget=budget)[0] == budget


def test_a_bigger_budget_means_fewer_levels():
    from co_geoparquet.lod.density import derive_targets
    small = derive_targets(20_000_000, screen_budget=20_000)
    big = derive_targets(20_000_000, screen_budget=500_000)
    assert len(small) > len(big)


def test_derive_targets_matches_the_hand_picked_point_ladder():
    """The shipped points artifact was built with hand-chosen targets; the derivation
    must reproduce them, or one of the two is wrong."""
    from co_geoparquet.lod.density import LAYER_TARGETS, derive_targets
    assert derive_targets(10_065_186, screen_budget=125_000) == LAYER_TARGETS


def test_level_assignment_is_order_invariant():
    """Same points in a different row order must get the same levels.

    Ingest runs DuckDB with preserve_insertion_order=false, so row order genuinely varies
    between runs of the same input. When the LOD tiebreaker was keyed on row position that
    made the whole artifact irreproducible - three builds of one CSV gave three different
    bytes-per-point figures.
    """
    import numpy as np
    from co_geoparquet.lod.density import assign_lod_levels

    rng = np.random.default_rng(7)
    n = 50_000
    x = rng.integers(0, 1 << 31, n, dtype=np.int64)
    y = rng.integers(0, 1 << 31, n, dtype=np.int64)
    targets = [1_000, 5_000, 20_000]

    base = assign_lod_levels(x, y, targets=targets)
    perm = rng.permutation(n)
    shuffled = assign_lod_levels(x[perm], y[perm], targets=targets)

    assert (shuffled == base[perm]).all()


def test_stable_uniform_is_uniform_and_content_keyed():
    import numpy as np
    from co_geoparquet.lod.density import _stable_uniform

    rng = np.random.default_rng(3)
    x = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    y = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    u = _stable_uniform(x, y)

    assert u.min() >= 0.0 and u.max() < 1.0
    assert abs(u.mean() - 0.5) < 0.01
    # identical coordinates give identical draws, wherever they sit in the array
    assert _stable_uniform(x[:10], y[:10])[3] == u[3]
