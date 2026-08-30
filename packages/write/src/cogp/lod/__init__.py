"""Level-of-detail assignment. Three strategies, one per data shape.

    density  points   nested quadtree grids with a sublinear per-cell quota
    feature  shapes   rank by area, or by class for networks
    vertex   shapes   split one feature's vertices into additive level-chunks
"""
