"""Streaming build: bound peak memory by never materialising the sorted table.

`co_geoparquet.build.feature.build` holds the whole table twice - `pq.read_table` plus the copy `take()`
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
import json
import os

import duckdb
import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER
from ..core.quantize import xy_to_lonlat
from ..io.sources import connect as _connect
from ..io.writer import (GEOARROW_WRITE_OPTS, LOD_COLUMN, NULL_LEVEL,
                          check_lod_column_free, column_span_single, column_spans,
                          attribute_header, attribute_span,
                          plan_attribute_columns, footer_free_header,
                          geo_metadata, make_layer, resolve_leaf_index)
from ..lod.density import assign_lod_levels, resolve_targets
from ..manifest.format import (_FIELDS_02, Manifest, attr_field_names,
                                write_manifest)

_VALID_ENCODINGS = ("geoarrow", "wkb")

#: The sort's own level column, hidden from the output the way `_h` (hilbert) is.
#: It is NOT called `lod_level` in the query, because a source column of that name
#: is a legal passthrough attribute when `lod_column=False` - aliasing the join's
#: level to the same name would give the projection two `lod_level` columns and
#: make every `chunk.column("lod_level")` below ambiguous.
_LEVEL = "_lv"

# Same shape as build/feature.py's WKB_WRITE_OPTS: a flat binary `geometry`
# leaf has no `.x`/`.y` children for DELTA_BINARY_PACKED/BYTE_STREAM_SPLIT to
# attach to, so this carries no column_encoding entry.
WKB_WRITE_OPTS = dict(compression="zstd", use_dictionary=False, data_page_version="2.0")


def _lod_sidecar(ingested_path, side_path, targets, alpha):
    """Pass 1: read coordinates only, assign levels, write a positional sidecar.

    The sidecar has exactly one row per source row, in source order, so it can be paired
    back with POSITIONAL JOIN without inventing a key.

    Also returns the de-quantized lon/lat bbox of the renderable (`good`) rows -
    cheap here since x/y are already loaded, and needed by both output
    branches' `geo` file metadata (GeoParquet 1.1 requires it) - computing it
    costs nothing extra neither branch wasn't already paying for loading x/y.
    """
    have_exact = {"__cogp_lon", "__cogp_lat"}.issubset(
        set(pq.ParquetFile(ingested_path).schema_arrow.names))
    cols = ["__cogp_x", "__cogp_y", "__cogp_hilbert"]
    if have_exact:
        cols += ["__cogp_lon", "__cogp_lat"]
    t = pq.read_table(ingested_path, columns=cols)
    h = t.column("__cogp_hilbert").to_numpy()
    x = t.column("__cogp_x").to_numpy()
    y = t.column("__cogp_y").to_numpy()
    good = h >= 0
    level = np.full(len(h), NULL_LEVEL, dtype=np.uint8)
    level[good] = assign_lod_levels(x[good], y[good], targets=targets, alpha=alpha)
    pq.write_table(pa.table({"lod_level": pa.array(level)}), side_path, compression="zstd")
    if good.any():
        # Bbox from the SOURCE coordinates when they are present, so it bounds what is
        # actually written rather than the grid the index was built on.
        if have_exact:
            lon = t.column("__cogp_lon").to_numpy()[good]
            lat = t.column("__cogp_lat").to_numpy()[good]
        else:
            lon, lat = xy_to_lonlat(x[good], y[good])
        bbox = [float(lon.min()), float(lat.min()), float(lon.max()), float(lat.max())]
    else:
        bbox = [0.0, 0.0, 0.0, 0.0]
    return int(good.sum()), int((~good).sum()), int(level[good].max()) + 1, bbox


def _chunk_lonlat(chunk):
    """A chunk's output coordinates, and the columns to drop once they are consumed.

    Prefers the source lon/lat the pipeline carries through (`__cogp_lon`/`__cogp_lat`,
    aliased to the hidden `_lon`/`_lat` by the sort query) over de-quantizing the int32
    grid, so the streaming path writes the same bytes as the in-memory one -- which now
    writes source coordinates. The de-quantize branch remains for a pre-quantized input
    that has no exact columns to offer.

    The grid and source coordinates ride through under the reserved `_x`/`_y`/`_lon`/`_lat`
    names -- not the bare `x`/`y`/`lon`/`lat` this used before -- because those bare names
    are exactly the kind of passthrough attribute a real input carries (the README's DuckDB
    lon/lat recipe keeps both), and aliasing onto a name already present in `s.*` gives the
    projection two fields of that name (`KeyError: 'Field "lon" exists 2 times in schema'`,
    or the `x`/`y` equivalent). See tests/test_stream_lonlat_passthrough.py.
    """
    names = chunk.column_names
    if "_lon" in names and "_lat" in names:
        return chunk.column("_lon").to_numpy(), chunk.column("_lat").to_numpy(), \
            ["_x", "_y", "_lon", "_lat"]
    return (*xy_to_lonlat(chunk.column("_x").to_numpy(), chunk.column("_y").to_numpy()),
            ["_x", "_y"])


def _to_wkb_table(chunk, bbox):
    """Convert a chunk's hidden `_x`/`_y` (quantized int32, aliased from the
    sort query - see `build_streaming`) columns to a flat binary WKB
    `geometry` column, dropping them - the same de-quantize-then-`ga.as_wkb`
    conversion `build/feature.py` does for points, applied per row group here
    instead of once over the whole table.
    """
    lon, lat, drop = _chunk_lonlat(chunk)
    point_struct = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    native = ga.point().wrap_array(point_struct)
    wkb_arr = ga.as_wkb(native)
    wkb_storage = wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr
    out = chunk.drop_columns(drop).append_column("geometry", wkb_storage)
    return out.replace_schema_metadata({"geo": json.dumps(geo_metadata(bbox, encoding="WKB"))})


def _to_geoarrow_table(chunk, bbox):
    """Convert a chunk's hidden `_x`/`_y` (quantized int32, aliased from the
    sort query - see `build_streaming`) columns to a GeoArrow-native
    `geometry` column - `struct<x: double, y: double>` - dropping them.

    The same de-quantize-then-struct conversion `build/feature.py` does for
    points (GeoParquet 1.1 mandates float64 coordinates), applied per row
    group here instead of once over the whole table, so the two paths write
    byte-identical output.
    """
    lon, lat, drop = _chunk_lonlat(chunk)
    geom = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    out = chunk.drop_columns(drop).append_column("geometry", geom)
    return out.replace_schema_metadata({"geo": json.dumps(geo_metadata(bbox))})


def build_streaming(ingested_path, out_parquet, out_manifest,
                    targets=None, alpha=0.6, row_group_size=10_000,
                    memory_limit="8GB", threads=10, batch_rows=200_000,
                    spill_dir=None, encoding="geoarrow", lod_column=False,
                    attribute_offsets=None):
    """Writes GeoParquet, streaming: a `geometry` column - GeoArrow-native
    `struct<x: double, y: double>` by default, or a flat binary WKB leaf when
    `encoding="wkb"` - plus `geo` file metadata, matching `build/feature.py`'s
    in-memory output byte-for-byte for the same input. Both branches de-quantize
    the int32 grid back to float64 lon/lat per row group rather than publishing
    the quantized grid directly, which is what this path used to do for
    `encoding="geoarrow"` - that quantized-grid output was never valid
    GeoParquet (no `geo` metadata, integer coordinates) and is not produced
    any more.

    `lod_column=False` (the default) keeps the per-row `lod_level` column out of
    the output, exactly as `build/feature.py` does - the ORDER BY still sorts on
    the level (it rides through the sort as `_lv`, a hidden column like `_h`), and
    row groups still never straddle one, so both paths stay byte-identical in
    either mode.
    """
    if encoding not in _VALID_ENCODINGS:
        raise ValueError(f"encoding must be one of {_VALID_ENCODINGS!r}, got {encoding!r}")

    check_lod_column_free(pq.ParquetFile(ingested_path).schema_arrow.names, lod_column)

    # Same derivation as build/feature.py, from the same number, so the streaming and
    # in-memory paths produce byte-identical output for the same input.
    n_rows = pq.ParquetFile(ingested_path).metadata.num_rows
    if n_rows == 0:
        # Checked here, not at the writer: the LOD sidecar reduces over the coordinate
        # arrays to find a bbox, so an empty input dies there first with numpy's
        # "zero-size array to reduction operation minimum", which says nothing about the
        # input. Same message the geometry streaming path gives.
        raise ValueError("no rows to write: the input stream was empty")
    targets = resolve_targets(targets, n_rows)
    side = str(out_parquet) + ".lod.tmp"
    n_good, n_null, n_layers, bbox = _lod_sidecar(ingested_path, side, targets, alpha)
    try:

        # The shared factory, not a local connection: it also sets
        # `enable_geoparquet_conversion=false`, which this function used to omit. That setting
        # is only unnecessary here because `pipeline.py` strips the `geo` metadata from the
        # staging file; a direct `build_streaming()` call on a real GeoParquet would hit exactly
        # the auto-conversion bug `io/sources.connect` was centralised to fix.
        con = _connect(threads=threads, memory_limit=memory_limit)
        if spill_dir:
            con.execute(f"SET temp_directory='{spill_dir}';")

        src = str(ingested_path).replace("'", "''")
        sd = side.replace("'", "''")
        # `ingested_path` carries the reserved __cogp_x/__cogp_y/__cogp_hilbert names
        # (see pipeline.py); alias them to the hidden `_x`/`_y` here so the per-chunk
        # `_to_geoarrow_table`/`_to_wkb_table` conversion below - the
        # same de-quantize-then-convert dance `build/feature.py` does once over the
        # whole table - can find them, rather than leaking the reserved ones into the
        # artifact this function writes. Both output branches consume and then drop
        # them; neither publishes the quantized grid any more.
        #
        # Aliased to the hidden `_x`/`_y` (not bare `x`/`y`), following the same convention as
        # the sort's own hidden columns (`_h`, `_lv`, `_pos` below): `x`/`y` are extremely common
        # passthrough attribute names (as are `lon`/`lat`, below), and a source column already
        # named `x` would otherwise collide with this alias - `s.* EXCLUDE (...)` only strips the
        # reserved `__cogp_*` names, so a user's own `x` rides through in `s.*` untouched and
        # would end up duplicated. See tests/test_stream_lonlat_passthrough.py (this bug, for
        # `lon`/`lat`/`x`/`y`) and tests/test_column_collision.py (the in-memory path's guard).
        #
        # NULL_LEVEL rows sort last, which puts null geometry in a tail the manifest ignores.
        #
        # The exact source coordinates ride through the sort alongside the grid values when the
        # ingested file carries them, so the per-chunk converter can emit them verbatim. They are
        # EXCLUDEd from `s.*` and re-aliased to the hidden `_lon`/`_lat`, exactly as x/y are
        # aliased to `_x`/`_y`, so they never reach the output as stray attribute columns and
        # never collide with a passthrough column of that name either.
        _has_exact = {"__cogp_lon", "__cogp_lat"}.issubset(
            set(pq.ParquetFile(ingested_path).schema_arrow.names))
        _excl = ("__cogp_x, __cogp_y, __cogp_hilbert, __cogp_lon, __cogp_lat"
                 if _has_exact else "__cogp_x, __cogp_y, __cogp_hilbert")
        _lonlat = ("\n               s.__cogp_lon AS _lon, s.__cogp_lat AS _lat,"
                   if _has_exact else "")

        # Trailing `_pos` tie-break: plain `ORDER BY (lod_level, hilbert)` gives no
        # stability guarantee for rows that share both - at production scale (~10M
        # points) two points quantize to the exact same 31-bit grid cell often
        # enough to matter (core/quantize.py: 18.7mm at the equator), and DuckDB
        # can then emit them in either order. `build/feature.py`'s in-memory path
        # sorts via `np.lexsort((h, level))`, which IS stable, so its ties fall
        # back to original file order - matched here by carrying `s`'s row_number()
        # position (the row's index in `ingested_path`, the exact array `np.lexsort`
        # is itself stable over) as a final sort key, then excluding it from the
        # output columns. See tests/test_stream_geoarrow_geoparquet.py's
        # TestPointStreamingIsByteIdenticalWithHilbertTies for the fixture that
        # exercises this (task 18).
        reader = con.execute(f"""
            SELECT s.* EXCLUDE ({_excl}, _pos),
                   s.__cogp_x AS _x, s.__cogp_y AS _y,{_lonlat}
                   l.lod_level AS _lv, s.__cogp_hilbert AS _h
            FROM (SELECT row_number() OVER () - 1 AS _pos, * FROM read_parquet('{src}')) s
            POSITIONAL JOIN read_parquet('{sd}') l
            ORDER BY l.lod_level, s.__cogp_hilbert, s._pos
        """).to_arrow_reader(batch_rows)  # not fetch_record_batch: deprecated in duckdb 1.5.5

        write_opts = GEOARROW_WRITE_OPTS if encoding == "geoarrow" else WKB_WRITE_OPTS
        _to_output_table = _to_geoarrow_table if encoding == "geoarrow" else _to_wkb_table

        schema = None
        writer = None
        groups = []          # (level, first_hilbert, last_hilbert, row_start, row_count)
        buf, buf_rows, written = [], 0, 0

        def _output_base(chunk):
            """One chunk with the hidden sort columns removed - and `_lv` restored as
            `lod_level` at the position `build/feature.py` appends it (after the
            coordinate columns `_to_output_table` then drops, so it lands immediately
            before `geometry`), when the caller asked for it."""
            out = chunk.drop_columns(["_h", _LEVEL])
            if lod_column:
                out = out.append_column(LOD_COLUMN, chunk.column(_LEVEL))
            return out

        def flush(chunk):
            nonlocal written
            lv = chunk.column(_LEVEL).to_numpy(zero_copy_only=False)
            hh = chunk.column("_h").to_numpy(zero_copy_only=False)
            out = _output_base(chunk)
            out = _to_output_table(out, bbox)
            writer.write_table(out, row_group_size=len(out))
            groups.append((int(lv[0]), int(hh[0]), int(hh[-1]), written, len(out)))
            written += len(out)

        for batch in reader:
            tb = pa.Table.from_batches([batch])
            if writer is None:
                schema = _to_output_table(_output_base(tb), bbox).schema
                writer = pq.ParquetWriter(out_parquet, schema, **write_opts)
            buf.append(tb)
            buf_rows += tb.num_rows
            while buf_rows >= row_group_size:
                merged = pa.concat_tables(buf)
                # never let a row group straddle a level boundary
                lv = merged.column(_LEVEL).to_numpy(zero_copy_only=False)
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
                lv = merged.column(_LEVEL).to_numpy(zero_copy_only=False)
                take = min(row_group_size, len(lv))
                edge = np.flatnonzero(lv[:take] != lv[0])
                if len(edge):
                    take = int(edge[0])
                flush(merged.slice(0, take))
                merged = merged.slice(take)
        if writer is None:
            # Same message the geometry streaming path gives. Without this the close below
            # raises `AttributeError: 'NoneType' object has no attribute 'close'`, which says
            # nothing about the input.
            raise ValueError("no rows to write: the input stream was empty")
        writer.close()

        md = pq.ParquetFile(out_parquet).metadata
        assert md.num_row_groups == len(groups), (
            f"writer emitted {md.num_row_groups} row groups, tracked {len(groups)}")
        # Resolved by the geometry column's full dotted leaf path (e.g. "geometry.x"),
        # NOT `md.schema.names.index("x")` - see build/feature.py's `resolve_leaf_index`
        # docstring for why that would silently prefer a passthrough attribute column
        # also named "x" over the real coordinate leaf.
        if encoding == "geoarrow":
            xi = resolve_leaf_index(md, "geometry.x")
            yi = resolve_leaf_index(md, "geometry.y")
        else:
            gi = resolve_leaf_index(md, "geometry")

        attr_names, attr_indices = plan_attribute_columns(out_parquet, md, attribute_offsets)

        layers = []
        for L in range(n_layers):
            idxs = [i for i, g in enumerate(groups) if g[0] == L]
            if not idxs:
                continue
            starts, rs, spans, rc = [], [], [], []
            attr_spans = [[] for _ in attr_indices]
            for i in idxs:
                _, h0, _h1, row_start, count = groups[i]
                starts.append(h0)
                rs.append(row_start)
                if encoding == "geoarrow":
                    spans.append(column_spans(md, i, xi, yi))
                else:
                    spans.append(column_span_single(md, i, gi))
                for k, ci in enumerate(attr_indices):
                    attr_spans[k].append(attribute_span(md, i, ci))
                rc.append(count)
            # Sentinel bounds the last row group. It must be this layer's largest hilbert
            # plus one - NOT the next layer's first value, since layers restart at low
            # hilbert and that would invert the final range.
            starts.append(groups[idxs[-1]][2] + 1)
            layers.append(make_layer(starts, rs, spans=spans, row_counts=rc,
                                      attribute_spans=attr_spans))

        # Every key build/feature.py writes plus `streaming: True` - including the
        # footer-free 0.2 keys, whose values are identical because the two paths
        # write byte-identical Parquet for the same input.
        header = {"version": "0.2", "order": ORDER, "row_group_size": row_group_size,
                  "alpha": alpha, "targets": list(targets), "rows": written,
                  "renderable_rows": n_good, "streaming": True,
                  "parquet": os.path.basename(out_parquet), "encoding": encoding,
                  # Present only when the column is; see build/feature.py.
                  **({"lod_column": True} if lod_column else {}),
                  **attribute_header(out_parquet, attr_names),
                  **footer_free_header(out_parquet, bbox, ["Point"],
                                       write_opts["compression"])}
        mb = write_manifest(Manifest(header=header, layers=layers), out_manifest,
                            fields=_FIELDS_02 + attr_field_names(len(attr_names)))

        if encoding == "geoarrow":
            geom = sum(md.row_group(i).column(c).total_compressed_size
                       for i in range(md.num_row_groups) for c in (xi, yi))
        else:
            geom = sum(md.row_group(i).column(gi).total_compressed_size
                       for i in range(md.num_row_groups))
        return {"rows": written, "null_geom_rows": n_null, "layers": len(layers),
                "row_groups": md.num_row_groups,
                "parquet_bytes": os.path.getsize(out_parquet), "manifest_bytes": mb,
                "geom_bytes_per_point": geom / max(1, n_good)}
    finally:
        # A temp file, removed however this function exits. It used to be removed only
        # on the success path, so any failure mid-stream left a `.lod.tmp` beside the
        # output for someone else to find.
        if os.path.exists(side):
            os.remove(side)
