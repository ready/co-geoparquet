import json
import pytest
import pyarrow as pa
import pyarrow.parquet as pq


@pytest.fixture
def geoparquet_points(tmp_path):
    """A real GeoParquet point file: WKB geometry column plus `geo` metadata."""
    from shapely import Point, to_wkb
    import numpy as np
    rng = np.random.default_rng(5)
    lon = rng.uniform(-122.5, -117.9, 20_000)
    lat = rng.uniform(32.6, 38.0, 20_000)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    p = tmp_path / "src.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p
