import numpy as np
import pyarrow.parquet as pq
import pytest
from cogp.io.ingest import ingest

HEADER = "location_id,address_primary,lat,lon,state_fips"


def _write_csv(path, rows):
    path.write_text(HEADER + "\n" + "\n".join(rows) + "\n")


def test_exact_triplicates_collapse_to_one_row(tmp_path):
    csv = tmp_path / "in.csv"
    row = '1,"1 MAIN ST",34.0,-117.0,06'
    _write_csv(csv, [row, row, row])
    stats = ingest(str(csv), str(tmp_path / "out.parquet"))
    assert stats["raw_rows"] == 3
    assert stats["distinct_rows"] == 1
    assert stats["renderable_rows"] == 1


def test_same_location_id_with_different_coords_is_kept(tmp_path):
    csv = tmp_path / "in.csv"
    _write_csv(csv, ['1,"A",34.0,-117.0,06', '1,"A",34.5,-117.0,06'])
    stats = ingest(str(csv), str(tmp_path / "out.parquet"))
    assert stats["distinct_rows"] == 2, "dedup is on all columns, not location_id"


def test_null_geometry_is_counted_and_excluded_from_renderable(tmp_path):
    csv = tmp_path / "in.csv"
    _write_csv(csv, ['1,"A",34.0,-117.0,06', '2,"B",,,06'])
    stats = ingest(str(csv), str(tmp_path / "out.parquet"))
    assert stats["distinct_rows"] == 2
    assert stats["null_geom_rows"] == 1
    assert stats["renderable_rows"] == 1


def test_output_carries_xy_and_hilbert_with_correct_dtypes(tmp_path):
    csv = tmp_path / "in.csv"
    _write_csv(csv, ['1,"A",34.0,-117.0,06', '2,"B",,,06'])
    out = tmp_path / "out.parquet"
    ingest(str(csv), str(out))
    t = pq.read_table(out)
    assert t.schema.field("x").type == "int32"
    assert t.schema.field("y").type == "int32"
    assert t.schema.field("hilbert").type == "int64"
    assert "address_primary" in t.column_names, "source columns must survive"


def test_null_geometry_rows_get_hilbert_minus_one(tmp_path):
    csv = tmp_path / "in.csv"
    _write_csv(csv, ['1,"A",34.0,-117.0,06', '2,"B",,,06'])
    out = tmp_path / "out.parquet"
    ingest(str(csv), str(out))
    t = pq.read_table(out).to_pydict()
    h = dict(zip(t["location_id"], t["hilbert"]))
    assert h[2] == -1
    assert h[1] >= 0


def test_ingest_parquet_source_with_existing_lonlat(tmp_path):
    """Overture-shaped input: already Parquet, lon/lat already split out, no dedup."""
    import numpy as np
    import pyarrow as pa
    from cogp.io.ingest import ingest_parquet
    src = tmp_path / "src.parquet"
    pq.write_table(pa.table({
        "id": pa.array(["a", "b", "c", "c"]),
        "lon": pa.array([-117.0, -95.4, None, None], type=pa.float64()),
        "lat": pa.array([34.0, 29.8, None, None], type=pa.float64()),
    }), src)
    stats = ingest_parquet(str(src), str(tmp_path / "out.parquet"))
    assert stats["raw_rows"] == 4
    assert stats["distinct_rows"] == 4, "dedup is off by default for parquet sources"
    assert stats["null_geom_rows"] == 2
    assert stats["renderable_rows"] == 2
    t = pq.read_table(tmp_path / "out.parquet")
    assert t.schema.field("x").type == "int32"
    assert "id" in t.column_names


def test_ingest_parquet_can_dedup_when_asked(tmp_path):
    import pyarrow as pa
    from cogp.io.ingest import ingest_parquet
    src = tmp_path / "src.parquet"
    pq.write_table(pa.table({"id": pa.array(["a", "a"]),
                             "lon": pa.array([-117.0, -117.0]),
                             "lat": pa.array([34.0, 34.0])}), src)
    stats = ingest_parquet(str(src), str(tmp_path / "o.parquet"), dedup=True)
    assert stats["raw_rows"] == 2 and stats["distinct_rows"] == 1
