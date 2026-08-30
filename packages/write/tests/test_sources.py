"""Areas come from DuckDB's ST_Area, not shapely (C5).

shapely is still installed as a dev dependency and is used here as an independent
oracle - exactly the role it plays in test_prepare.py.
"""
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from cogp.io.sources import areas_from_wkb, connect


def _square_wkb(size):
    from shapely import Polygon, to_wkb
    return to_wkb(Polygon([(0, 0), (0, size), (size, size), (size, 0), (0, 0)]))


@pytest.fixture
def polygons(tmp_path):
    wkb = [_square_wkb(s) for s in (1.0, 2.0, 3.0)]
    p = tmp_path / "polys.parquet"
    pq.write_table(pa.table({"wkb": pa.array(wkb, type=pa.binary())}), p)
    return p


def test_connect_can_load_the_spatial_extension():
    con = connect(spatial=True)
    assert con.execute("SELECT ST_Area(ST_GeomFromText('POLYGON((0 0,0 2,2 2,2 0,0 0))'))"
                       ).fetchone()[0] == 4.0


def test_areas_match_shapely(polygons):
    """shapely as an independent oracle, never as a runtime dependency."""
    from shapely import area, from_wkb
    got = areas_from_wkb(polygons)
    want = area(from_wkb(np.asarray(
        pq.read_table(polygons).column("wkb").to_pylist(), dtype=object)))
    assert np.allclose(got, want)


def test_areas_preserve_row_order(polygons):
    assert np.allclose(areas_from_wkb(polygons), [1.0, 4.0, 9.0])


def test_areas_from_wkb_array_preserves_row_order(polygons):
    """Order must survive: a misaligned area array gives every feature another
    feature's area, producing a wrong LOD ladder with no test failing."""
    from cogp.io.sources import areas_from_wkb_array
    wkb = np.asarray(pq.read_table(polygons).column("wkb").to_pylist(), dtype=object)
    assert np.allclose(areas_from_wkb_array(wkb), [1.0, 4.0, 9.0])


def test_areas_from_wkb_array_matches_the_path_based_version(polygons):
    """The two entry points must agree; they differ only in how DuckDB is fed."""
    from cogp.io.sources import areas_from_wkb_array
    wkb = np.asarray(pq.read_table(polygons).column("wkb").to_pylist(), dtype=object)
    assert np.allclose(areas_from_wkb_array(wkb), areas_from_wkb(polygons))
