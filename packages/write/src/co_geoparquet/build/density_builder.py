"""Streaming build: bound peak memory by never materialising the sorted table.

A whole-table build - read everything, then permute it into sorted order - holds the whole
table twice: `pq.read_table` plus the copy `take()` makes, so peak RSS is ~2x the table plus
the permutation. Measured at 10.9 GB for a 10M-row California build (the geoparquet-tiling
research repo's docs/RESULTS.md §15), and that is with 28 attribute columns; the same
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

import geoarrow.pyarrow as ga
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from ..core.hilbert import ORDER
from ..core.quantize import xy_to_lonlat
from ..io.duckdb import connect as _connect
from ..io.writer import (LEVEL_COLUMN, VALID_ENCODINGS, WKB_WRITE_OPTS, geoarrow_write_opts, LOD_COLUMN, NULL_LEVEL,
                          check_geometry_column_free, check_lod_column_free, ArtifactSpans, geo_metadata, make_layer)
from ..lod import DensitySelector
from .builder import ArtifactBuilder
from ..manifest.format import FieldSet, Manifest


#: The sort's own level column, hidden from the output the way `_h` (hilbert) is.
#: It is NOT called `lod_level` in the query, because a source column of that name
#: is a legal passthrough attribute when `lod_column=False` - aliasing the join's
#: level to the same name would give the projection two `lod_level` columns and
#: make every `chunk.column("lod_level")` below ambiguous.

# `WKB_WRITE_OPTS` (imported above): a flat binary `geometry` leaf has no
# `.x`/`.y` children for DELTA_BINARY_PACKED/BYTE_STREAM_SPLIT to attach to,
# so this carries no column_encoding entry.



def _batches_with_actionable_overflow(reader, batch_rows):
    """Yield `reader`'s batches, translating Arrow's 2 GB string-offset overflow into
    an error that names the workaround.

    DuckDB raises this from its Arrow appender with no indication that `batch_rows` is
    the lever, so the raw message sends a caller looking in the wrong place.
    """
    try:
        for batch in reader:
            yield batch
    except OSError as exc:
        if "string" not in str(exc) or "2147483647" not in str(exc):
            raise
        raise OSError(
            f"{exc}\n\n"
            f"This input has a string column whose total bytes exceed Arrow's 2 GB "
            f"offset limit within a single batch. Rebuild with a smaller batch size - "
            f"batch_rows={batch_rows} was used here; batch_rows=5000 is known to work "
            f"for this shape - so DuckDB emits several smaller Arrow batches instead "
            f"of one oversized one."
        ) from exc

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
    level[good] = DensitySelector(alpha=alpha).levels(x[good], y[good], targets)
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
    grid, so the output is bit-faithful to the source rather than lossy through
    quantization (see `io/writer.py`'s `COGP_LON`/`COGP_LAT`). The de-quantize branch
    remains for a pre-quantized input that has no exact columns to offer.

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


def _to_output_chunk(chunk, bbox, encoding):
    """One chunk's hidden `_x`/`_y` (quantized int32, aliased from the sort query -- see
    `DensityBuilder`) converted to the output `geometry` column, and dropped.

    De-quantize-then-convert, applied per row group rather than once over the whole table,
    so this never materialises the full geometry column at once. The two encodings share
    everything up to the last step: GeoParquet 1.1 mandates float64 coordinates, so both
    start from the same `struct<x: double, y: double>`, and `"wkb"` then serialises it.
    """
    lon, lat, drop = _chunk_lonlat(chunk)
    geom = pa.StructArray.from_arrays(
        [pa.array(lon, pa.float64()), pa.array(lat, pa.float64())], names=["x", "y"])
    if encoding == "wkb":
        wkb_arr = ga.as_wkb(ga.point().wrap_array(geom))
        geom = wkb_arr.storage if hasattr(wkb_arr, "storage") else wkb_arr
    out = chunk.drop_columns(drop).append_column("geometry", geom)
    meta = geo_metadata(bbox, encoding="WKB") if encoding == "wkb" else geo_metadata(bbox)
    return out.replace_schema_metadata({"geo": json.dumps(meta)})


class DensityBuilder(ArtifactBuilder):
    """Writes GeoParquet, streaming: a `geometry` column - GeoArrow-native
    `struct<x: double, y: double>` by default, or a flat binary WKB leaf when
    `encoding="wkb"` - plus `geo` file metadata. Both branches de-quantize
    the int32 grid back to float64 lon/lat per row group rather than publishing
    the quantized grid directly, which is what this path used to do for
    `encoding="geoarrow"` - that quantized-grid output was never valid
    GeoParquet (no `geo` metadata, integer coordinates) and is not produced
    any more.

    `lod_column=False` (the default) keeps the per-row `lod_level` column out of
    the output - the ORDER BY still sorts on the level (it rides through the
    sort as `_lv`, a hidden column like `_h`), and row groups still never
    straddle one, so turning the column on changes nothing else about the
    output.
    """

    def __init__(self, out_parquet, out_manifest, *, targets=None, alpha=0.6,
                 row_group_size=10_000, memory_limit="8GB", threads=10,
                 batch_rows=200_000, spill_dir=None, encoding="geoarrow",
                 lod_column=False, attribute_offsets=None):
        super().__init__(out_parquet, out_manifest, encoding=encoding,
                         row_group_size=row_group_size, lod_column=lod_column,
                         attribute_offsets=attribute_offsets, threads=threads)
        #: Cumulative per-level feature counts; `None` derives them from the input size.
        self.targets = targets
        #: Density-quota exponent - see `lod.DensitySelector`.
        self.alpha = alpha
        self.memory_limit = memory_limit
        self.batch_rows = batch_rows
        self.spill_dir = spill_dir

    def build(self, ingested_path):
        """Write the artifact from an already-quantized staging file."""
        out_parquet, out_manifest = self.out_parquet, self.out_manifest
        targets, alpha = self.targets, self.alpha
        row_group_size, memory_limit = self.row_group_size, self.memory_limit
        threads, batch_rows, spill_dir = self.threads, self.batch_rows, self.spill_dir
        encoding, lod_column = self.encoding, self.lod_column
        attribute_offsets = self.attribute_offsets

        if encoding not in VALID_ENCODINGS:
            raise ValueError(f"encoding must be one of {VALID_ENCODINGS!r}, got {encoding!r}")

        check_geometry_column_free(pq.ParquetFile(ingested_path).schema_arrow.names)
        check_lod_column_free(pq.ParquetFile(ingested_path).schema_arrow.names, lod_column)

        # Read once here, from the footer, rather than recomputed per row group.
        n_rows = pq.ParquetFile(ingested_path).metadata.num_rows
        if n_rows == 0:
            # Checked here, not at the writer: the LOD sidecar reduces over the coordinate
            # arrays to find a bbox, so an empty input dies there first with numpy's
            # "zero-size array to reduction operation minimum", which says nothing about the
            # input. Same message the geometry streaming path gives.
            raise ValueError("no rows to write: the input stream was empty")
        targets = DensitySelector().targets(n_rows, targets)
        side = str(out_parquet) + ".lod.tmp"
        n_good, n_null, n_layers, bbox = _lod_sidecar(ingested_path, side, targets, alpha)
        try:

            # The shared factory, not a local connection: it also sets
            # `enable_geoparquet_conversion=false`, which this function used to omit. That setting
            # is only unnecessary here because `pipeline.py` strips the `geo` metadata from the
            # staging file; a direct `DensityBuilder()` call on a real GeoParquet would hit exactly
            # the auto-conversion bug `io/duckdb.connect` was centralised to fix.
            con = _connect(threads=threads, memory_limit=memory_limit)
            if spill_dir:
                con.execute(f"SET temp_directory='{spill_dir}';")

            src = str(ingested_path).replace("'", "''")
            sd = side.replace("'", "''")
            # `ingested_path` carries the reserved __cogp_x/__cogp_y/__cogp_hilbert names
            # (see pipeline.py); alias them to the hidden `_x`/`_y` here so the per-chunk
            # `_to_output_table` conversion below can find them, rather than leaking the
            # reserved ones into the artifact this function writes. Both output branches
            # consume and then drop them; neither publishes the quantized grid any more.
            #
            # Aliased to the hidden `_x`/`_y` (not bare `x`/`y`), following the same convention as
            # the sort's own hidden columns (`_h`, `_lv`, `_pos` below): `x`/`y` are extremely common
            # passthrough attribute names (as are `lon`/`lat`, below), and a source column already
            # named `x` would otherwise collide with this alias - `s.* EXCLUDE (...)` only strips the
            # reserved `__cogp_*` names, so a user's own `x` rides through in `s.*` untouched and
            # would end up duplicated. See tests/test_stream_lonlat_passthrough.py (this bug, for
            # `lon`/`lat`/`x`/`y`) and tests/test_column_collision.py (the reserved-column guard).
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
            # can then emit them in either order, which would make the same input
            # produce different output bytes from one run to the next. Carrying `s`'s
            # row_number() position (the row's index in `ingested_path`) as a final,
            # stable sort key fixes that - excluded from the output columns. See
            # tests/test_stream_geoarrow_geoparquet.py's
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

            # DuckDB hands back ONE Arrow batch per `batch_rows` rows, so an input with
            # fewer rows than that arrives whole - and a string column whose total bytes
            # exceed 2 GB then overflows Arrow's int32 string offsets inside DuckDB's own
            # appender. The failure is parametric, not structural: it is reachable at the
            # default `batch_rows` and disappears at a smaller one. Raise something a
            # caller can act on rather than letting DuckDB's message surface alone.
            # `tests/test_feature_take_chunking.py` pins this as a strict xfail.
            reader = _batches_with_actionable_overflow(reader, batch_rows)

            # Chosen once the output schema exists, not before: the geoarrow options
            # read their BYTE_STREAM_SPLIT leaf paths off that schema rather than
            # spelling them, because pyarrow ignores an unmatched path silently.
            write_opts = WKB_WRITE_OPTS

            def _to_output_table(chunk, bbox):
                return _to_output_chunk(chunk, bbox, encoding)

            schema = None
            writer = None
            groups = []          # (level, first_hilbert, last_hilbert, row_start, row_count)
            buf, buf_rows, written = [], 0, 0

            def _output_base(chunk):
                """One chunk with the hidden sort columns removed - and `_lv` restored as
                `lod_level` immediately before `geometry` (after the coordinate columns
                `_to_output_table` then drops), when the caller asked for it."""
                out = chunk.drop_columns(["_h", LEVEL_COLUMN])
                if lod_column:
                    out = out.append_column(LOD_COLUMN, chunk.column(LEVEL_COLUMN))
                return out

            def flush(chunk):
                nonlocal written
                lv = chunk.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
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
                    if encoding == "geoarrow":
                        write_opts = geoarrow_write_opts(schema)
                    writer = pq.ParquetWriter(out_parquet, schema, **write_opts)
                buf.append(tb)
                buf_rows += tb.num_rows
                while buf_rows >= row_group_size:
                    merged = pa.concat_tables(buf)
                    # never let a row group straddle a level boundary
                    lv = merged.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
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
                    lv = merged.column(LEVEL_COLUMN).to_numpy(zero_copy_only=False)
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
            sp = ArtifactSpans(out_parquet, md, encoding, attribute_offsets)

            layers = []
            for L in range(n_layers):
                idxs = [i for i, g in enumerate(groups) if g[0] == L]
                if not idxs:
                    continue
                starts, rs, spans, rc = [], [], [], []
                attr_spans = [[] for _ in sp.attr_names]
                for i in idxs:
                    _, h0, _h1, row_start, count = groups[i]
                    starts.append(h0)
                    rs.append(row_start)
                    spans.append(sp.span(i))
                    for k, one in enumerate(sp.attrs(i)):
                        attr_spans[k].append(one)
                    rc.append(count)
                # Sentinel bounds the last row group. It must be this layer's largest hilbert
                # plus one - NOT the next layer's first value, since layers restart at low
                # hilbert and that would invert the final range.
                starts.append(groups[idxs[-1]][2] + 1)
                layers.append(make_layer(starts, rs, spans=spans, row_counts=rc,
                                          attribute_spans=attr_spans))

            header = {"version": "0.2", "order": ORDER, "row_group_size": row_group_size,
                      "alpha": alpha, "targets": list(targets), "rows": written,
                      "renderable_rows": n_good,
                      "parquet": os.path.basename(out_parquet), "encoding": encoding,
                      # Present only when the column is.
                      **({"lod_column": True} if lod_column else {}),
                      **sp.attribute_header(),
                      **sp.footer_free_header(bbox, ["Point"],
                                           write_opts["compression"])}
            mb = Manifest(header=header, layers=layers).write(
                out_manifest, fields=FieldSet.for_artifact(attributes=len(sp.attr_names)))

            geom = sp.geometry_bytes()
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
