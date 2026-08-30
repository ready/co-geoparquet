"""Write the published Parquet in layout A, plus its manifest.

Pyramid-major: ORDER BY (lod_level, hilbert). The file is one block per LOD level;
each level is a manifest layer, Hilbert-sorted, so hilbert_start is monotone.

A cell-major layout B was measured and rejected - it cost 12% more storage, a 6x
larger manifest, and 4x the bytes over a session (docs/RESULTS.md §7 in the
geoparquet-tiling repo). It is not implemented here.
"""
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER
from ..core.quantize import xy_to_lonlat
from ..io.writer import (GEOARROW_WRITE_OPTS, NULL_LEVEL, WRITE_OPTS,
                          column_spans, geo_metadata, make_layer)
from ..lod.density import LAYER_TARGETS, assign_lod_levels
from ..manifest.format import _BASE_FIELDS, Manifest, write_manifest


def _chunk_bounds(lo, hi, size):
    return [(s, min(s + size, hi)) for s in range(lo, hi, size)]


def _row_group_plan_a(level_sorted, n_good, row_group_size):
    """Uniform row groups, but never straddling a level boundary."""
    n_layers = int(level_sorted[:n_good].max()) + 1
    edges = np.searchsorted(level_sorted[:n_good], np.arange(n_layers + 1))
    plan = []
    for L in range(n_layers):
        for lo, hi in _chunk_bounds(int(edges[L]), int(edges[L + 1]), row_group_size):
            plan.append((L, lo, hi))
    return plan, n_layers


def build(ingested_path, out_parquet, out_manifest,
          row_group_size=10_000, targets=None, alpha=0.6, compact=True):
    targets = LAYER_TARGETS if targets is None else targets
    table = pq.read_table(ingested_path)
    h = table.column("hilbert").to_numpy()
    x = table.column("x").to_numpy()
    y = table.column("y").to_numpy()

    good = h >= 0
    level = np.full(len(h), NULL_LEVEL, dtype=np.uint8)
    level[good] = assign_lod_levels(x[good], y[good], targets=targets, alpha=alpha)

    order = np.lexsort((h, level))
    order = np.concatenate([order[level[order] != NULL_LEVEL],
                            order[level[order] == NULL_LEVEL]])

    table = table.drop_columns(["hilbert"])
    table = table.append_column("lod_level", pa.array(level))
    table = table.take(pa.array(order))

    h_sorted = h[order]
    level_sorted = level[order]
    n_good = int(good.sum())

    plan, n_layers = _row_group_plan_a(level_sorted, n_good, row_group_size)
    # Null-geometry rows: their own row groups at the tail, in no manifest layer.
    tail = [(NULL_LEVEL, lo, hi)
            for lo, hi in _chunk_bounds(n_good, len(h_sorted), row_group_size)]

    if compact:
        write_table, write_opts = table, WRITE_OPTS
    else:
        # GeoArrow native point encoding: struct<x: double, y: double>, de-quantized
        # back to lon/lat because GeoParquet 1.1 mandates float64 coordinates.
        xs = table.column("x").to_numpy()
        ys = table.column("y").to_numpy()
        lon_a, lat_a = xy_to_lonlat(xs, ys)
        geom = pa.StructArray.from_arrays(
            [pa.array(lon_a, pa.float64()), pa.array(lat_a, pa.float64())],
            names=["x", "y"])
        write_table = table.drop_columns(["x", "y"]).append_column("geometry", geom)
        bbox = [float(lon_a.min()), float(lat_a.min()),
                float(lon_a.max()), float(lat_a.max())]
        write_table = write_table.replace_schema_metadata(
            {"geo": json.dumps(geo_metadata(bbox))})
        write_opts = GEOARROW_WRITE_OPTS

    with pq.ParquetWriter(out_parquet, write_table.schema, **write_opts) as writer:
        for _, lo, hi in plan + tail:
            writer.write_table(write_table.slice(lo, hi - lo), row_group_size=row_group_size)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(plan) + len(tail), (
        f"writer emitted {md.num_row_groups} row groups, plan had {len(plan) + len(tail)}")
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")

    per_layer = {L: [] for L in range(n_layers)}
    for rg_idx, (L, lo, hi) in enumerate(plan):
        per_layer[L].append((rg_idx, lo, hi))

    layers = []
    for L in range(n_layers):
        entries = per_layer[L]
        if not entries:          # a target ladder can skip a level entirely
            continue
        starts, rs, spans, rc = [], [], [], []
        for rg_idx, lo, hi in entries:
            starts.append(int(h_sorted[lo]))
            rs.append(lo)
            spans.append(column_spans(md, rg_idx, xi, yi))
            rc.append(hi - lo)
        starts.append(int(h_sorted[entries[-1][2] - 1]) + 1)
        layers.append(make_layer(starts, rs, spans, rc))

    header = {
        "version": "0.1", "order": ORDER, "row_group_size": row_group_size,
        "alpha": alpha, "targets": list(targets), "rows": int(len(h)),
        "renderable_rows": n_good,
        "parquet": os.path.basename(out_parquet),
        "encoding": "compact" if compact else "geoarrow",
    }
    manifest_bytes = write_manifest(Manifest(header=header, layers=layers),
                                    out_manifest, fields=_BASE_FIELDS)

    geom_bytes = sum(md.row_group(i).column(c).total_compressed_size
                     for i in range(md.num_row_groups) for c in (xi, yi))
    return {
        "rows": int(len(h)), "null_geom_rows": int((~good).sum()), "layers": len(layers),
        "row_groups": md.num_row_groups, "parquet_bytes": os.path.getsize(out_parquet),
        "manifest_bytes": manifest_bytes,
        "geom_bytes_per_point": geom_bytes / max(1, n_good),
    }
