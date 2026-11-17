"""The line/polygon builder: Stages 1-3 (`stages.py`) sort the input; this decodes each
sorted batch's geometry, and `ArtifactBuilder.build` writes it - row groups closed at a
raw-geometry byte budget as well as a row count, Parquet, manifest.

Geometry decoding stays in Python on purpose: GeoArrow decodes WKB 3.5x faster than
DuckDB (`io/geometry.py`'s benchmark table), and `--vertex-err` needs the decoded rings.
"""
import json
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
from .rowgroup import BYTES_COLUMN
from .stages import _level_codes_of, assign_levels, stream_sorted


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


class GeometryBuilder(ArtifactBuilder):
    """Writes a line/polygon artifact from a GeoParquet source (a path, or an open
    `GeoParquetReader`, which is left open - `GeometryPipeline` shares one across the build
    so the footer, the geometry column and the connection are resolved once), as its
    `GeometryConfig` says.

    `encoding="wkb"` writes a flat binary `geometry` leaf instead of the nested GeoArrow
    struct - see `_geometry`.
    """

    writes_extent = True

    @property
    def writes_vertex_err(self):
        return self.config.vertex_err

    def _target_bytes(self):
        return self.config.target_bytes

    @property
    def class_column(self):
        """The class selector ranks by the source's `class` column, and the stroke selector
        (lines' default) ranks by it first when there is a `class_order`."""
        cfg = self.config
        return "class" if cfg.selector == "class" or cfg.class_order is not None else None

    @contextmanager
    def _sorted(self, src):
        """Stages 1-3 over `src` (a path or an open `GeoParquetReader`, left open): the
        per-feature table, its levels (`assign_levels`), and the spilling sort."""
        cfg = self.config
        reader = src if isinstance(src, GeoParquetReader) else GeoParquetReader(
            src, threads=cfg.threads, memory_limit=cfg.memory_limit)
        try:
            check_lod_column_free(reader.schema.names, cfg.lod_column)
            check_vertex_err_free(reader.schema.names, cfg.vertex_err)
            selector = cfg.selector or lod.default_selector(reader.geom_type)
            lut = assign_levels(reader=reader, selector=selector,
                                class_column=self.class_column,
                                n_levels=cfg.n_feature_levels,
                                class_order=cfg.class_order, level_bytes=cfg.level_bytes,
                                level_ratio=cfg.level_ratio,
                                oversize_span=cfg.oversize_span)
            bbox, has_multi = _geometry_summary(reader.path, reader.geometry_column,
                                                cfg.threads, cfg.memory_limit)
            yield SortedInput(
                batches=stream_sorted(reader.path, lut, batch_size=cfg.batch_size,
                                      threads=cfg.threads, memory_limit=cfg.memory_limit,
                                      temp_directory=cfg.spill_dir),
                bbox=bbox,
                info={"geom_col": reader.geometry_column, "promote_multi": has_multi,
                      "level_codes": _level_codes_of(lut)})
        finally:
            if reader is not src:
                reader.close()

    def _prepare(self, table, run):
        table, geom_type = _prepare_batch(table, run.info["geom_col"],
                                          run.info["promote_multi"],
                                          self.config.vertex_err)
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
        if self.config.encoding == "wkb":
            geom = chunk.column("geometry")
            if isinstance(geom, pa.ChunkedArray):
                geom = geom.combine_chunks()
            chunk = chunk.drop_columns(["geometry"]).append_column(
                "geometry", GeoArrowGeometry(geom, gt).wkb_storage())
        encoding = "WKB" if self.config.encoding == "wkb" else gt.lower()
        return chunk.replace_schema_metadata({"geo": json.dumps(
            geo_metadata(run.bbox, encoding=encoding, geometry_types=[gt]))})

    def _header(self, run, groups, spans):
        cfg = self.config
        rows = rows_in(groups)
        codes = run.info["level_codes"]
        head = {"kind": "geometry", "version": "0.2", "order": ORDER,
                "row_group_size": cfg.row_group_size, "target_bytes": cfg.target_bytes,
                "level_bytes": cfg.level_bytes, "level_ratio": cfg.level_ratio,
                "rows": rows, "features": rows,
                "renderable_features": renderable_rows(groups)}
        # The stroke selector's per-level code ranges go with `vertex_err`, which they
        # cap: `feature_cap` tells a reader no vertex outranks its stroke.
        middle = {**({VERTEX_ERR_COLUMN: VERTEX_ERR_HEADER} if cfg.vertex_err else {}),
                  **({VERTEX_ERR_COLUMN: {**VERTEX_ERR_HEADER, "feature_cap": True},
                      "level_codes": codes}
                     if cfg.vertex_err and codes is not None else {})}
        return head, middle

    def _stats(self, run, groups, spans):
        rows = rows_in(groups)
        return {"features": rows, "renderable_features": renderable_rows(groups),
                "geom_bytes_per_feature": spans.geometry_bytes() / max(1, rows)}
