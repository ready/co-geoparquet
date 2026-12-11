"""Select a per-level vertex histogram for viewport budgeting on stroke-ranked lines."""
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc

from .core.quantize import lonlat_to_xy

_FINE = 64


def _sample_boxes(vertices, width, height):
    # Sample every region, including empty edges, plus the densest fine cell of each quadrant.
    centers = [(x, y) for x in range(8, _FINE, 16) for y in range(8, _FINE, 16)]
    half = _FINE // 2
    for y in (0, half):
        for x in (0, half):
            region = vertices[y:y + half, x:x + half]
            if region.any():
                dy, dx = np.unravel_index(region.argmax(), region.shape)
                centers.append((x + dx + 0.5, y + dy + 0.5))
    scale = max(width / 1100, height / 820)
    boxes = []
    for zoom in (1.5, 2.5, 4.5, 9):
        rx = max(1, 0.5 * _FINE * 1100 * scale / (width * zoom))
        ry = max(1, 0.5 * _FINE * 820 * scale / (height * zoom))
        for cx, cy in centers:
            boxes.append([cx - rx, cy - ry, cx + rx, cy + ry])
    return np.unique(np.rint(boxes).clip(0, _FINE).astype(int), axis=0)


def _limits(cells, boxes, budget):
    """Max admitted level per sample. Fine-cell-aligned boxes have exact fine-grid counts."""
    size = cells.shape[1]
    edge = np.arange(size)
    x0, y0, x1, y1 = (boxes * (size / _FINE)).T
    def overlap(lo, hi):
        return np.maximum(0, np.minimum(edge + 1, hi[:, None]) - np.maximum(edge, lo[:, None]))
    counts = np.einsum("lyx,vy,vx->vl", cells, overlap(y0, y1), overlap(x0, x1), optimize=True)
    return np.maximum(0, (counts.cumsum(axis=1) <= budget).sum(axis=1) - 1)


class LineVertexGrid:
    def __init__(self, bbox):
        west, south, east, north = bbox
        x, y = lonlat_to_xy([west, east], [north, south])
        self.left, self.top = int(x[0]), int(y[0])
        self.width, self.height = int(x[1]) - self.left + 1, int(y[1]) - self.top + 1
        self.levels = {}

    def add(self, level, geometry):
        if level not in self.levels:
            self.levels[level] = np.zeros(_FINE * _FINE, dtype=np.int64)
        for arr in geometry.chunks:
            while pa.types.is_list(arr.type) or pa.types.is_large_list(arr.type):
                arr = pc.list_flatten(arr)
            x, y = lonlat_to_xy(arr.field("x").to_numpy(), arr.field("y").to_numpy())
            ix = ((x.astype(np.int64) - self.left) * _FINE // self.width).clip(0, _FINE - 1)
            iy = ((y.astype(np.int64) - self.top) * _FINE // self.height).clip(0, _FINE - 1)
            self.levels[level] += np.bincount(iy * _FINE + ix, minlength=_FINE * _FINE)

    def select(self, overview_level):
        fine = np.stack([self.levels[k] for k in sorted(self.levels)]).reshape(-1, _FINE, _FINE)
        boxes = _sample_boxes(fine.sum(axis=0), self.width, self.height)
        budget = fine[:overview_level + 1].sum()
        exact = _limits(fine, boxes, budget)
        for size in (16, 32):
            stride = _FINE // size
            cells = fine.reshape(-1, size, stride, size, stride).sum(axis=(2, 4))
            if np.array_equal(_limits(cells, boxes, budget), exact):
                return {"size": size, "counts": cells.reshape(len(fine), -1).tolist()}
        return {"size": _FINE, "counts": fine.reshape(len(fine), -1).tolist()}
