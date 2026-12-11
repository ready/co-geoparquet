"""Build a separate grid overview of WGS84 polygons from a WKB GeoParquet file."""
import argparse
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow.parquet as pq

from co_geoparquet import build
from co_geoparquet.io.reader import GeoParquetReader


def build_overview(source, output, value=None, grid_size=64, threads=5):
    if grid_size < 1:
        raise ValueError("grid_size must be positive")

    def quote(name):
        return '"' + name.replace('"', '""') + '"'

    with GeoParquetReader(source, threads=threads) as reader:
        con = reader.connection
        geom = quote(reader.geometry_column)
        attribute = measure = metric = output_metric = ""
        if value is not None:
            if value not in reader.schema.names:
                raise ValueError(f"unknown source column {value!r}")
            name = f"mean_{value}" if value.casefold() in {"feature_count", "geometry"} else value
            attribute = f", {quote(value)} AS measure"
            measure = ", measure"
            metric = ", avg(measure) AS mean_value"
            output_metric = f", mean_value AS {quote(name)}"
        con.execute(f"""
            CREATE TEMP TABLE centers AS
            WITH shapes AS (
                SELECT ST_GeomFromWKB({geom}) AS g {attribute} FROM read_parquet(?)
            )
            SELECT (ST_XMin(g) + ST_XMax(g)) / 2 AS x,
                   (ST_YMin(g) + ST_YMax(g)) / 2 AS y {measure}
            FROM shapes WHERE g IS NOT NULL AND NOT ST_IsEmpty(g)
        """, [str(source)])
        west, south, east, north = con.sql(
            "SELECT min(x), min(y), max(x), max(y) FROM centers").fetchall()[0]
        if west is None:
            raise ValueError("input has no occupied cells")
        aspect = math.cos(math.radians((south + north) / 2))
        dy = max((east - west) * aspect, north - south, 1e-9) / grid_size
        dx = dy / aspect
        table = con.sql(f"""
            WITH bins AS (
                SELECT least(? - 1, floor((x - ?) / ?))::INT AS ix,
                       least(? - 1, floor((y - ?) / ?))::INT AS iy,
                       count(*) AS feature_count {metric}
                FROM centers GROUP BY ix, iy
            )
            SELECT feature_count {output_metric}, ST_AsWKB(ST_MakeEnvelope(
                ? + bins.ix * ?, ? + bins.iy * ?,
                least(180, ? + (bins.ix + 1) * ?), least(90, ? + (bins.iy + 1) * ?)
            )) AS geometry FROM bins ORDER BY bins.iy, bins.ix
        """, params=[grid_size, west, dx, grid_size, south, dy,
              west, dx, south, dy, west, dx, south, dy]).to_arrow_table()
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "geometry_types": ["Polygon"]}}}
    with TemporaryDirectory() as directory:
        cells = Path(directory) / "cells.parquet"
        pq.write_table(table.replace_schema_metadata({b"geo": json.dumps(geo).encode()}), cells)
        return build(cells, output, threads=threads)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--value", help="numeric column averaged per occupied cell; "
                        "feature_count and geometry averages take a mean_ prefix")
    args = parser.parse_args()
    build_overview(args.source, args.output, args.value)
