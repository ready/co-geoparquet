"""Stages 1-3 of a line/polygon build: the per-feature table, its levels, and the sort.

    Stage 1  one small row per feature (`lod.features_sql`): its quantized bbox centre
             and extent, vertex count, renderability and the selector's measurement -
             computed by DuckDB in the scan, never by decoding geometry into Python.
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
from ..columns import STROKE_CODE_COLUMN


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
                   level_ratio=None, oversize_span=DEFAULT_OVERSIZE_SPAN,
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
    picks by geometry family: `"stroke"` for lines, `"auto"` for polygons.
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
        # The reader resolves auto for lines before scanning. Only a stroke sidecar
        # carries endpoint columns, so reuse the same selector without reopening the source.
        if selector == "auto" and "end_0" in sidecar.column_names:
            kw["selector"] = "stroke"
        con = lod.prepare(connect(threads=threads, memory_limit=memory_limit,
                                  spatial=True))
        try:
            con.register("_cogp_sidecar", sidecar)
            _warn_if_area_needed(con, "_cogp_sidecar", kw["selector"])
            return lod.assign(con, "_cogp_sidecar", **kw)
        finally:
            con.close()
    if reader is None:
        with GeoParquetReader(src, geometry_column=geometry_column, threads=threads,
                              memory_limit=memory_limit) as r:
            return assign_levels(reader=r, class_column=class_column, threads=threads,
                                 memory_limit=memory_limit, **kw)
    if kw["selector"] in (None, "auto"):
        kw["selector"] = lod.default_selector(reader.geom_type)
    scan_features(reader, kw["selector"], class_column,
                  line_paths=level_bytes is not None and level_ratio is None and n_levels is None)
    con = reader.connection
    try:
        _warn_if_area_needed(con, "_cogp_features", kw["selector"])
        return lod.assign(con, "_cogp_features", **kw)
    finally:
        con.execute("DROP TABLE IF EXISTS _cogp_lut; DROP TABLE IF EXISTS _cogp_features")


def scan_features(reader, selector, class_column=None, *, line_paths=True):
    """Stage 1: `_cogp_features` on `reader`'s connection - one row per feature
    (`lod.features_sql`) - and from the same scan the file's lon/lat bbox and whether any
    feature is multi-part, as `(bbox, has_multi)`. The bbox goes in the `geo` metadata,
    which a `ParquetWriter` fixes at construction, so it is needed before any row is
    written."""
    con = lod.prepare(reader.connection)
    con.execute("CREATE OR REPLACE TEMP TABLE _cogp_features AS "
                + lod.features_sql(reader.path, reader.geometry_column, selector,
                                   class_column, line_paths=line_paths))
    x0, y0, x1, y1, multi = con.sql(
        "SELECT min(lon_min), min(lat_min), max(lon_max), max(lat_max), bool_or(multi) "
        "FROM _cogp_features").fetchall()[0]
    bbox = [0.0, 0.0, 0.0, 0.0] if x0 is None else [float(v) for v in (x0, y0, x1, y1)]
    return bbox, bool(multi)


def rank(con, features, **kw):
    """Stage 2 into `_cogp_lut` on `con` (`lod.assign_table`); returns the stroke code
    ranges, or `None`. Warns when the area selector meets an input with no area."""
    _warn_if_area_needed(con, features, kw["selector"])
    return lod.assign_table(con, features, **kw)


def _warn_if_area_needed(con, features, selector):
    if selector == "area":
        _warn_if_area_is_all_zero(con, features)


def stream_sorted(src, lut, *, con=None, geometry_column=None, batch_size=100_000,
                  threads=10, memory_limit="8GB", temp_directory=None):
    """Stage 3: the spilling external sort, streamed out as `pyarrow.RecordBatch`es.

    `lut` is Stage 2's output: an Arrow table (`assign_levels`' return value), or the
    name of a table on `con` (`rank`'s `_cogp_lut`, which also carries `ext` - joined as
    the hidden `_ext`). It is joined back to `src` on `feature_index`, the row's position
    in the file, as Stage 1 numbered it. The level arrives as `_lv`, not `lod_level`: a
    source column named `lod_level` is a passthrough attribute and must not be shadowed.

    Rows come out `ORDER BY (lod_level, hilbert, feature_index)` through `to_arrow_reader`.
    The trailing `feature_index` is a deterministic tie-break - plain `ORDER BY` gives no
    stability for ties, and every NULL_LEVEL row shares `hilbert = -1` - so the same input
    always produces the same bytes. Order is monotone across batch boundaries: level
    blocks are never interleaved between batches.

    Without `con`, a connection is opened here under `memory_limit`; `temp_directory` is
    where the sort spills either way. `geometry_column` is accepted for symmetry with
    `assign_levels`; the join keeps every source column untouched.
    """
    if con is None:
        con = connect(threads=threads, memory_limit=memory_limit, spatial=False)
    if temp_directory is not None:
        temp_dir_str = str(temp_directory).replace("'", "''")
        con.execute(f"SET temp_directory='{temp_dir_str}';")
    if isinstance(lut, str):
        table, names = lut, [r[0] for r in con.sql(f"DESCRIBE {lut}").fetchall()]
    else:
        con.register("_cogp_lut_arrow", lut)
        table, names = "_cogp_lut_arrow", lut.column_names
    src_str = str(src).replace("'", "''")
    extra = "".join(f", lut.{c} AS {c}" for c in (STROKE_CODE_COLUMN,) if c in names)
    extra += ", lut.ext AS _ext" if "ext" in names else ""
    query = f"""
        SELECT s.*, lut.lod_level AS _lv, lut.hilbert AS hilbert{extra}
        FROM (SELECT file_row_number AS feature_index, * EXCLUDE (file_row_number)
              FROM read_parquet('{src_str}', file_row_number = true)) AS s
        JOIN {table} AS lut ON s.feature_index = lut.feature_index
        ORDER BY lut.lod_level, lut.hilbert, s.feature_index
    """
    reader = con.sql(query).to_arrow_reader(batch_size)
    try:
        yield from reader
    finally:
        # Releases the connection's open result, so whoever shares `con` can use it
        # again - also when the consumer stops early or raises.
        reader.close()


def spilling_sort(src, *, selector=None, geometry_column=None, class_column=None,
                   n_levels=None, ratio=4, targets=None, class_order=None,
                   level_bytes=lod.LEVEL_BYTES, level_ratio=None,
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
