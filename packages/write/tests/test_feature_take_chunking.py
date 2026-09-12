"""The streaming point writer avoids one whole-table take, but not on every input.

`build/density_builder.py` flushes one row group at a time as rows accumulate past
`row_group_size`, instead of the old in-memory writer's single whole-table
`Table.take()` - the operation that overflowed Arrow's int32 offsets on a
>2GB `string` attribute column at 125M rows (ArrowInvalid: offset overflow).

That per-row-group flush still has to get two things right whenever it actually
happens: every emitted row group must respect `row_group_size` as a cap and
never come out empty, and the row ORDER coming out of DuckDB's `ORDER BY` must
survive the flush split - an off-by-one in a flush boundary would silently
permute attributes against geometry rather than fail.

But chunking the flush only helps once DuckDB's own `to_arrow_reader(batch_rows)`
is actually handing back more than one batch, which it only does once the row
count exceeds `batch_rows` (`DensityBuilder`'s default is 200_000). Below that,
DuckDB hands back the WHOLE table as a single Arrow batch, and a >2GB string
column overflows the identical int32 offset limit inside DuckDB's own Arrow
appender instead. `test_string_column_over_2gb_does_not_overflow_int32_offsets`
below is `xfail`: this is a real, current, unfixed edge case, not one this file
resolves.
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
def test_row_order_and_attrs_survive_the_streaming_write(tmp_path, encoding):
    """Every row's attributes still match its own geometry after the flush split.

    Reads the output back and checks, per row, that `city`/`state` are the ones
    belonging to that `fid` in the SOURCE and that the coordinates are that
    source row's. A wrong flush boundary would shift attributes relative to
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


def test_row_groups_are_capped_and_never_empty(tmp_path):
    """`row_group_size` is a real cap on the streaming writer's flush loop, and
    the flush split never drops rows or emits a zero-length group."""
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
@pytest.mark.xfail(raises=OSError, strict=True, reason=(
    "DensityBuilder's default batch_rows=200_000 exceeds this test's 40_000-row "
    "input, so DuckDB's to_arrow_reader(batch_rows) hands back the ENTIRE table as "
    "ONE Arrow batch rather than chunking it -- the same whole-table materialisation "
    "the old in-memory writer did. A >2GB string column then overflows Arrow's int32 "
    "offset limit inside DuckDB's own Arrow appender (OSError: 'Arrow Appender: The "
    "maximum total string size for regular string buffers is 2147483647 but the "
    "offset of ... exceeds this'), not pyarrow's Table.take() any more. Passing "
    "batch_rows=5_000 (anything smaller than the row count) avoids it by forcing "
    "DuckDB to actually chunk the reader. Changing the batch_rows default, or "
    "auto-scaling it to the row count, is a real behaviour change with its own "
    "memory-profile tradeoffs and belongs in its own task -- not fixed here."))
def test_string_column_over_2gb_does_not_overflow_int32_offsets(tmp_path):
    """Latent bug: a small input still hits the >2GB string-column overflow.

    `DensityBuilder` only avoids materialising a whole column when DuckDB's
    reader actually chunks, which happens only once the row count exceeds
    `batch_rows` (default 200_000). Below that it hands back one whole-table
    Arrow batch, so this input - well under the default - reproduces the same
    overflow the old in-memory writer had, through a different code path (see
    the `xfail` reason above for the exact mechanism and the workaround).

    Opt-in because it needs several GB of RAM. 40k rows x 56KB of text puts the
    `blob` column past Arrow's 2^31-byte int32 offset ceiling.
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
