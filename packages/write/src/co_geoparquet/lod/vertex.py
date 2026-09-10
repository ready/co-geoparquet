"""Split a feature's vertices into additive level-chunks.

Level L holds the vertices that first become necessary at tolerance tolerances[L].
Reading levels 0..L is a prefix; within a chunk, vertices stay in ring order so their
coordinates delta-code as well as they do in the point pipeline.
"""
import numpy as np


def vertex_levels(errors, tolerances):
    """Level at which each vertex first appears. Level 0 is coarsest."""
    errors = np.asarray(errors, dtype=np.float64)
    lv = np.full(len(errors), len(tolerances), dtype=np.uint8)
    for L in range(len(tolerances) - 1, -1, -1):
        lv[errors >= tolerances[L]] = L
    return lv


# Measured on 2.96M real Los Angeles building footprints (the geoparquet-tiling research
# repo's docs/RESULTS.md §20): vertex
# chunking pays nothing below ~100 vertices. At the median footprint size of 10 vertices,
# 86% of vertices survive to the coarsest level anyway, and the seq index costs +10.8% for
# no compression benefit. Chunk only the long tail; store everything else whole.
MIN_CHUNK_VERTICES = 100


def chunk(xs, ys, levels, min_vertices=MIN_CHUNK_VERTICES):
    """One (level, seq, xs, ys) per non-empty level; seq ascending within each.

    Below `min_vertices` the whole geometry is emitted as a single level-0 chunk. This is
    the common case, not an edge case: real building footprints have a median of 10 vertices
    and road segments a median of 4, so chunking would inflate rows 1.76x and add a seq index
    for no measurable compression gain (RESULTS §20).
    """
    xs = np.asarray(xs)
    ys = np.asarray(ys)
    levels = np.asarray(levels)
    if len(xs) <= min_vertices:
        seq = np.arange(len(xs), dtype=np.int32)
        return [(0, seq, xs, ys)]
    out = []
    for L in np.unique(levels):
        seq = np.flatnonzero(levels == L).astype(np.int32)
        out.append((int(L), seq, xs[seq], ys[seq]))
    return out


def reconstruct(chunks, max_level):
    """Merge levels 0..max_level and restore ring order."""
    parts = [(s, x, y) for L, s, x, y in chunks if L <= max_level]
    if not parts:
        return np.empty(0), np.empty(0)
    seq = np.concatenate([p[0] for p in parts])
    xs = np.concatenate([p[1] for p in parts])
    ys = np.concatenate([p[2] for p in parts])
    o = np.argsort(seq, kind="stable")
    return xs[o], ys[o]
