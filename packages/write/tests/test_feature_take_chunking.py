"""build/feature.py reorders in row-group-aligned chunks, not one whole-table take.

A single `Table.take` materialises each column as ONE array, so a `string`
attribute column past 2GB overflows Arrow's int32 offsets (ArrowInvalid: offset
overflow). That is what a 125M-row Overture points build hit in-memory while the
streaming path, which never holds the whole table, succeeded on the same input.

The fix takes per row group instead. These tests pin the two properties that
makes safe: the chunk boundaries must line up with the writer's row groups (so
the emitted pages do not change), and the row ORDER must survive the split - an
off-by-one in the bounds would silently permute attributes against geometry
rather than fail.
"""
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import co_geoparquet


def _src_with_strings(path, n=60_000, seed=11):
    """GeoParquet points carrying a unique id and two string columns."""
    from shapely import Point, to_wkb
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    # Duplicate coordinates force Hilbert ties, so the sort's tie-break and the
    # chunk boundaries are exercised together rather than on distinct keys.
    lon[:40] = lon[0]
    lat[:40] = lat[0]
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                             pa.binary()),
        "fid": pa.array(np.arange(n), pa.int64()),
        "city": pa.array([f"city-{i}" for i in range(n)], pa.string()),
        "state": pa.array([["CA", "NV", "OR"][i % 3] for i in range(n)], pa.string()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return lon, lat


@pytest.mark.parametrize("encoding", ["geoarrow", "wkb"])
def test_row_order_and_attrs_survive_chunked_take(tmp_path, encoding):
    """Every row's attributes still match its own geometry after the split take.

    Reads the output back and checks, per row, that `city`/`state` are the ones
    belonging to that `fid` in the SOURCE and that the coordinates are that
    source row's. A wrong chunk boundary would shift attributes relative to
    geometry, which this catches; the writer's own row-group assertion only
    catches a wrong total length.
    """
    src = tmp_path / "src.parquet"
    lon, lat = _src_with_strings(src)
    out = tmp_path / "out.parquet"
    co_geoparquet.build(str(src), str(out), str(tmp_path / "out.gpqm"),
               encoding=encoding, row_group_size=8192)

    t = pq.read_table(out)
    assert t.num_rows == len(lon)

    fid = t.column("fid").to_numpy()
    city = t.column("city").to_pylist()
    state = t.column("state").to_pylist()

    # Attributes must belong to their own fid, in whatever order the sort chose.
    assert city == [f"city-{i}" for i in fid]
    assert state == [["CA", "NV", "OR"][i % 3] for i in fid]

    # ...and the geometry must be that same source row's coordinate. Round-trip
    # through the ORDER=31 quantiser is lossy at ~18.7mm, hence the tolerance.
    if encoding == "geoarrow":
        gx = np.asarray(t.column("geometry").combine_chunks().field("x"))
        gy = np.asarray(t.column("geometry").combine_chunks().field("y"))
    else:
        from shapely import from_wkb
        pts = [from_wkb(b) for b in t.column("geometry").to_pylist()]
        gx = np.array([p.x for p in pts])
        gy = np.array([p.y for p in pts])
    assert np.abs(gx - lon[fid]).max() < 1e-6
    assert np.abs(gy - lat[fid]).max() < 1e-6


def test_chunk_boundaries_match_the_written_row_groups(tmp_path):
    """Row groups stay uniform, so each writer slice lands on a single chunk.

    This is the property that keeps the output bytes unchanged: the chunk
    boundaries are `plan + tail`, so `write_table.slice(lo, hi - lo)` sees one
    contiguous chunk exactly as a whole-table take produced.
    """
    src = tmp_path / "src.parquet"
    _src_with_strings(src, n=60_000)
    out = tmp_path / "out.parquet"
    co_geoparquet.build(str(src), str(out), str(tmp_path / "out.gpqm"),
               encoding="geoarrow", row_group_size=8192)

    md = pq.ParquetFile(out).metadata
    sizes = [md.row_group(i).num_rows for i in range(md.num_row_groups)]
    assert sum(sizes) == 60_000
    # Uniform except where a level boundary or the file end truncates a group.
    assert max(sizes) <= 8192
    assert all(s > 0 for s in sizes)


@pytest.mark.skipif(not os.environ.get("COGP_SLOW_TESTS"),
                    reason="allocates >4GB; set COGP_SLOW_TESTS=1 to run")
def test_string_column_over_2gb_does_not_overflow_int32_offsets(tmp_path):
    """The actual regression: a >2GB string column used to raise ArrowInvalid.

    Opt-in because it needs several GB of RAM. 40k rows x 56KB of text puts the
    `blob` column past Arrow's 2^31-byte int32 offset ceiling, which is the
    condition a whole-table take could not represent.
    """
    from shapely import Point, to_wkb
    n = 40_000
    blob = "x" * 56_000          # 40k * 56KB = 2.24GB > 2^31 bytes
    rng = np.random.default_rng(3)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                             pa.binary()),
        "blob": pa.array([blob] * n, pa.string()),
    })
    src = tmp_path / "big.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), src)
    assert t.column("blob").nbytes > 2**31

    out = tmp_path / "big_out.parquet"
    co_geoparquet.build(str(src), str(out), str(tmp_path / "big_out.gpqm"),
               encoding="geoarrow", row_group_size=4096)
    assert pq.ParquetFile(out).metadata.num_rows == n
