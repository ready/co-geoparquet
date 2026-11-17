"""The line/polygon builder, and its Stages 1-3: assign LOD levels and Hilbert
order over a cheap per-feature table, then join that assignment back to the source
and stream it out sorted by `(lod_level, hilbert)` via DuckDB's spilling external
sort. Stage 4 - row groups, Parquet, manifest - is `ArtifactBuilder.build`
(`build/builder.py`); `FeatureBuilder` supplies its hooks: the decode before the
cut (`_prepare`), WKB re-encoding after it (`_geometry`), and the header.

Stage 1 (already built, `io/reader.py`'s `feature_metadata`) produces one small
row per feature - `feature_index`, `lod_input`, `cx`, `cy`, `ext`, `renderable`,
`npoints` (and `length` for the class selector) - without
decoding geometry. `cx`/`cy` are ALREADY the quantized bounding-box center (see
that module's docstring for why it must be bbox center, not a true centroid,
and why the arithmetic order matters for bit-exact agreement with
`io/geometry.py`'s `GeoArrowGeometry.feature_stats`) and `ext` is already the
quantized bbox extent this module's own `oversize_span` rule (below) needs -
both come from the same one DuckDB bbox-corner scan, so this module runs no
DuckDB pass of its own.

Stage 2 (`assign_levels`) Hilbert-indexes `cx`/`cy` directly (no further
quantization - Stage 1 already did that) and ranks `lod_input` into levels with
`lod.assign` - the byte-capped ladder, cutting at cumulative `npoints * 16`
against `level_bytes * ratio**L`, or the count ladder when `level_bytes=None` -
then applies `oversize_span` (the rule that forces a pathologically large feature
to level 0 regardless of its byte rank) from Stage 1's `ext` column. Stages 1 and
2 are SQL over a table in the reader's own DuckDB connection: no per-feature
array is pulled into Python. The ladder inputs are the reason Stage 1 carries
`npoints`/`length` at all.

Stage 3 (`stream_sorted`) registers Stage 2's level/hilbert lookup as a small
Arrow table (`con.register`), joins it to the source on `feature_index` (same
`row_number() OVER () - 1` derivation Stage 1 uses, so both sides agree), and
streams `ORDER BY (lod_level, hilbert)` out via `to_arrow_reader(batch_size)` -
never `fetch_record_batch`, deprecated in duckdb 1.5.5. Sort order is monotone
across batch boundaries (verified on 300,000 real LA buildings, 6 batches): a
consumer can rely on level blocks never being interleaved between batches.

This module never decodes WKB and does not replace the geoarrow decode path a
later stage uses for the actual coordinates (geoarrow measured 3.5x faster than
DuckDB for that - see `io/geometry.py`'s benchmark table) - DuckDB's job here is
scanning and its spilling sort, not decoding.
"""
import json
import warnings
from contextlib import contextmanager

import numpy as np
import pyarrow as pa

from .. import lod
from ..core.hilbert import ORDER
from ..io.duckdb import connect
from ..io.geometry import GeoArrowGeometry
from ..io.reader import GeoParquetReader
from ..io.writer import (VERTEX_ERR_COLUMN, VERTEX_ERR_HEADER, check_lod_column_free,
                         check_vertex_err_free, geo_metadata)
from ..lod import STROKE_CODE_COLUMN
from .builder import (EXTENT_COLUMN, HILBERT_COLUMN, ArtifactBuilder, SortedInput,
                      renderable_rows, rows_in)
from .rowgroup import BYTES_COLUMN, DEFAULT_TARGET_BYTES

#: Same default as `VertexConfig.oversize_span`.
DEFAULT_OVERSIZE_SPAN = 2**31 // 64

#: The sort's level column, hidden from the output alongside `_h`/`_ext`/`_bytes`
#: (see `_prepare_batch`). Deliberately NOT called `lod_level`: with
#: `lod_column=False` a source column of that name is a legal passthrough
#: attribute, and aliasing the LUT's level to the same name would leave the join's
#: projection with two `lod_level` columns.

def _warn_if_area_is_all_zero(con, features):
    """Warn when `selector="area"` meets lines: `ST_Area` of a LineString is 0, so every
    key ties and the ladder cuts in source row order. Checked on renderable rows only,
    since an unrenderable polygon can have zero area too."""
    measured, positive = con.sql(f"""
        SELECT count(*) FILTER (WHERE renderable),
               count(*) FILTER (WHERE renderable AND lod_input > 0) FROM {features}
    """).fetchall()[0]
    if measured and not positive:
        warnings.warn(
            "selector='area' on an input with no area (lines?): every feature ranks the "
            "same, so levels are cut in source row order. Use selector='stroke' or 'class' "
            "for lines.",
            UserWarning, stacklevel=4)


def _level_codes_of(lut):
    """The stroke selector's per-level code ranges, if `lut` carries them."""
    md = lut.schema.metadata or {}
    return json.loads(md[b"level_codes"]) if b"level_codes" in md else None


def assign_levels(src=None, *, selector=None, geometry_column=None, class_column=None,
                   sidecar=None, reader=None, n_levels=None, ratio=4, targets=None,
                   class_order=None, level_bytes=lod.LEVEL_BYTES,
                   level_ratio=lod.LEVEL_RATIO, oversize_span=DEFAULT_OVERSIZE_SPAN,
                   threads=10, memory_limit="24GB"):
    """Stage 2: one row per feature - `feature_index`, `lod_level` (uint8), `hilbert`
    (int64), plus the stroke code for the stroke selector - in source order. The rules
    are `lod.assign`'s; this picks where the per-feature rows come from.

    `reader` (an open `GeoParquetReader`, `FeatureBuilder`'s path) scans its source into
    a table on the reader's own connection and ranks it there, so the per-feature rows
    never leave DuckDB. `sidecar` (a Stage-1 table from `GeoParquetReader.sidecar()`)
    ranks those rows instead, and needs `selector` named, since it was built for one.
    Otherwise `src` is opened here - which also validates its CRS, raising `ValueError`
    on anything but lon/lat degrees, the same check `pipeline.build()` applies.

    `level_bytes` (default 2 MiB) cuts at cumulative geometry-byte budgets, `n_levels`
    of them (`None`: as many as the data needs); `level_bytes=None` restores the count
    ladder (`targets`, else derived with `ratio`). `class_order` is required for the
    class selector - there is no default taxonomy - and makes the stroke selector rank
    by class first, which needs `class_column` in the source. `oversize_span`
    forces any feature whose quantized extent exceeds it to level 0. `selector=None`
    picks by geometry family: `"stroke"` for lines, `"area"` for polygons.
    """
    if selector is None and sidecar is not None:
        raise ValueError("assign_levels: pass the selector the sidecar was built for")
    # Validated before any scan, so a bad config fails fast.
    if selector is not None and selector not in lod.SELECTOR_NAMES:
        raise ValueError(
            f"unknown selector {selector!r}; expected one of {lod.SELECTOR_NAMES}")
    if selector == "class" and class_order is None:
        raise ValueError(
            "selector='class' requires class_order: pass the class names in "
            "priority order, coarsest first. There is no default taxonomy.")
    if level_bytes is not None and int(level_bytes) <= 0:
        raise ValueError(
            f"level_bytes must be a positive byte budget, got {level_bytes!r}; "
            "pass level_bytes=None for the count-based ladder instead")
    kw = dict(selector=selector, class_order=class_order, n_levels=n_levels, ratio=ratio,
              targets=targets, level_bytes=level_bytes, level_ratio=level_ratio,
              oversize_span=oversize_span)
    if sidecar is not None:
        con = lod.prepare(connect(threads=threads, memory_limit=memory_limit,
                                  spatial=True))
        try:
            con.register("_cogp_sidecar", sidecar)
            return _rank(con, "_cogp_sidecar", **kw)
        finally:
            con.close()
    if reader is None:
        with GeoParquetReader(src, geometry_column=geometry_column, threads=threads,
                              memory_limit=memory_limit) as r:
            return assign_levels(reader=r, class_column=class_column, threads=threads,
                                 memory_limit=memory_limit, **kw)
    if kw["selector"] is None:
        kw["selector"] = lod.default_selector(reader.geom_type)
    con = lod.prepare(reader.connection)
    con.execute("CREATE OR REPLACE TEMP TABLE _cogp_features AS "
                + lod.features_sql(reader.path, reader.geometry_column, kw["selector"],
                                   class_column))
    try:
        return _rank(con, "_cogp_features", **kw)
    finally:
        con.execute("DROP TABLE IF EXISTS _cogp_features")


def _rank(con, features, **kw):
    if kw["selector"] == "area":
        _warn_if_area_is_all_zero(con, features)
    return lod.assign(con, features, **kw)


def stream_sorted(src, lut, *, geometry_column=None, batch_size=100_000,
                   threads=10, memory_limit="8GB", temp_directory=None):
    """Stage 3: the spilling external sort, streamed out as `pyarrow.RecordBatch`es.

    `lut` is Stage 2's output (`assign_levels`'s return value) - `feature_index`,
    `lod_level`, `hilbert`. Registered as an Arrow table and joined back to `src`
    on `feature_index`, derived on the source side the same way Stage 1 does
    (the row's position in the file), so both sides agree on identity. The joined
    level arrives as `_lv`, not `lod_level`: see this module's `LEVEL_COLUMN` - a source
    column named `lod_level` is a passthrough attribute and must not be shadowed.

    Rows are streamed `ORDER BY (lod_level, hilbert, feature_index)` via
    `to_arrow_reader` - NOT `fetch_record_batch`, which is deprecated in duckdb
    1.5.5. Sort order is monotone across batch boundaries (verified on 300,000
    real LA buildings, 6 batches): level blocks are never interleaved between
    batches.

    The trailing `feature_index` key is a deterministic tie-break for rows that
    share the same `(lod_level, hilbert)` - plain SQL `ORDER BY` does not
    guarantee a stable order for ties, so without it two runs of the same input
    could legally emit tied rows in different orders. This matters most for
    every NULL_LEVEL row (Stage 2 sets `hilbert=-1` for all of them - see
    `assign_levels`): without this tie-break, DuckDB could interleave them
    differently from one run to the next, agreeing on content but not on bytes.

    `memory_limit`/`temp_directory` configure the connection the sort spills
    under - set them from the caller's build config so a sort larger than
    memory still completes.

    `geometry_column` is unused positionally (the join keeps every source
    column via `s.*`, geometry included, untouched); accepted for symmetry with
    `assign_levels` and future callers that want to validate/pass it through.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=False)
    if temp_directory is not None:
        temp_dir_str = str(temp_directory).replace("'", "''")
        con.execute(f"SET temp_directory='{temp_dir_str}';")

    con.register("lut", lut)
    src_str = str(src).replace("'", "''")
    stroke = (f", lut.{STROKE_CODE_COLUMN} AS {STROKE_CODE_COLUMN}"
              if STROKE_CODE_COLUMN in lut.column_names else "")
    query = f"""
        SELECT s.*, lut.lod_level AS _lv, lut.hilbert AS hilbert{stroke}
        FROM (SELECT file_row_number AS feature_index, * EXCLUDE (file_row_number)
              FROM read_parquet('{src_str}', file_row_number = true)) AS s
        JOIN lut ON s.feature_index = lut.feature_index
        ORDER BY lut.lod_level, lut.hilbert, s.feature_index
    """
    reader = con.sql(query).to_arrow_reader(batch_size)
    for batch in reader:
        yield batch


def spilling_sort(src, *, selector=None, geometry_column=None, class_column=None,
                   n_levels=None, ratio=4, targets=None, class_order=None,
                   level_bytes=lod.LEVEL_BYTES, level_ratio=lod.LEVEL_RATIO,
                   oversize_span=DEFAULT_OVERSIZE_SPAN, threads=10,
                   sidecar_memory_limit="24GB", sort_memory_limit="8GB",
                   temp_directory=None, batch_size=100_000):
    """Stages 1-3 wired together: the cheap sidecar, level/hilbert assignment,
    then the spilling sort - streamed out as `pyarrow.RecordBatch`es ordered
    `(lod_level, hilbert)`. A convenience entry point over `assign_levels` and
    `stream_sorted`; either can be called directly (e.g. to reuse a sidecar
    across a retry, or to point the sort at a different `memory_limit`).
    """
    lut = assign_levels(src, selector=selector, geometry_column=geometry_column,
                        class_column=class_column, n_levels=n_levels, ratio=ratio,
                        targets=targets, class_order=class_order,
                        level_bytes=level_bytes, level_ratio=level_ratio,
                        oversize_span=oversize_span, threads=threads,
                        memory_limit=sidecar_memory_limit)
    yield from stream_sorted(src, lut, geometry_column=geometry_column,
                             batch_size=batch_size, threads=threads,
                             memory_limit=sort_memory_limit,
                             temp_directory=temp_directory)





def _geometry_summary(src, geom_col, threads, memory_limit):
    """One combined DuckDB pass over the whole file: the bbox (for `geo` file
    metadata - unknown until every batch is seen, so it must be precomputed
    rather than accumulated, since a `pq.ParquetWriter`'s schema, metadata
    included, is fixed at construction) and whether ANY feature is a
    Multi*/GeometryCollection type (see `_prepare_batch`'s `promote_multi`).

    Same cost class as Stage 1/2's own `ST_Area`/`ST_Centroid`/`ST_XMin` passes
    - scanning and simple per-row spatial functions, never a coordinate or
    Python-object materialisation.
    """
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    src_str = str(src).replace("'", "''")
    geom_expr = f'ST_GeomFromWKB("{geom_col}")'
    query = f"""
        SELECT min(ST_XMin({geom_expr})) AS lon_min, max(ST_XMax({geom_expr})) AS lon_max,
               min(ST_YMin({geom_expr})) AS lat_min, max(ST_YMax({geom_expr})) AS lat_max,
               bool_or(starts_with(ST_GeometryType({geom_expr})::VARCHAR, 'MULTI')
                       OR ST_GeometryType({geom_expr})::VARCHAR = 'GEOMETRYCOLLECTION') AS has_multi
        FROM read_parquet('{src_str}')
    """
    lon_min, lon_max, lat_min, lat_max, has_multi = con.execute(query).fetchone()
    if lon_min is None:
        bbox = [0.0, 0.0, 0.0, 0.0]
    else:
        bbox = [float(lon_min), float(lat_min), float(lon_max), float(lat_max)]
    return bbox, bool(has_multi)


def _prepare_batch(tb, geom_col, promote_multi, vertex_err=False):
    """Decode one sorted batch's geometry: returns the table the write cuts - every
    source attribute, the decoded `geometry`, and the hidden `_lv`/`_h` plus `_bytes`
    (raw coordinate bytes, what the row-group byte budget counts) and `_ext` (quantized
    bbox extent, for the manifest's `max_extent`) - and the batch's geometry type.

    `vertex_err=True` also appends `vertex_err` BEFORE `geometry`, from this batch's
    already-decoded nested array - never by decoding the WKB a second time. Position
    matters as much as content: the manifest's `vertex_err` byte range assumes the
    column sits immediately before `geometry` (docs/FORMAT.md's "vertex_err").
    """
    wkb = np.asarray(tb.column(geom_col).to_pylist(), dtype=object)
    geom = GeoArrowGeometry.from_wkb(wkb, promote_multi)
    attrs = tb.drop_columns([geom_col, "feature_index", "hilbert"])
    cap = None
    if STROKE_CODE_COLUMN in attrs.column_names:
        cap = attrs.column(STROKE_CODE_COLUMN).to_numpy(zero_copy_only=False)
        attrs = attrs.drop_columns([STROKE_CODE_COLUMN])
    if vertex_err:
        verr = geom.vertex_err()
        if cap is not None:
            verr = _cap_vertex_err(verr, cap)
        attrs = attrs.append_column(VERTEX_ERR_COLUMN, verr)
    table = (attrs.append_column("geometry", geom.array)
                  .append_column(BYTES_COLUMN, pa.array(geom.counts.astype(np.int64) * 16,
                                                        type=pa.int64()))
                  .append_column(EXTENT_COLUMN, pa.array(geom.extents().astype(np.int64)))
                  .append_column(HILBERT_COLUMN, tb.column("hilbert")))
    return table, geom.geom_type


def _cap_vertex_err(verr, cap):
    """`min(vertex_err, cap)` per feature: no vertex of a stroke is more important than the
    stroke itself, so one threshold that hides the stroke drops all of its vertices."""
    if isinstance(verr, pa.ChunkedArray):
        verr = verr.combine_chunks()
    offsets = verr.offsets.to_numpy()
    values = verr.values.to_numpy(zero_copy_only=False)
    per_vertex = np.repeat(np.asarray(cap, dtype=np.uint8), np.diff(offsets))
    capped = np.minimum(values[offsets[0]:offsets[-1]], per_vertex)
    # `type=` keeps the column's exact list type (non-null uint8 elements): rebuilt without
    # it, the Parquet leaf turns optional and no longer matches what readers expect.
    return type(verr).from_arrays(pa.array(offsets - offsets[0], type=verr.offsets.type),
                                  pa.array(capped, type=pa.uint8()), type=verr.type)


class FeatureBuilder(ArtifactBuilder):
    """Stages 1-4 wired together: the cheap sidecar, level/hilbert assignment,
    the spilling sort, and finally the byte-bounded-row-group write - the
    build entry point for a line/polygon GeoParquet source.

    `src` may be a path or an already-open `GeoParquetReader`; a path is
    wrapped in a reader that is opened and closed here, and a passed-in
    reader is left open for the caller (`pipeline.VertexPipeline` shares one
    reader across the whole build this way - the footer, the geometry-column
    resolution, and the sidecar's connection are all read once, not once per
    stage).

    `threads`/`sidecar_memory_limit` do not always govern the SAME connection:
    they configure the reader's connection only when `src` is a path and this
    function builds the reader itself. When `src` is already a reader, its
    connection was built at CONSTRUCTION time with whatever `threads`/
    `memory_limit` its caller gave it then, and that wins for `reader.sidecar()`'s
    scan no matter what is passed here - `pipeline.VertexPipeline` always
    passes the two through consistently, but a caller that builds its own
    reader with one config and then calls this function with another would see
    the split. `threads`/`sidecar_memory_limit` DO always govern
    `_geometry_summary`'s own connection, which this function opens itself
    regardless of `src`'s type; `sort_memory_limit` likewise always governs
    `stream_sorted`'s own connection.

    `encoding="wkb"` writes a flat binary `geometry` leaf instead of the
    nested GeoArrow struct - see `FeatureBuilder._geometry`.
    """

    def __init__(self, out_parquet, out_manifest, *, selector=None,
                 geometry_column=None, class_column=None, n_levels=None, ratio=4,
                 targets=None, class_order=None,
                 level_bytes=lod.LEVEL_BYTES,
                 level_ratio=lod.LEVEL_RATIO,
                 oversize_span=DEFAULT_OVERSIZE_SPAN, row_group_size=10_000,
                 target_bytes=DEFAULT_TARGET_BYTES, threads=10,
                 sidecar_memory_limit="24GB", sort_memory_limit="8GB",
                 temp_directory=None, batch_size=100_000, encoding="geoarrow",
                 lod_column=False, vertex_err=False, attribute_offsets=None):
        super().__init__(out_parquet, out_manifest, encoding=encoding,
                         row_group_size=row_group_size, lod_column=lod_column,
                         attribute_offsets=attribute_offsets, threads=threads)
        #: Which ranking `lod.assign` applies - one of `lod.SELECTOR_NAMES`. `None`
        #: picks by geometry family.
        self.selector = selector
        self.geometry_column = geometry_column
        self.class_column = class_column
        self.n_levels = n_levels
        self.ratio = ratio
        self.targets = targets
        self.class_order = class_order
        self.level_bytes = level_bytes
        self.level_ratio = level_ratio
        self.oversize_span = oversize_span
        self.target_bytes = target_bytes
        #: The two scans have separate budgets: the Stage-1 sidecar is one pass over
        #: every feature, the Stage-3 sort spills.
        self.sidecar_memory_limit = sidecar_memory_limit
        self.sort_memory_limit = sort_memory_limit
        self.temp_directory = temp_directory
        self.batch_size = batch_size
        #: Opt-in per-vertex Douglas-Peucker importance column.
        self.vertex_err = vertex_err

    writes_extent = True

    @property
    def writes_vertex_err(self):
        return self.vertex_err

    def _target_bytes(self):
        return self.target_bytes

    @contextmanager
    def _sorted(self, src):
        """Stages 1-3 over `src` (a path or an open `GeoParquetReader`, left open): the
        per-feature table, its levels (`assign_levels`), and the spilling sort."""
        reader = src if isinstance(src, GeoParquetReader) else GeoParquetReader(
            src, geometry_column=self.geometry_column, threads=self.threads,
            memory_limit=self.sidecar_memory_limit)
        try:
            check_lod_column_free(reader.schema.names, self.lod_column)
            check_vertex_err_free(reader.schema.names, self.vertex_err)
            selector = self.selector or lod.default_selector(reader.geom_type)
            lut = assign_levels(reader=reader, selector=selector,
                                class_column=self.class_column, n_levels=self.n_levels,
                                ratio=self.ratio, targets=self.targets,
                                class_order=self.class_order, level_bytes=self.level_bytes,
                                level_ratio=self.level_ratio,
                                oversize_span=self.oversize_span)
            bbox, has_multi = _geometry_summary(reader.path, reader.geometry_column,
                                                self.threads, self.sidecar_memory_limit)
            yield SortedInput(
                batches=stream_sorted(reader.path, lut, batch_size=self.batch_size,
                                      threads=self.threads,
                                      memory_limit=self.sort_memory_limit,
                                      temp_directory=self.temp_directory),
                bbox=bbox,
                info={"geom_col": reader.geometry_column, "promote_multi": has_multi,
                      "level_codes": _level_codes_of(lut)})
        finally:
            if reader is not src:
                reader.close()

    def _prepare(self, table, run):
        table, geom_type = _prepare_batch(table, run.info["geom_col"],
                                          run.info["promote_multi"], self.vertex_err)
        if run.geometry_type is None:
            run.geometry_type = geom_type
        elif run.geometry_type != geom_type:
            raise ValueError(
                f"batch decoded as geometry type {geom_type!r}, but an earlier batch in "
                f"the same stream decoded as {run.geometry_type!r}; a GeoParquet "
                "geometry column must be one consistent type end to end")
        return table

    def _geometry(self, chunk, run):
        """The decoded nested geometry as written: as is for GeoArrow, re-encoded as
        flat WKB for `encoding="wkb"` - everything upstream (the cut, the stats) still
        ran over the nested storage."""
        gt = run.geometry_type
        if self.encoding == "wkb":
            geom = chunk.column("geometry")
            if isinstance(geom, pa.ChunkedArray):
                geom = geom.combine_chunks()
            chunk = chunk.drop_columns(["geometry"]).append_column(
                "geometry", GeoArrowGeometry(geom, gt).wkb_storage())
        encoding = "WKB" if self.encoding == "wkb" else gt.lower()
        return chunk.replace_schema_metadata({"geo": json.dumps(
            geo_metadata(run.bbox, encoding=encoding, geometry_types=[gt]))})

    def _header(self, run, groups, spans):
        rows = rows_in(groups)
        codes = run.info["level_codes"]
        head = {"kind": "geometry", "version": "0.2", "order": ORDER,
                "row_group_size": self.row_group_size, "target_bytes": self.target_bytes,
                "level_bytes": self.level_bytes, "level_ratio": self.level_ratio,
                "rows": rows, "features": rows,
                "renderable_features": renderable_rows(groups)}
        # The stroke selector's per-level code ranges go with `vertex_err`, which they
        # cap: `feature_cap` tells a reader no vertex outranks its stroke.
        middle = {**({VERTEX_ERR_COLUMN: VERTEX_ERR_HEADER} if self.vertex_err else {}),
                  **({VERTEX_ERR_COLUMN: {**VERTEX_ERR_HEADER, "feature_cap": True},
                      "level_codes": codes}
                     if self.vertex_err and codes is not None else {})}
        return head, middle

    def _stats(self, run, groups, spans):
        rows = rows_in(groups)
        return {"features": rows, "renderable_features": renderable_rows(groups),
                "geom_bytes_per_feature": spans.geometry_bytes() / max(1, rows)}
