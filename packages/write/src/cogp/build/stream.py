"""Streaming build: bound peak memory by never materialising the sorted table.

`cogp.build.feature.build` holds the whole table twice - `pq.read_table` plus the copy `take()`
makes - so peak RSS is ~2x the table plus the permutation. Measured at 10.9 GB for a 10M-row
California build (the geoparquet-tiling research repo's docs/RESULTS.md §15), and that is
with 28 attribute columns; the same
approach cannot carry attributes at 125M.

Here DuckDB does the ORDER BY with its spilling external sort under an explicit
`memory_limit`, and the sorted rows are streamed out as Arrow batches. pyarrow still writes
the file, because DuckDB's Parquet writer does not emit DELTA_BINARY_PACKED and that encoding
is worth 5.26 -> 3.40 B/point (§3), and because the manifest needs byte offsets from our own
writer.

LOD assignment still runs in numpy over coordinates only - x, y and hilbert, 16 B/row rather
than the full row. That is O(N) but on a small constant; making it O(1) needs the histogram
approach in the streaming design note and is not done here.
"""
import os

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER
from ..io.writer import NULL_LEVEL, WRITE_OPTS, column_spans, make_layer
from ..lod.density import LAYER_TARGETS, assign_lod_levels
from ..manifest.format import _BASE_FIELDS, Manifest, write_manifest


def _lod_sidecar(ingested_path, side_path, targets, alpha):
    """Pass 1: read coordinates only, assign levels, write a positional sidecar.

    The sidecar has exactly one row per source row, in source order, so it can be paired
    back with POSITIONAL JOIN without inventing a key.
    """
    t = pq.read_table(ingested_path, columns=["__cogp_x", "__cogp_y", "__cogp_hilbert"])
    h = t.column("__cogp_hilbert").to_numpy()
    x = t.column("__cogp_x").to_numpy()
    y = t.column("__cogp_y").to_numpy()
    good = h >= 0
    level = np.full(len(h), NULL_LEVEL, dtype=np.uint8)
    level[good] = assign_lod_levels(x[good], y[good], targets=targets, alpha=alpha)
    pq.write_table(pa.table({"lod_level": pa.array(level)}), side_path, compression="zstd")
    return int(good.sum()), int((~good).sum()), int(level[good].max()) + 1


def build_streaming(ingested_path, out_parquet, out_manifest,
                    targets=None, alpha=0.6, row_group_size=10_000,
                    memory_limit="8GB", threads=10, batch_rows=200_000,
                    spill_dir=None):
    targets = LAYER_TARGETS if targets is None else targets
    side = str(out_parquet) + ".lod.tmp"
    n_good, n_null, n_layers = _lod_sidecar(ingested_path, side, targets, alpha)

    con = duckdb.connect()
    con.execute(f"SET threads={threads}; SET memory_limit='{memory_limit}';")
    con.execute("SET preserve_insertion_order=true;")
    if spill_dir:
        con.execute(f"SET temp_directory='{spill_dir}';")

    src = str(ingested_path).replace("'", "''")
    sd = side.replace("'", "''")
    # `ingested_path` carries the reserved __cogp_x/__cogp_y/__cogp_hilbert names
    # (see pipeline.py), but this path's own published output schema is the
    # quantized int32 x/y pair, unchanged from before that rename - so alias them
    # straight back to their public names here rather than leaking the reserved
    # ones into the artifact this function writes.
    #
    # NOTE: unlike build/feature.py's GeoArrow/WKB output, x/y are not dropped
    # before writing here - they ARE this path's geometry encoding. If the source
    # GeoParquet also has a passthrough attribute literally named "x" or "y", that
    # still collides with this alias, exactly as it always would have; fixing
    # that would mean changing this path's published column contract, which is
    # out of scope here.
    #
    # NULL_LEVEL rows sort last, which puts null geometry in a tail the manifest ignores.
    reader = con.execute(f"""
        SELECT s.* EXCLUDE (__cogp_x, __cogp_y, __cogp_hilbert),
               s.__cogp_x AS x, s.__cogp_y AS y,
               l.lod_level AS lod_level, s.__cogp_hilbert AS _h
        FROM read_parquet('{src}') s
        POSITIONAL JOIN read_parquet('{sd}') l
        ORDER BY l.lod_level, s.__cogp_hilbert
    """).fetch_record_batch(batch_rows)  # noqa: DeprecationWarning kept for duckdb 1.5 compat

    schema = None
    writer = None
    groups = []          # (level, first_hilbert, last_hilbert, row_start, row_count)
    buf, buf_rows, written = [], 0, 0

    def flush(chunk):
        nonlocal written
        lv = chunk.column("lod_level").to_numpy(zero_copy_only=False)
        hh = chunk.column("_h").to_numpy(zero_copy_only=False)
        out = chunk.drop_columns(["_h"])
        writer.write_table(out, row_group_size=len(out))
        groups.append((int(lv[0]), int(hh[0]), int(hh[-1]), written, len(out)))
        written += len(out)

    for batch in reader:
        tb = pa.Table.from_batches([batch])
        if writer is None:
            schema = tb.drop_columns(["_h"]).schema
            writer = pq.ParquetWriter(out_parquet, schema, **WRITE_OPTS)
        buf.append(tb)
        buf_rows += tb.num_rows
        while buf_rows >= row_group_size:
            merged = pa.concat_tables(buf)
            # never let a row group straddle a level boundary
            lv = merged.column("lod_level").to_numpy(zero_copy_only=False)
            take = min(row_group_size, len(lv))
            edge = np.flatnonzero(lv[:take] != lv[0])
            if len(edge):
                take = int(edge[0])
            flush(merged.slice(0, take))
            rest = merged.slice(take)
            buf, buf_rows = ([rest], rest.num_rows) if rest.num_rows else ([], 0)
    if buf_rows:
        merged = pa.concat_tables(buf)
        while merged.num_rows:
            lv = merged.column("lod_level").to_numpy(zero_copy_only=False)
            take = min(row_group_size, len(lv))
            edge = np.flatnonzero(lv[:take] != lv[0])
            if len(edge):
                take = int(edge[0])
            flush(merged.slice(0, take))
            merged = merged.slice(take)
    writer.close()
    os.remove(side)

    md = pq.ParquetFile(out_parquet).metadata
    assert md.num_row_groups == len(groups), (
        f"writer emitted {md.num_row_groups} row groups, tracked {len(groups)}")
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")

    layers = []
    for L in range(n_layers):
        idxs = [i for i, g in enumerate(groups) if g[0] == L]
        if not idxs:
            continue
        starts, rs, spans, rc = [], [], [], []
        for i in idxs:
            _, h0, _h1, row_start, count = groups[i]
            starts.append(h0)
            rs.append(row_start)
            spans.append(column_spans(md, i, xi, yi))
            rc.append(count)
        # Sentinel bounds the last row group. It must be this layer's largest hilbert
        # plus one - NOT the next layer's first value, since layers restart at low
        # hilbert and that would invert the final range.
        starts.append(groups[idxs[-1]][2] + 1)
        layers.append(make_layer(starts, rs, spans, rc))

    header = {"version": "0.1", "order": ORDER, "row_group_size": row_group_size,
              "alpha": alpha, "targets": list(targets), "rows": written,
              "renderable_rows": n_good, "streaming": True,
              "parquet": os.path.basename(out_parquet)}
    mb = write_manifest(Manifest(header=header, layers=layers),
                        out_manifest, fields=_BASE_FIELDS)

    geom = sum(md.row_group(i).column(c).total_compressed_size
               for i in range(md.num_row_groups) for c in (xi, yi))
    return {"rows": written, "null_geom_rows": n_null, "layers": len(layers),
            "row_groups": md.num_row_groups,
            "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": mb,
            "geom_bytes_per_point": geom / max(1, n_good)}
