import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.core.hilbert import xy_to_hilbert
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.build.point_builder import PointBuilder
from co_geoparquet.pipeline import PointConfig

TARGETS = [1_000, 5_000, 20_000]


@pytest.fixture
def ingested(tmp_path, write_points):
    """60,000 points plus 400 NaN ones; `note` repeats every 97 rows."""
    from co_geoparquet.core.quantize import xy_to_lonlat
    rng = np.random.default_rng(5)
    n = 60_000
    lon, lat = xy_to_lonlat(rng.integers(1_000_000_000, 1_100_000_000, n),
                            rng.integers(1_000_000_000, 1_100_000_000, n))
    lon = np.concatenate([lon, np.full(400, np.nan)])
    lat = np.concatenate([lat, np.full(400, np.nan)])
    return write_points(tmp_path / "ing.parquet", lon, lat,
                        note=[f"n{i % 97}" for i in range(len(lon))])


def _run(tmp_path, ingested, **kw):
    return PointBuilder(PointConfig(out_parquet=str(tmp_path / "b.parquet"), out_manifest=str(tmp_path / "b.gpqm"),
                           targets=TARGETS, row_group_size=2_000,
                           memory_limit="1GB", batch_rows=5_000, **kw)).build(ingested)


def test_streaming_carries_the_attribute_columns(tmp_path, ingested, point_levels):
    """Attribute columns must ride along with the SAME row through the sort -
    a bag-of-values check would miss a flush/sort-join bug that swaps two
    rows' attributes while conserving the multiset (this fixture's `note`
    repeats every 97 rows, which makes that kind of swap especially easy to
    miss without an order-aware check).

    The sort key is public and deterministic - `lod.density_levels`, then
    hilbert, then source position as the final tie-break, exactly
    `PointBuilder`'s `ORDER BY _lv, s.__cogp_hilbert, s._pos` - so it is
    reproduced here from the source coordinates, quantized by `core/quantize.py`
    independently of the build, and used to permute the SOURCE `note` column. The result is
    compared ordered, position for position, against the actual output.
    """
    from co_geoparquet.columns import NULL_LEVEL

    from co_geoparquet.core.quantize import lonlat_to_xy

    src = pq.read_table(ingested)
    # A little-endian 2D WKB point is 21 bytes: order, type, then x and y as float64.
    raw = np.frombuffer(b"".join(src.column("geometry").to_pylist()), dtype=np.uint8
                        ).reshape(-1, 21)
    lon = raw[:, 5:13].copy().view("<f8").ravel()
    lat = raw[:, 13:21].copy().view("<f8").ravel()
    notes = np.asarray(src.column("note").to_pylist())
    good = np.isfinite(lon) & np.isfinite(lat)
    x = np.zeros(len(lon), np.int64)
    y = np.zeros(len(lon), np.int64)
    x[good], y[good] = lonlat_to_xy(lon[good], lat[good])
    h = np.full(len(lon), -1, np.int64)
    h[good] = xy_to_hilbert(x[good], y[good])

    level = np.full(len(h), NULL_LEVEL, dtype=np.uint8)
    level[good] = point_levels(x[good], y[good], TARGETS, alpha=0.6)
    position = np.arange(len(h))
    order = np.lexsort((position, h, level))
    expected_notes = notes[order].tolist()

    _run(tmp_path, ingested)
    out_notes = pq.read_table(tmp_path / "b.parquet", columns=["note"]).column("note").to_pylist()
    assert out_notes == expected_notes


def test_row_groups_never_straddle_a_level_boundary(tmp_path, ingested):
    # The boundary rule is decided from the sort's own level array; reading it
    # back per row group needs the opt-in column.
    _run(tmp_path, ingested, lod_column=True)
    pf = pq.ParquetFile(str(tmp_path / "b.parquet"))
    for i in range(pf.metadata.num_row_groups):
        lv = pf.read_row_group(i, columns=["lod_level"]).column("lod_level").to_numpy()
        assert len(np.unique(lv)) == 1, f"row group {i} mixes levels {np.unique(lv)}"


def test_manifest_byte_ranges_point_at_real_column_chunks(tmp_path, ingested):
    _run(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "b.gpqm"))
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
    _run(tmp_path, ingested)
    names = pq.ParquetFile(str(tmp_path / "b.parquet")).schema_arrow.names
    assert "hilbert" not in names and "_h" not in names and "_lv" not in names
    assert "__cogp_hilbert" not in names and "__cogp_x" not in names and "__cogp_y" not in names
    # x/y live nested under "geometry" (a struct<x, y>), not as top-level columns.
    assert "x" not in names and "y" not in names
    assert set(names) == {"geometry", "note"}

    _run(tmp_path, ingested, lod_column=True)
    opted_in = pq.ParquetFile(str(tmp_path / "b.parquet")).schema_arrow.names
    assert set(opted_in) == {"geometry", "note", "lod_level"}


def test_null_geometry_lands_in_no_layer(tmp_path, ingested):
    b = _run(tmp_path, ingested)
    m = Manifest.read(str(tmp_path / "b.gpqm"))
    assert b["null_geom_rows"] == 400
    assert sum(int(l.row_count.sum()) for l in m.layers) == 60_000


def test_batch_size_does_not_change_the_output(tmp_path, ingested):
    """Streaming must be independent of how the stream happens to be chunked."""
    PointBuilder(PointConfig(out_parquet=str(tmp_path / "s1.parquet"), out_manifest=str(tmp_path / "s1.gpqm"),
                    targets=TARGETS, row_group_size=2_000, batch_rows=3_000)).build(ingested)
    PointBuilder(PointConfig(out_parquet=str(tmp_path / "s2.parquet"), out_manifest=str(tmp_path / "s2.gpqm"),
                    targets=TARGETS, row_group_size=2_000, batch_rows=50_000)).build(ingested)
    m1 = Manifest.read(str(tmp_path / "s1.gpqm"))
    m2 = Manifest.read(str(tmp_path / "s2.gpqm"))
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
    # The NaN points are written as they came, NaN.
    assert np.array_equal(t1.column("x").to_numpy(), t2.column("x").to_numpy(), equal_nan=True)


def test_a_build_leaves_only_its_artifact_behind(tmp_path, ingested):
    out = tmp_path / "c.parquet"
    PointBuilder(PointConfig(out_parquet=str(out), out_manifest=str(tmp_path / "c.gpqm"),
                    targets=TARGETS, row_group_size=2_000)).build(ingested)
    assert sorted(p.name for p in tmp_path.iterdir() if p.name.startswith("c.")) == [
        "c.gpqm", "c.parquet"]
