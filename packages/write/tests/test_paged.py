import gzip
import numpy as np
import pytest
from cogp.manifest.format import Layer, Manifest, read_manifest, row_groups_for_ranges, write_manifest
from cogp.manifest.paged import (DEFAULT_PAGE_SIZE, pages_for_ranges, read_root, root_size,
                       unpack_page, write_paged)


def _manifest(n_layers=3, n_rg=1000, seed=0):
    rng = np.random.default_rng(seed)
    layers = []
    for L in range(n_layers):
        starts = np.sort(rng.choice(2**62, n_rg + 1, replace=False)).astype(np.int64)
        layers.append(Layer(
            hilbert_start=starts,
            row_start=(np.arange(n_rg) * 10_000).astype(np.int64),
            byte_offset_x=np.sort(rng.integers(0, 10**9, n_rg)).astype(np.int64),
            byte_length_x=rng.integers(20_000, 40_000, n_rg).astype(np.int32),
            byte_offset_y=np.sort(rng.integers(0, 10**9, n_rg)).astype(np.int64),
            byte_length_y=rng.integers(20_000, 40_000, n_rg).astype(np.int32),
            row_count=np.full(n_rg, 10_000, dtype=np.int32),
        ))
    return Manifest(header={"order": 31, "rows": 12345}, layers=layers)


def test_pages_cover_every_row_group_exactly_once(tmp_path):
    m = _manifest(n_layers=3, n_rg=1000)
    p = tmp_path / "m.gpqm2"
    stats = write_paged(m, str(p), page_size=256)
    _, refs = read_root(p.read_bytes())
    assert stats["pages"] == len(refs) == 3 * 4        # 1000 rows -> 4 pages of <=256
    for L in range(3):
        assert sum(r.n for r in refs if r.layer == L) == 1000


def test_a_page_roundtrips_to_the_same_arrays(tmp_path):
    m = _manifest(n_layers=1, n_rg=1000)
    p = tmp_path / "m.gpqm2"
    write_paged(m, str(p), page_size=256)
    blob = p.read_bytes()
    _, refs = read_root(blob)
    src = m.layers[0]
    for pi, ref in enumerate(refs):
        page = unpack_page(blob[ref.offset:ref.offset + ref.size], ref.n)
        lo = pi * 256
        hi = lo + ref.n
        assert np.array_equal(page.hilbert_start, src.hilbert_start[lo:hi + 1])
        assert np.array_equal(page.row_count, src.row_count[lo:hi])
        assert np.array_equal(page.byte_offset_x, src.byte_offset_x[lo:hi])
        assert np.array_equal(page.row_start, src.row_start[lo:hi])


def test_root_is_far_smaller_than_the_whole_index(tmp_path):
    m = _manifest(n_layers=5, n_rg=4000)
    p = tmp_path / "m.gpqm2"
    stats = write_paged(m, str(p), page_size=256)
    assert root_size(str(p)) == stats["root_bytes"]
    assert stats["root_bytes"] < stats["total_bytes"] / 10


def test_page_selection_is_complete_against_the_flat_index(tmp_path):
    """The pages we fetch must contain every row group the flat manifest would return."""
    m = _manifest(n_layers=1, n_rg=1000, seed=3)
    flat = tmp_path / "m.gpqm"
    write_manifest(m, str(flat))
    paged = tmp_path / "m.gpqm2"
    write_paged(m, str(paged), page_size=128)
    blob = paged.read_bytes()
    _, refs = read_root(blob)
    layer = read_manifest(str(flat)).layers[0]

    rng = np.random.default_rng(11)
    for _ in range(25):
        a = int(rng.integers(0, 2**62))
        b = a + int(rng.integers(1, 2**58))
        ranges = [(a, b)]
        want = set(row_groups_for_ranges(layer, ranges).tolist())
        got = set()
        for pi in pages_for_ranges(refs, ranges, layer=0):
            ref = refs[pi]
            page = unpack_page(blob[ref.offset:ref.offset + ref.size], ref.n)
            base = pi * 128
            got |= {base + j for j in row_groups_for_ranges(page, ranges).tolist()}
        assert want <= got, f"paged lookup missed {want - got}"


def test_rejects_a_truncated_root(tmp_path):
    m = _manifest(n_layers=2, n_rg=600)
    p = tmp_path / "m.gpqm2"
    write_paged(m, str(p))
    with pytest.raises(ValueError):
        read_root(p.read_bytes()[:40])


def test_rejects_a_flat_manifest(tmp_path):
    m = _manifest(n_layers=1, n_rg=10)
    p = tmp_path / "flat.gpqm"
    write_manifest(m, str(p))
    with pytest.raises(ValueError):
        read_root(gzip.decompress(p.read_bytes()))
