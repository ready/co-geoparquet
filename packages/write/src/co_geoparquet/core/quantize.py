"""Web Mercator quantization to a 31-bit integer grid (18.7 mm at the equator)."""
import numpy as np

SCALE = 2**31 - 1
MAX_LAT = 85.051129


def lonlat_to_xy(lon, lat):
    lon = np.asarray(lon, dtype=np.float64)
    lat = np.clip(np.asarray(lat, dtype=np.float64), -MAX_LAT, MAX_LAT)
    x_norm = lon / 360.0 + 0.5
    lat_r = np.radians(lat)
    y_norm = 0.5 - np.log(np.tan(np.pi / 4.0 + lat_r / 2.0)) / (2.0 * np.pi)
    x = np.rint(np.clip(x_norm, 0.0, 1.0) * SCALE).astype(np.int32)
    y = np.rint(np.clip(y_norm, 0.0, 1.0) * SCALE).astype(np.int32)
    return x, y


def xy_to_lonlat(x, y):
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    lon = (x / SCALE - 0.5) * 360.0
    y_norm = y / SCALE
    lat = np.degrees(2.0 * np.arctan(np.exp((0.5 - y_norm) * 2.0 * np.pi)) - np.pi / 2.0)
    return lon, lat
