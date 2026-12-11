"""Which points appear at which level: `lod.density_levels`' quadtree quota, and the
point ladder (`lod.point_targets`)."""
import numpy as np
import pytest
from co_geoparquet import lod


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


def test_every_point_gets_exactly_one_level(clustered, point_levels):
    x, y = clustered
    lv = point_levels(x, y, [1_000, 5_000, 20_000])
    assert lv.dtype == np.uint8
    assert len(lv) == len(x)
    assert lv.max() <= 3


def test_cumulative_counts_hit_the_targets_exactly(clustered, point_levels):
    x, y = clustered
    targets = [1_000, 5_000, 20_000]
    lv = point_levels(x, y, targets)
    for i, t in enumerate(targets):
        assert int((lv <= i).sum()) == t, f"level {i}"


def test_grid_adapts_when_the_target_is_smaller_than_the_cell_count(clustered, point_levels):
    """A tiny L0 target cannot be met on a fine grid, because ceil() gives every
    non-empty cell at least one point. The grid must coarsen instead of overshooting."""
    x, y = clustered
    lv = point_levels(x, y, [200, 5_000])
    assert int((lv == 0).sum()) == 200


def test_final_level_absorbs_the_remainder(clustered, point_levels):
    x, y = clustered
    lv = point_levels(x, y, [1_000, 5_000, 20_000])
    assert int((lv <= 3).sum()) == len(x)


def test_assignment_is_deterministic(clustered, point_levels):
    x, y = clustered
    a = point_levels(x, y, [1_000, 5_000])
    b = point_levels(x, y, [1_000, 5_000])
    assert np.array_equal(a, b)


def test_alpha_sits_between_a_flat_lattice_and_proportional_sampling(clustered, point_levels):
    """The city is 50% of the points but a tiny fraction of the occupied cells.
    A flat lattice would give it ~cell share; proportional sampling gives it ~point share.
    alpha=0.6 must land strictly between - that is the entire purpose of alpha."""
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    lv = point_levels(x, y, [2_000, 10_000], alpha=0.6)
    share = is_city[lv == 0].mean()
    assert share > 0.02, "city flattened to a lattice"
    assert share < 0.40, "city as dominant as proportional sampling"


def test_higher_alpha_gives_the_dense_region_a_bigger_share(clustered, point_levels):
    x, y = clustered
    is_city = np.zeros(len(x), bool)
    is_city[:50_000] = True
    share = {}
    for a in (0.4, 0.6, 1.0):
        lv = point_levels(x, y, [2_000, 10_000], alpha=a)
        share[a] = is_city[lv == 0].mean()
    assert share[0.4] < share[0.6] < share[1.0], share


@pytest.mark.parametrize("cap, expected", [(131072, 90), (60, 60)])
def test_automatic_overview_uses_one_point_per_cell_up_to_coverage_or_cap(
        point_levels, monkeypatch, cap, expected):
    monkeypatch.setattr(lod, "LEVEL_BYTES", cap * lod.BYTES_PER_VERTEX)
    # The dense end of this line has 100 times as many rows per visible cell.
    x = np.repeat(np.arange(100) * 10_000, [100] * 10 + [1] * 90)
    levels = point_levels(x, np.zeros_like(x), None)
    assert np.count_nonzero(levels == 0) == len(np.unique(x[levels == 0])) == expected
    assert np.count_nonzero(levels <= 1) == expected * 4


def test_colocated_points_need_only_one_overview_marker(point_levels):
    coords = np.full(500, 12345)
    levels = point_levels(coords, coords, None)
    assert (levels == 0).sum() == 1
    assert np.bincount(levels).cumsum().tolist() == [1, 4, 16, 64, 256, 500]


def test_point_targets_grow_by_the_ratio():
    t = lod.point_targets(20_000_000, level_bytes=2 * 2**20, ratio=4)
    assert t == [131_072, 524_288, 2_097_152, 8_388_608]
    assert all(t[i + 1] == t[i] * 4 for i in range(len(t) - 1))


def test_level_zero_is_the_byte_budget_divided_by_the_size_of_a_point():
    """The ladder's one input is a BYTE budget -- what the reader fetches before it can draw
    -- not a guess at how many features a GPU will hold. A point is two float64, so the
    conversion is exact and no measurement is involved."""
    for level_bytes in (256 * 1024, 2 * 2**20, 8 * 2**20):
        assert lod.point_targets(50_000_000, level_bytes=level_bytes)[0] == (
            level_bytes // lod.BYTES_PER_VERTEX)


def test_points_and_geometry_share_one_budget():
    """The point ladder and the geometry ladder start from the same number, which is the
    whole point of deriving it: one rule, not two."""
    t = lod.point_targets(50_000_000)
    assert t[0] == lod.LEVEL_BYTES // lod.BYTES_PER_VERTEX
    assert t[1] == t[0] * lod.LEVEL_RATIO


def test_the_top_level_always_reaches_the_dataset():
    """Every feature must appear by the final level, whatever the size."""
    for n in (200_000, 1_000_000, 19_677_188, 125_449_230, 2_545_162_734):
        t = lod.point_targets(n)
        assert t[-1] < n, "last target must leave a remainder for the final level"
        assert t[-1] * 4 >= n, "ladder should not be longer than needed"


def test_a_small_dataset_needs_no_ladder():
    assert lod.point_targets(50_000) == []


def test_a_bigger_budget_means_fewer_levels():
    small = lod.point_targets(20_000_000, level_bytes=256 * 1024)
    big = lod.point_targets(20_000_000, level_bytes=8 * 2**20)
    assert len(small) > len(big)


def test_level_assignment_is_order_invariant(point_levels):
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

    base = point_levels(x, y, targets)
    perm = rng.permutation(n)
    shuffled = point_levels(x[perm], y[perm], targets)

    assert (shuffled == base[perm]).all()


def _uniform(x, y):
    """The quota's tie-break hash, `cogp_unit(cogp_z3(cogp_z1(x, y)))`, per point."""
    import pyarrow as pa
    from co_geoparquet.io.duckdb import connect
    con = lod.prepare(connect(spatial=True))
    con.register("_xy", pa.table({"i": np.arange(len(x)), "x": x, "y": y}))
    u = con.sql("SELECT cogp_unit(cogp_z3(cogp_z1(x, y))) AS u FROM _xy ORDER BY i")
    return u.fetchnumpy()["u"]


def test_uniform_is_uniform_and_content_keyed():
    rng = np.random.default_rng(3)
    x = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    y = rng.integers(0, 1 << 31, 200_000, dtype=np.int64)
    u = _uniform(x, y)

    assert u.min() >= 0.0 and u.max() < 1.0
    assert abs(u.mean() - 0.5) < 0.01
    # identical coordinates give identical draws, wherever they sit in the array
    assert _uniform(x[:10], y[:10])[3] == u[3]


def test_uniform_is_splitmix64_of_the_packed_pair():
    """The hash is splitmix64's finaliser over `(x << 32) ^ y`, exactly - the value the
    numpy quota used, so levels did not move when it became SQL."""
    def splitmix(x, y):
        m = (1 << 64) - 1
        z = (((x << 32) ^ y) + 0x9E3779B97F4A7C15) & m
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & m
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & m
        z ^= z >> 31
        return (z >> 11) * (1.0 / 9007199254740992.0)
    pts = [(0, 0), (1, 2), (2**31 - 1, 2**31 - 1), (123_456_789, 987_654_321)]
    got = _uniform(np.array([p[0] for p in pts]), np.array([p[1] for p in pts]))
    assert got.tolist() == [splitmix(a, b) for a, b in pts]
