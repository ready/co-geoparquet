"""Vectorised Hilbert curve index, order 31 (62-bit output, fits int64)."""
import numpy as np

ORDER = 31

_U1 = np.uint64(1)
_U3 = np.uint64(3)


def xy_to_hilbert(x, y, order=ORDER):
    """Map integer grid coordinates to Hilbert index.

    x, y must be in [0, 2**order).  Returns int64.
    """
    x = np.asarray(x).astype(np.uint64, copy=True)
    y = np.asarray(y).astype(np.uint64, copy=True)
    n = np.uint64(1) << np.uint64(order)
    d = np.zeros(x.shape, dtype=np.uint64)

    s = n >> _U1
    while s > 0:
        rx = ((x & s) > 0).astype(np.uint64)
        ry = ((y & s) > 0).astype(np.uint64)
        d += s * s * ((_U3 * rx) ^ ry)

        # rot(n, x, y, rx, ry): if ry == 0 { if rx == 1 { reflect }; swap }
        rot = ry == 0
        flip = rot & (rx == _U1)
        xr = np.where(flip, n - _U1 - x, x)
        yr = np.where(flip, n - _U1 - y, y)
        x, y = np.where(rot, yr, xr), np.where(rot, xr, yr)

        s >>= _U1

    return d.astype(np.int64)
