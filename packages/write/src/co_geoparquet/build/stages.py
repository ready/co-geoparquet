"""Stages 1-3 of a line/polygon build: the per-feature table, its levels, and the sort.

    Stage 1  one small row per feature (`lod.features_sql`): its quantized bbox centre
             and extent, vertex count, renderability and the selector's measurement -
             computed by DuckDB in the scan, never by decoding geometry into Python. A
             naive build materialised everything instead: ~2,667 B/feature marginal, about
             43 GB for California's 16.1M buildings (docs/MEASUREMENTS.md).
    Stage 2  `assign_levels`: rank those rows and cut them into levels (`lod.assign`),
             in the same connection, so no per-feature array reaches Python.
    Stage 3  `stream_sorted`: join the levels back to the source and stream it out in
             `(lod_level, hilbert, position)` order through DuckDB's spilling sort.

`spilling_sort` is the three in one call. `geometry_builder.GeometryBuilder` runs them and
then Stage 4, the write (`ArtifactBuilder.build`).

`cx`/`cy`, the sort's Hilbert input, are the QUANTIZED BOUNDING-BOX CENTRE, not a centroid:
`io/geometry.py`'s `GeoArrowGeometry.feature_stats` indexes the same point, and the two must
agree on the order rows are written in. Do not "fix" this to ST_Centroid.
"""
import json
import warnings

from .. import lod
from ..io.duckdb import connect
from ..io.reader import GeoParquetReader
from ..lod import STROKE_CODE_COLUMN


#: Same default as `GeometryConfig.oversize_span`.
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

    `reader` (an open `GeoParquetReader`, `GeometryBuilder`'s path) scans its source into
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
