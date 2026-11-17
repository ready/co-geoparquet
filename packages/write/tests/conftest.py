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


# --- driving the LOD SQL (co_geoparquet/lod.py) from in-memory arrays -----------------

def _lod_connection():
    from co_geoparquet import lod
    from co_geoparquet.io.duckdb import connect
    return lod.prepare(connect(spatial=True))


def _feature_table(n, *, area=None, classes=None, length=None, npoints=None,
                   renderable=None, ends=None):
    """A Stage-1 table (`lod.features_sql`'s columns) for `n` made-up features: whatever
    the test measures, and harmless defaults for the rest."""
    import numpy as np
    lod_input = area if area is not None else classes if classes is not None else length
    cols = {
        "feature_index": pa.array(np.arange(n, dtype=np.int64)),
        "lod_input": pa.array(np.zeros(n) if lod_input is None else
                              (list(lod_input) if classes is not None else
                               np.asarray(lod_input, dtype=np.float64))),
        "cx": pa.array(np.zeros(n, dtype=np.int64)),
        "cy": pa.array(np.zeros(n, dtype=np.int64)),
        "ext": pa.array(np.zeros(n, dtype=np.int64)),
        "renderable": pa.array(np.ones(n, bool) if renderable is None
                               else np.asarray(renderable, bool)),
        "npoints": pa.array(np.ones(n, np.int64) if npoints is None
                            else np.asarray(npoints, np.int64)),
    }
    if classes is not None:
        cols["length"] = pa.array(np.zeros(n) if length is None
                                  else np.asarray(length, np.float64))
    e = np.full((n, 8), -1, np.int64) if ends is None else np.asarray(ends, np.int64)
    for k in range(8):
        cols[f"end_{k}"] = pa.array(e[:, k])
    return pa.table(cols)


@pytest.fixture
def lod_levels():
    """`lod_levels(selector, area=/classes=/length=/npoints=/renderable=/ends=, **ladder)`
    -> the lookup table `assign_levels` returns for those made-up features. `ladder`
    takes `assign_levels`' own keywords: `level_bytes`, `level_ratio`, `n_levels`,
    `ratio`, `targets`, `class_order`."""
    from co_geoparquet.build.stages import assign_levels

    def run(selector, *, area=None, classes=None, length=None, npoints=None,
            renderable=None, ends=None, **ladder):
        n = len(next(v for v in (area, classes, length, ends) if v is not None))
        table = _feature_table(n, area=area, classes=classes, length=length,
                               npoints=npoints, renderable=renderable, ends=ends)
        return assign_levels(sidecar=table, selector=selector, **ladder)
    return run


@pytest.fixture
def stroke_ids():
    """`stroke_ids(ends, max_deflection=45.0)` -> each segment's stroke, named by its
    smallest index (`lod.strokes`)."""
    import numpy as np
    from co_geoparquet import lod

    def run(ends, max_deflection=lod.MAX_DEFLECTION):
        con = _lod_connection()
        con.register("_t", _feature_table(len(ends), ends=ends))
        lod.strokes(con, "_t", max_deflection=max_deflection)
        sid = con.sql("SELECT sid FROM _cogp_stroke ORDER BY feature_index").fetchnumpy()
        return np.asarray(sid["sid"], dtype=np.int64)
    return run


@pytest.fixture
def point_levels():
    """`point_levels(x, y, targets, alpha=0.6, base_exp=7)` -> one uint8 level per point,
    in input order (`lod.density_levels`)."""
    import numpy as np
    from co_geoparquet import lod

    def run(x, y, targets, alpha=lod.ALPHA, base_exp=lod.BASE_EXP):
        con = _lod_connection()
        con.register("_p", pa.table({"pos": np.arange(len(x), dtype=np.int64),
                                     "x": np.asarray(x, np.int64),
                                     "y": np.asarray(y, np.int64)}))
        lod.density_levels(con, "_p", targets, alpha=alpha, base_exp=base_exp)
        lv = con.sql("SELECT lod_level FROM _cogp_point_lv ORDER BY pos").fetchnumpy()
        return np.asarray(lv["lod_level"], dtype=np.uint8)
    return run


def _write_points(path, lon, lat, geometry_column="geometry", geo=None, **columns):
    """A GeoParquet point file: WKB `geometry_column` from `lon`/`lat` (a NaN pair is an
    unrenderable point), the given attribute `columns`, and `geo` metadata (`geo`
    overrides it). Returns the path as a string."""
    import numpy as np
    import shapely
    wkb = shapely.to_wkb(shapely.points(np.column_stack([lon, lat])))
    meta = geo or {"version": "1.1.0", "primary_column": geometry_column,
                   "columns": {geometry_column: {"encoding": "WKB", "crs": None}}}
    t = pa.table({geometry_column: pa.array(wkb, pa.binary()),
                  **{k: pa.array(v) for k, v in columns.items()}})
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return str(path)


@pytest.fixture
def write_points():
    """`write_points(path, lon, lat, geometry_column=..., geo=..., **columns)` - see
    `_write_points`."""
    return _write_points
