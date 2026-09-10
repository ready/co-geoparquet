import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.build.feature import build
from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.manifest.format import read_manifest
from co_geoparquet.build.stream import build_streaming

TARGETS = [1_000, 5_000, 20_000]


@pytest.fixture
def ingested(tmp_path):
    rng = np.random.default_rng(5)
    n = 60_000
    x = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    y = rng.integers(1_000_000_000, 1_100_000_000, n).astype(np.int32)
    h = xy_to_hilbert(x, y)
    x = np.concatenate([x, np.zeros(400, np.int32)])
    y = np.concatenate([y, np.zeros(400, np.int32)])
    h = np.concatenate([h, np.full(400, -1, np.int64)])
    t = pa.table({"__cogp_x": pa.array(x), "__cogp_y": pa.array(y), "__cogp_hilbert": pa.array(h),
                  "note": pa.array([f"n{i%97}" for i in range(len(x))])})
    p = tmp_path / "ing.parquet"
    pq.write_table(t, p)
    return str(p)


def _run_both(tmp_path, ingested, **kw):
    a = build(ingested, str(tmp_path / "a.parquet"), str(tmp_path / "a.gpqm"),
              targets=TARGETS, row_group_size=2_000, **kw)
    b = build_streaming(ingested, str(tmp_path / "b.parquet"), str(tmp_path / "b.gpqm"),
                        targets=TARGETS, row_group_size=2_000,
                        memory_limit="1GB", batch_rows=5_000, **kw)
    return a, b


def test_streaming_matches_the_in_memory_build_row_for_row(tmp_path, ingested):
    """The acceptance test: same rows, same order, not merely similar output.

    Both `build` (a.parquet) and `build_streaming` (b.parquet) now publish
    GeoArrow lon/lat doubles under a "geometry" struct - `build_streaming`'s
    GeoArrow branch used to publish the quantized int32 grid directly instead
    (never valid GeoParquet: integer coordinates, no `geo` metadata), fixed to
    match `build`'s output byte-for-byte. So the two are directly comparable
    with no re-quantization step needed.
    """
    # `lod_column=True` on both sides: the level is what this test compares
    # row-for-row, and it only reaches the output when explicitly asked for.
    _run_both(tmp_path, ingested, lod_column=True)
    # pq.read_table's `columns` accepts dotted paths into a struct column and
    # flattens the result to top-level "x"/"y" fields (unlike ParquetFile.read_row_group,
    # which nests the result back under "geometry" — see docstring above).
    ta = pq.read_table(tmp_path / "a.parquet", columns=["geometry.x", "geometry.y", "lod_level"])
    tb = pq.read_table(tmp_path / "b.parquet", columns=["geometry.x", "geometry.y", "lod_level"])
    assert ta.num_rows == tb.num_rows
    assert np.array_equal(ta.column("x").to_numpy(), tb.column("x").to_numpy())
    assert np.array_equal(ta.column("y").to_numpy(), tb.column("y").to_numpy())
    assert np.array_equal(ta.column("lod_level").to_numpy(), tb.column("lod_level").to_numpy())


def test_streaming_carries_the_attribute_columns(tmp_path, ingested):
    _run_both(tmp_path, ingested)
    ta = pq.read_table(tmp_path / "a.parquet", columns=["note"])
    tb = pq.read_table(tmp_path / "b.parquet", columns=["note"])
    assert ta.column("note").to_pylist() == tb.column("note").to_pylist()


def test_the_two_manifests_agree(tmp_path, ingested):
    _run_both(tmp_path, ingested)
    ma = read_manifest(str(tmp_path / "a.gpqm"))
    mb = read_manifest(str(tmp_path / "b.gpqm"))
    assert len(ma.layers) == len(mb.layers)
    for la, lb in zip(ma.layers, mb.layers):
        assert np.array_equal(la.row_count, lb.row_count)
        assert np.array_equal(la.row_start, lb.row_start)
        assert np.array_equal(la.hilbert_start, lb.hilbert_start)


def test_row_groups_never_straddle_a_level_boundary(tmp_path, ingested):
    # The boundary rule holds either way (it is decided from the sort's own level
    # array); reading it back per row group needs the opt-in column.
    _, _ = _run_both(tmp_path, ingested, lod_column=True)
    pf = pq.ParquetFile(str(tmp_path / "b.parquet"))
    for i in range(pf.metadata.num_row_groups):
        lv = pf.read_row_group(i, columns=["lod_level"]).column("lod_level").to_numpy()
        assert len(np.unique(lv)) == 1, f"row group {i} mixes levels {np.unique(lv)}"


def test_manifest_byte_ranges_point_at_real_column_chunks(tmp_path, ingested):
    _run_both(tmp_path, ingested)
    m = read_manifest(str(tmp_path / "b.gpqm"))
    md = pq.ParquetFile(str(tmp_path / "b.parquet")).metadata
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")
    # 0.2's single span: x's first data page, through the end of y's chunk.
    truth = {(md.row_group(i).column(xi).data_page_offset,
              md.row_group(i).column(xi).total_compressed_size
              + md.row_group(i).column(yi).total_compressed_size)
             for i in range(md.num_row_groups)}
    for layer in m.layers:
        for o, n in zip(layer.byte_offset_geom.tolist(),
                        layer.byte_length_geom.tolist()):
            assert (o, n) in truth


def test_internal_sort_columns_are_dropped_and_lod_level_is_opt_in(tmp_path, ingested):
    """`_h`/`_lv` are the sort's own hidden columns and never reach the artifact;
    `lod_level` reaches it only with `lod_column=True` (tests/test_lod_column_optin.py
    covers the flag itself)."""
    _run_both(tmp_path, ingested)
    names = pq.ParquetFile(str(tmp_path / "b.parquet")).schema_arrow.names
    assert "hilbert" not in names and "_h" not in names and "_lv" not in names
    assert "__cogp_hilbert" not in names and "__cogp_x" not in names and "__cogp_y" not in names
    # x/y live nested under "geometry" (a struct<x, y>), not as top-level columns.
    assert "x" not in names and "y" not in names
    assert set(names) == {"geometry", "note"}

    _run_both(tmp_path, ingested, lod_column=True)
    opted_in = pq.ParquetFile(str(tmp_path / "b.parquet")).schema_arrow.names
    assert set(opted_in) == {"geometry", "note", "lod_level"}


def test_null_geometry_lands_in_no_layer(tmp_path, ingested):
    _, b = _run_both(tmp_path, ingested)
    m = read_manifest(str(tmp_path / "b.gpqm"))
    assert b["null_geom_rows"] == 400
    assert sum(int(l.row_count.sum()) for l in m.layers) == 60_000


def test_batch_size_does_not_change_the_output(tmp_path, ingested):
    """Streaming must be independent of how the stream happens to be chunked."""
    build_streaming(ingested, str(tmp_path / "s1.parquet"), str(tmp_path / "s1.gpqm"),
                    targets=TARGETS, row_group_size=2_000, batch_rows=3_000)
    build_streaming(ingested, str(tmp_path / "s2.parquet"), str(tmp_path / "s2.gpqm"),
                    targets=TARGETS, row_group_size=2_000, batch_rows=50_000)
    m1 = read_manifest(str(tmp_path / "s1.gpqm"))
    m2 = read_manifest(str(tmp_path / "s2.gpqm"))
    # the header records which parquet it describes, so compare everything else
    assert {k: v for k, v in m1.header.items() if k != "parquet"} == \
           {k: v for k, v in m2.header.items() if k != "parquet"}
    assert len(m1.layers) == len(m2.layers)
    for a, b in zip(m1.layers, m2.layers):
        for f in ("hilbert_start", "row_start", "row_count",
                  "byte_offset_geom", "byte_length_geom", "num_values"):
            assert np.array_equal(getattr(a, f), getattr(b, f)), f
    t1 = pq.read_table(tmp_path / "s1.parquet", columns=["geometry.x", "geometry.y"])
    t2 = pq.read_table(tmp_path / "s2.parquet", columns=["geometry.x", "geometry.y"])
    assert np.array_equal(t1.column("x").to_numpy(), t2.column("x").to_numpy())


def test_the_temporary_sidecar_is_cleaned_up(tmp_path, ingested):
    out = tmp_path / "c.parquet"
    build_streaming(ingested, str(out), str(tmp_path / "c.gpqm"),
                    targets=TARGETS, row_group_size=2_000)
    assert not (tmp_path / "c.parquet.lod.tmp").exists()
