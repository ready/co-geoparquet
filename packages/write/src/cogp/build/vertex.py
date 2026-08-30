"""Write a chunked geometry artifact: one row per (feature, part, vertex level).

Sorted by (lod_level, hilbert(centroid)) - the same layout as the point pipeline, so the
manifest, layers and budget arithmetic carry over unchanged.

Shaped by the geoparquet-tiling research repo's docs/RESULTS.md §20: real footprints have a median of 10 vertices and road
segments 4, and below ~100 vertices chunking costs +10.8% for no compression gain. So
storing a feature whole as a single level-0 chunk is the COMMON path, and vertex chunking
is reserved for the long tail (coastlines, admin boundaries). Features below the threshold
skip the Douglas-Peucker pass entirely, which is also most of the build's speed.
"""
import os

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER, xy_to_hilbert
from ..manifest.format import _DILATED_FIELDS, Manifest, write_manifest
from ..core.simplify import vertex_errors
from ..lod.vertex import MIN_CHUNK_VERTICES, chunk, vertex_levels
from ..io.writer import column_spans, make_layer

_ENC = {"seq": "DELTA_BINARY_PACKED"}


def _leaf(md, name):
    """Column index of a list column's leaf.

    `md.schema.names` is unusable here: pyarrow names every list leaf `element`, so two
    list columns collide. The dotted path lives on the column-chunk metadata instead.
    """
    paths = [md.row_group(0).column(i).path_in_schema for i in range(md.num_columns)]
    for i, path in enumerate(paths):
        if path == name or path.startswith(name + "."):
            return i
    raise KeyError(f"no leaf column for {name!r} in {paths}")


def _feature_rows(features, tolerances, min_vertices):
    """Emit one row per (feature, vertex level).

    The Hilbert index is computed for ALL centroids in a single vectorised call. Calling
    xy_to_hilbert once per feature on a 1-element array costs 260 us - the order-31 loop is
    ~310 numpy operations, and on one element every one of them is pure dispatch overhead.
    That single mistake was ~100% of the build time (the geoparquet-tiling research repo's
    docs/RESULTS.md §22); batching it is
    ~1,970x faster.
    """
    # Pass 1 keeps only three ints per feature - centroid and extent - never a second copy
    # of the geometry. An earlier version cached (feature, xs, ys) for every feature so it
    # could batch the Hilbert call; that held the coordinates twice and pushed peak RSS from
    # 1,209 to 2,272 B/feature, projecting 36.7 GB for California on a 36 GB machine
    # (the geoparquet-tiling research repo's docs/RESULTS.md §23). Two cheap passes cost
    # less than one expensive cache.
    n_feat = len(features)
    cx = np.empty(n_feat, dtype=np.int64)
    cy = np.empty(n_feat, dtype=np.int64)
    ext = np.empty(n_feat, dtype=np.int64)
    keep = np.zeros(n_feat, dtype=bool)
    for i, f in enumerate(features):
        xs, ys = f["xs"], f["ys"]
        if len(xs) < 2:
            continue
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        cx[i] = (x0 + x1) // 2
        cy[i] = (y0 + y1) // 2
        ext[i] = max(x1 - x0, y1 - y0)
        keep[i] = True

    if not keep.any():
        return
    hs = np.zeros(n_feat, dtype=np.int64)
    hs[keep] = xy_to_hilbert(cx[keep], cy[keep])

    # Pass 2 re-reads the features and emits rows; nothing from pass 1 is retained but
    # three small arrays.
    for i, f in enumerate(features):
        if not keep[i]:
            continue
        xs = np.asarray(f["xs"], dtype=np.int32)
        ys = np.asarray(f["ys"], dtype=np.int32)
        h, extent = int(hs[i]), int(ext[i])
        n = len(xs)
        flv = int(f.get("importance_level", 0))
        if n <= min_vertices:
            # the common path: no DP pass, no seq inflation, one row
            chunks = [(0, np.arange(n, dtype=np.int32), xs, ys)]
        else:
            lv = vertex_levels(vertex_errors(xs, ys), tolerances)
            chunks = chunk(xs, ys, lv, min_vertices=min_vertices)

        for L, seq, vx, vy in chunks:
            yield {"feature_id": int(f["id"]), "part": int(f.get("part", 0)),
                   "lod_level": max(int(L), flv),
                   "seq": seq, "xs": vx, "ys": vy,
                   "_h": int(h), "_ext": extent}


def build_geometry(features, out_parquet, out_manifest, tolerances,
                   n_feature_levels, target_bytes=262_144,
                   min_vertices=MIN_CHUNK_VERTICES, oversize_span=2**31 // 64):
    rows = list(_feature_rows(features, tolerances, min_vertices))
    if not rows:
        raise ValueError("no renderable features")

    lv = np.array([r["lod_level"] for r in rows], dtype=np.uint8)
    hh = np.array([r["_h"] for r in rows], dtype=np.int64)
    ext = np.array([r["_ext"] for r in rows], dtype=np.int64)

    # A feature spanning much of the view is needed by every viewport it touches, and
    # Hilbert ordering by centroid cannot place it usefully. Force it to level 0.
    lv[ext > oversize_span] = 0

    order = np.lexsort((hh, lv))
    rows = [rows[i] for i in order]
    lv, hh, ext = lv[order], hh[order], ext[order]

    table = pa.table({
        "feature_id": pa.array([r["feature_id"] for r in rows], pa.int64()),
        "part": pa.array([r["part"] for r in rows], pa.int32()),
        "lod_level": pa.array(lv),
        "seq": pa.array([r["seq"] for r in rows], pa.list_(pa.int32())),
        "xs": pa.array([r["xs"] for r in rows], pa.list_(pa.int32())),
        "ys": pa.array([r["ys"] for r in rows], pa.list_(pa.int32())),
    })

    # row groups sized by BYTES, not rows: a point is 8 B but a polygon chunk is 0.1-20 KB
    est = np.array([12 * (len(r["seq"]) + 1) for r in rows], dtype=np.int64)
    plan, start, acc = [], 0, 0
    for i in range(len(rows)):
        if i > start and (lv[i] != lv[start] or acc + est[i] > target_bytes):
            plan.append((int(lv[start]), start, i))
            start, acc = i, 0
        acc += int(est[i])
    plan.append((int(lv[start]), start, len(rows)))

    with pq.ParquetWriter(out_parquet, table.schema, compression="zstd",
                          use_dictionary=False, data_page_version="2.0",
                          column_encoding=_ENC) as w:
        for _, lo, hi in plan:
            w.write_table(table.slice(lo, hi - lo), row_group_size=hi - lo)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(plan), (
        f"writer emitted {md.num_row_groups} row groups, plan had {len(plan)}")
    xi, yi = _leaf(md, "xs"), _leaf(md, "ys")

    n_layers = int(lv.max()) + 1
    layers = []
    for L in range(n_layers):
        idxs = [i for i, (l, _, _) in enumerate(plan) if l == L]
        if not idxs:
            continue
        starts, rs, spans, rc, mx = [], [], [], [], []
        for i in idxs:
            _, lo, hi = plan[i]
            starts.append(int(hh[lo]))
            rs.append(lo)
            spans.append(column_spans(md, i, xi, yi))
            rc.append(hi - lo)
            mx.append(int(ext[lo:hi].max()))
        starts.append(int(hh[plan[idxs[-1]][2] - 1]) + 1)
        layers.append(make_layer(starts, rs, spans, rc, max_extent=mx))

    header = {"kind": "geometry", "version": "0.1", "order": ORDER,
              "tolerances": list(tolerances),
              "feature_levels": n_feature_levels, "rows": len(rows),
              "features": len(features), "min_vertices": min_vertices,
              "parquet": os.path.basename(out_parquet)}
    mb = write_manifest(Manifest(header=header, layers=layers), out_manifest,
                        fields=_DILATED_FIELDS)

    vtx = int(sum(len(r["seq"]) for r in rows))
    geom = sum(md.row_group(i).column(c).total_compressed_size
               for i in range(md.num_row_groups) for c in (xi, yi))
    whole = int(sum(1 for r in rows if len(r["seq"]) <= min_vertices))
    return {"rows": len(rows), "features": len(features), "vertices": vtx,
            "chunked_features": len(rows) - whole,
            "layers": len(layers), "row_groups": md.num_row_groups,
            "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": mb,
            "geom_bytes_per_vertex": geom / max(1, vtx)}
