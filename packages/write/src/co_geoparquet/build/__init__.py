"""Artifact writers, one per row grain.

    feature  one row per feature                       LOD selects which features appear
    vertex   one row per (feature, part, vertex level) LOD also decimates vertices
    stream   feature-grain, bounded memory             never materialises the sorted table

Layout A only: rows are ordered (lod_level, hilbert), so the file is one block per
LOD level and each level is a manifest layer with monotone hilbert_start.
"""
