"""Write the published Parquet in layout A, plus its manifest.

Pyramid-major: ORDER BY (lod_level, hilbert). The file is one block per LOD level;
each level is a manifest layer, Hilbert-sorted, so hilbert_start is monotone.

A cell-major layout B was measured and rejected - it cost 12% more storage, a 6x
larger manifest, and 4x the bytes over a session (docs/RESULTS.md §7 in the
geoparquet-tiling repo). It is not implemented here.
"""
import json
import os

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER
from ..core.quantize import xy_to_lonlat
from ..io.writer import (GEOARROW_WRITE_OPTS, LOD_COLUMN, NULL_LEVEL,
                          check_lod_column_free, column_span_single, column_spans,
                          attribute_schema, attribute_span,
                          eligible_attribute_columns, footer_free_header,
                          geo_metadata, make_layer, resolve_leaf_index)
from ..lod.density import LAYER_TARGETS, assign_lod_levels
from ..manifest.format import (_FIELDS_02, Manifest, attr_field_names,
                                write_manifest)

# Same shape as GEOARROW_WRITE_OPTS but with no column_encoding entry: WKB's
# `geometry` column is a flat binary leaf, not a nested struct with `.x`/`.y`
# children, so BYTE_STREAM_SPLIT (which only applies to fixed-width numeric
# leaves) has nothing to attach to here.
WKB_WRITE_OPTS = dict(compression="zstd", use_dictionary=False, data_page_version="2.0")

_VALID_ENCODINGS = ("geoarrow", "wkb")


def _resolve_coord_columns(table):
    """(x_col, y_col, hilbert_col) names actually present in `ingested_path`.

    `FeaturePipeline._quantize_and_index` (pipeline.py) now writes these under
    the reserved `__cogp_x`/`__cogp_y`/`__cogp_hilbert` names, so they can never
    collide with a passthrough attribute column also named `x`/`y` (the bug this
    was added to fix). But `build()` is also a low-level primitive called
    directly with a pre-quantized `x`/`y`/`hilbert` Parquet file that predates
    this rename (see the geoparquet-tiling repo's migration-parity test) - so
    both names are accepted here, preferring the reserved ones when present.
    """
    if "__cogp_hilbert" in table.column_names:
        return "__cogp_x", "__cogp_y", "__cogp_hilbert"
    return "x", "y", "hilbert"


def _exact_coord_columns(table):
    """(lon_col, lat_col) if the ingested file carries source coordinates, else None.

    `FeaturePipeline` writes these; a caller invoking `build()` directly with its own
    pre-quantized x/y/hilbert file does not, and must still work. When they are absent the
    writer falls back to de-quantizing the grid, which is lossy at 18.7mm -- correct for
    that legacy contract, since the exact values no longer exist by then, but never the
    path taken for a pipeline-produced artifact.
    """
    names = table.column_names
    if "__cogp_lon" in names and "__cogp_lat" in names:
        return "__cogp_lon", "__cogp_lat"
    return None


# 32-bit-offset types and their 64-bit counterparts. Any single array of these
# is capped at 2GB, which a whole-file attribute column can exceed; see the
# widening cast in build() below.
_WIDE_OFFSETS = {
    pa.string(): pa.large_string(),
    pa.binary(): pa.large_binary(),
}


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
          row_group_size=10_000, targets=None, alpha=0.6, encoding="geoarrow",
          lod_column=False, attribute_offsets=None):
    """Writes GeoParquet.

    `encoding="geoarrow"` (default) writes a GeoArrow-native `geometry`
    struct<x: double, y: double> column. `encoding="wkb"` writes a single
    binary `geometry` column instead - both are valid GeoParquet 1.1, chosen
    for whichever downstream reader needs it (see `co_geoparquet.build`'s docstring).

    `lod_column=False` (the default) leaves the per-row `lod_level` column OUT
    of the output: the manifest's layer index is the level and its geometry span
    excludes the column, so no reader of this format reads it (see
    `pipeline.BuildConfig`). The level still decides the sort order and the row
    group boundaries below - it is computed here either way, only the emitted
    column is conditional.

    `ingested_path` carries `__cogp_x`/`__cogp_y`/`__cogp_hilbert`, the reserved
    names `pipeline.py`'s `FeaturePipeline._quantize_and_index` writes so they
    can never collide with a passthrough attribute column - or, for backward
    compatibility with this function's pre-existing low-level contract (a
    caller supplying its own pre-quantized `x`/`y`/`hilbert` file directly,
    without going through FeaturePipeline), the bare names. See
    `_resolve_coord_columns`.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")

    targets = LAYER_TARGETS if targets is None else targets
    table = pq.read_table(ingested_path)
    check_lod_column_free(table.column_names, lod_column)
    xcol, ycol, hcol = _resolve_coord_columns(table)
    h = table.column(hcol).to_numpy()
    x = table.column(xcol).to_numpy()
    y = table.column(ycol).to_numpy()

    good = h >= 0
    level = np.full(len(h), NULL_LEVEL, dtype=np.uint8)
    level[good] = assign_lod_levels(x[good], y[good], targets=targets, alpha=alpha)

    order = np.lexsort((h, level))
    order = np.concatenate([order[level[order] != NULL_LEVEL],
                            order[level[order] == NULL_LEVEL]])

    table = table.drop_columns([hcol])
    if lod_column:
        table = table.append_column(LOD_COLUMN, pa.array(level))

    h_sorted = h[order]
    level_sorted = level[order]
    n_good = int(good.sum())

    plan, n_layers = _row_group_plan_a(level_sorted, n_good, row_group_size)
    # Null-geometry rows: their own row groups at the tail, in no manifest layer.
    tail = [(NULL_LEVEL, lo, hi)
            for lo, hi in _chunk_bounds(n_good, len(h_sorted), row_group_size)]

    # Reorder in row-group-aligned chunks instead of one whole-table take().
    #
    # `string`/`binary` carry int32 offsets, so no single such array can hold
    # more than 2GB. A 125M-row Overture points build hit exactly that in
    # memory - ArrowInvalid: offset overflow - while the streaming path, which
    # never holds the whole table, succeeded on the same input.
    #
    # Chunking the OUTPUT is not enough on its own: `take` concatenates the
    # source chunks into one array before selecting, so the ceiling applies to
    # the input regardless of how few indices are requested. The offending
    # columns are therefore widened to their 64-bit-offset variants for the
    # take, and each gathered chunk is cast straight back, so the written
    # schema is unchanged. Only offsets are rewritten by the widening cast -
    # the values buffer is shared - so this costs 4 bytes per row, not a copy
    # of the text.
    #
    # The boundaries deliberately match `plan + tail`, so every slice the
    # writer takes below lands on one contiguous chunk, exactly the shape a
    # whole-table take produced. That is what keeps the emitted pages
    # byte-identical to the code this replaces; test_feature_take_chunking.py
    # pins both the byte-for-byte shape and the row order.
    # combine_chunks() before the loop is load-bearing, not tidying: `take` on a
    # CHUNKED column concatenates every source chunk before selecting, so taking
    # per row group against a freshly-read (many-chunk) table re-concatenates the
    # whole column once per row group. Measured at 2M rows / 40 chunks that is 94x
    # slower per take, and a 125M-row build makes ~12,500 of them. Combining once
    # is safe only AFTER widening, which is the other reason the widen comes first:
    # a single narrow `string` array is exactly what cannot hold the whole column.
    narrow_schema = table.schema
    wide_schema = pa.schema([f.with_type(_WIDE_OFFSETS[f.type])
                             if f.type in _WIDE_OFFSETS else f
                             for f in narrow_schema])
    idx = pa.array(order)
    bounds = [(lo, hi) for _, lo, hi in plan + tail]
    if wide_schema != narrow_schema:
        wide = table.cast(wide_schema).combine_chunks()
        table = pa.concat_tables(
            [wide.take(idx.slice(lo, hi - lo)).cast(narrow_schema)
             for lo, hi in bounds])
        del wide
    else:
        # No 32-bit-offset column here, so combining cannot overflow.
        flat = table.combine_chunks()
        table = pa.concat_tables(
            [flat.take(idx.slice(lo, hi - lo)) for lo, hi in bounds])
        del flat

    # GeoParquet 1.1 mandates float64 coordinates for either output encoding. Emit the
    # SOURCE values when the pipeline carried them through, so the artifact is bit-faithful
    # to its input; de-quantizing the grid is the fallback for the legacy direct-call
    # contract only (see `_exact_coord_columns`).
    exact = _exact_coord_columns(table)
    if exact is not None:
        lon_a = table.column(exact[0]).to_numpy()
        lat_a = table.column(exact[1]).to_numpy()
    else:
        lon_a, lat_a = xy_to_lonlat(table.column(xcol).to_numpy(),
                                    table.column(ycol).to_numpy())
    # Unrenderable rows carry non-finite coordinates; they must not poison the bbox.
    finite = np.isfinite(lon_a) & np.isfinite(lat_a)
    if finite.any():
        bbox = [float(lon_a[finite].min()), float(lat_a[finite].min()),
                float(lon_a[finite].max()), float(lat_a[finite].max())]
    else:
        bbox = [0.0, 0.0, 0.0, 0.0]
    drop = [xcol, ycol] + (list(exact) if exact is not None else [])
    attrs_table = table.drop_columns(drop)

    if encoding == "geoarrow":
        # GeoArrow native point encoding: struct<x: double, y: double>.
        geom = pa.StructArray.from_arrays(
            [pa.array(lon_a, pa.float64()), pa.array(lat_a, pa.float64())],
            names=["x", "y"])
        write_table = attrs_table.append_column("geometry", geom)
        write_table = write_table.replace_schema_metadata(
            {"geo": json.dumps(geo_metadata(bbox))})
        write_opts = GEOARROW_WRITE_OPTS
    else:
        # WKB point encoding: build the same struct, then let geoarrow-pyarrow
        # serialise it to a flat binary `geometry` column.
        point_struct = pa.StructArray.from_arrays(
            [pa.array(lon_a, pa.float64()), pa.array(lat_a, pa.float64())],
            names=["x", "y"])
        native = ga.point().wrap_array(point_struct)
        wkb_arr = ga.as_wkb(native)
        wkb_storage = wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr
        write_table = attrs_table.append_column("geometry", wkb_storage)
        write_table = write_table.replace_schema_metadata(
            {"geo": json.dumps(geo_metadata(bbox, encoding="WKB"))})
        write_opts = WKB_WRITE_OPTS

    with pq.ParquetWriter(out_parquet, write_table.schema, **write_opts) as writer:
        for _, lo, hi in plan + tail:
            writer.write_table(write_table.slice(lo, hi - lo), row_group_size=row_group_size)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(plan) + len(tail), (
        f"writer emitted {md.num_row_groups} row groups, plan had {len(plan) + len(tail)}")

    # Resolved by the geometry column's full dotted leaf path (e.g. "geometry.x"),
    # NOT `md.schema.names.index("x")` - that list drops the parent struct name,
    # so a passthrough attribute column also named "x" would silently shadow the
    # real coordinate leaf instead of failing loudly. See resolve_leaf_index.
    if encoding == "geoarrow":
        xi = resolve_leaf_index(md, "geometry.x")
        yi = resolve_leaf_index(md, "geometry.y")
    else:
        gi = resolve_leaf_index(md, "geometry")

    # Addressed attribute columns, resolved from the WRITTEN file -- same rule as the
    # geometry pipelines in build/vertex.py.
    attr_names = eligible_attribute_columns(
        pq.ParquetFile(out_parquet).schema_arrow, geometry_column="geometry",
        requested=None if attribute_offsets is None else list(attribute_offsets))
    attr_indices = [resolve_leaf_index(md, n) for n in attr_names]

    per_layer = {L: [] for L in range(n_layers)}
    for rg_idx, (L, lo, hi) in enumerate(plan):
        per_layer[L].append((rg_idx, lo, hi))

    layers = []
    for L in range(n_layers):
        entries = per_layer[L]
        if not entries:          # a target ladder can skip a level entirely
            continue
        starts, rs, spans, rc = [], [], [], []
        attr_spans = [[] for _ in attr_indices]
        for rg_idx, lo, hi in entries:
            starts.append(int(h_sorted[lo]))
            rs.append(lo)
            if encoding == "geoarrow":
                spans.append(column_spans(md, rg_idx, xi, yi))
            else:
                spans.append(column_span_single(md, rg_idx, gi))
            for k, ci in enumerate(attr_indices):
                attr_spans[k].append(attribute_span(md, rg_idx, ci))
            rc.append(hi - lo)
        starts.append(int(h_sorted[entries[-1][2] - 1]) + 1)
        layers.append(make_layer(starts, rs, spans=spans, row_counts=rc,
                                  attribute_spans=attr_spans))

    header = {
        "version": "0.2", "order": ORDER, "row_group_size": row_group_size,
        "alpha": alpha, "targets": list(targets), "rows": int(len(h)),
        "renderable_rows": n_good,
        "parquet": os.path.basename(out_parquet),
        "encoding": encoding,
        # Only when the column is actually there: absent means absent, never `false`,
        # the same convention `streaming` follows.
        **({"lod_column": True} if lod_column else {}),
        # Absent when nothing is addressed, the same convention `lod_column` follows.
        **({"attributes": [{"name": n, "parquet_schema": attribute_schema(out_parquet, n)}
                           for n in attr_names]} if attr_names else {}),
        # The point pipeline only ever writes points, so `geometry_types` is a
        # constant here - but it is written all the same, because a reader that
        # gets the geometry family from the header must not have to special-case
        # its absence on point artifacts.
        **footer_free_header(out_parquet, bbox, ["Point"],
                             write_opts["compression"]),
    }
    manifest_bytes = write_manifest(
        Manifest(header=header, layers=layers), out_manifest,
        fields=_FIELDS_02 + attr_field_names(len(attr_names)))

    if encoding == "geoarrow":
        geom_bytes = sum(md.row_group(i).column(c).total_compressed_size
                         for i in range(md.num_row_groups) for c in (xi, yi))
    else:
        geom_bytes = sum(md.row_group(i).column(gi).total_compressed_size
                         for i in range(md.num_row_groups))
    return {
        "rows": int(len(h)), "null_geom_rows": int((~good).sum()), "layers": len(layers),
        "row_groups": md.num_row_groups, "parquet_bytes": os.path.getsize(out_parquet),
        "manifest_bytes": manifest_bytes,
        "geom_bytes_per_point": geom_bytes / max(1, n_good),
    }
