import numpy as np
import pytest
from co_geoparquet.core.quantize import SCALE, MAX_LAT, lonlat_to_xy, xy_to_lonlat


def test_origin_maps_to_centre_of_grid():
    x, y = lonlat_to_xy(np.array([0.0]), np.array([0.0]))
    assert x[0] == pytest.approx(SCALE // 2, abs=1)
    assert y[0] == pytest.approx(SCALE // 2, abs=1)


def test_corners_span_the_full_int32_range():
    lon = np.array([-180.0, 180.0])
    lat = np.array([MAX_LAT, -MAX_LAT])
    x, y = lonlat_to_xy(lon, lat)
    assert x[0] == 0 and x[1] == SCALE
    assert y[0] == 0 and y[1] == SCALE


def test_dtype_is_int32():
    x, y = lonlat_to_xy(np.array([-117.0]), np.array([34.0]))
    assert x.dtype == np.int32 and y.dtype == np.int32


def test_roundtrip_precision_is_better_than_3e_7_degrees():
    rng = np.random.default_rng(0)
    lon = rng.uniform(-124.4, -114.1, 100_000)
    lat = rng.uniform(32.5, 42.0, 100_000)
    x, y = lonlat_to_xy(lon, lat)
    lon2, lat2 = xy_to_lonlat(x, y)
    assert np.abs(lon2 - lon).max() < 3e-7
    assert np.abs(lat2 - lat).max() < 3e-7


def test_latitude_is_clamped_not_wrapped():
    x, y = lonlat_to_xy(np.array([0.0, 0.0]), np.array([89.9, -89.9]))
    assert y[0] == 0
    assert y[1] == SCALE
