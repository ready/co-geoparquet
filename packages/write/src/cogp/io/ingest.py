"""CSV -> deduplicated Parquet with quantized coordinates and Hilbert index."""
import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import xy_to_hilbert
from ..core.quantize import lonlat_to_xy

FABRIC_TYPES = {
    "is_successful": "BOOLEAN", "block_geoid": "VARCHAR", "location_id": "BIGINT",
    "unit_count": "INTEGER", "unit_count_confidence": "INTEGER", "unit_count_version": "VARCHAR",
    "bsl_flag": "BOOLEAN", "bsl_flag_confidence": "INTEGER", "bsl_flag_version": "VARCHAR",
    "building_type_code": "VARCHAR", "building_type_code_confidence": "INTEGER",
    "building_type_code_version": "VARCHAR", "address_primary": "VARCHAR",
    "address_primary_confidence": "INTEGER", "address_primary_version": "VARCHAR",
    "city": "VARCHAR", "city_confidence": "INTEGER", "city_version": "VARCHAR",
    "zip_code": "VARCHAR", "zip_confidence": "INTEGER", "zip_version": "VARCHAR",
    "lat": "DOUBLE", "lat_confidence": "INTEGER", "lat_version": "VARCHAR",
    "lon": "DOUBLE", "lon_confidence": "INTEGER", "lon_version": "VARCHAR",
    "state_fips": "VARCHAR",
}


def ingest(csv_path, out_path, types=None, threads=10, memory_limit="24GB"):
    con = duckdb.connect()
    con.execute(f"SET threads={threads}; SET memory_limit='{memory_limit}';")
    con.execute("SET preserve_insertion_order=false;")

    types = {"lat": "DOUBLE", "lon": "DOUBLE"} if types is None else types
    src = csv_path.replace("'", "''")
    reader = f"read_csv('{src}', header=true, types={types!r})"

    raw_rows = con.execute(f"SELECT count(*) FROM {reader}").fetchone()[0]
    tbl = con.execute(f"SELECT DISTINCT * FROM {reader}").to_arrow_table()

    lat = np.asarray(tbl.column("lat").to_numpy(zero_copy_only=False), dtype=np.float64)
    lon = np.asarray(tbl.column("lon").to_numpy(zero_copy_only=False), dtype=np.float64)
    good = np.isfinite(lat) & np.isfinite(lon)

    x = np.zeros(len(lat), dtype=np.int32)
    y = np.zeros(len(lat), dtype=np.int32)
    x[good], y[good] = lonlat_to_xy(lon[good], lat[good])

    h = np.full(len(lat), -1, dtype=np.int64)
    h[good] = xy_to_hilbert(x[good], y[good])

    tbl = tbl.append_column("x", pa.array(x))
    tbl = tbl.append_column("y", pa.array(y))
    tbl = tbl.append_column("hilbert", pa.array(h))
    pq.write_table(tbl, out_path, compression="zstd")

    return {
        "raw_rows": int(raw_rows),
        "distinct_rows": int(len(lat)),
        "null_geom_rows": int((~good).sum()),
        "renderable_rows": int(good.sum()),
    }


def ingest_parquet(src_path, out_path, lon="lon", lat="lat", dedup=False,
                   threads=10, memory_limit="24GB"):
    """Ingest a Parquet source that already has lon/lat columns.

    Overture and similar cloud-native sources arrive as Parquet with coordinates
    already split out, so there is no CSV parsing and usually no duplication to
    remove - `dedup` defaults off, unlike the fabric CSV path.
    """
    con = duckdb.connect()
    con.execute(f"SET threads={threads}; SET memory_limit='{memory_limit}';")
    con.execute("SET preserve_insertion_order=false;")
    src = str(src_path).replace("'", "''")

    raw_rows = con.execute(f"SELECT count(*) FROM read_parquet('{src}')").fetchone()[0]
    sel = "SELECT DISTINCT *" if dedup else "SELECT *"
    tbl = con.execute(f"{sel} FROM read_parquet('{src}')").to_arrow_table()

    lat_a = np.asarray(tbl.column(lat).to_numpy(zero_copy_only=False), dtype=np.float64)
    lon_a = np.asarray(tbl.column(lon).to_numpy(zero_copy_only=False), dtype=np.float64)
    good = np.isfinite(lat_a) & np.isfinite(lon_a)

    x = np.zeros(len(lat_a), dtype=np.int32)
    y = np.zeros(len(lat_a), dtype=np.int32)
    x[good], y[good] = lonlat_to_xy(lon_a[good], lat_a[good])
    h = np.full(len(lat_a), -1, dtype=np.int64)
    h[good] = xy_to_hilbert(x[good], y[good])

    tbl = tbl.append_column("x", pa.array(x))
    tbl = tbl.append_column("y", pa.array(y))
    tbl = tbl.append_column("hilbert", pa.array(h))
    pq.write_table(tbl, out_path, compression="zstd")

    return {"raw_rows": int(raw_rows), "distinct_rows": int(len(lat_a)),
            "null_geom_rows": int((~good).sum()), "renderable_rows": int(good.sum())}
