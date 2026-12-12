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
from ..line_grid import LineVertexGrid
from ..io.geometry import GeoArrowGeometry
from ..io.reader import GeoParquetReader
from ..columns import (BYTES_COLUMN, HILBERT_COLUMN, LEVEL_COLUMN, NULL_LEVEL,
                       STROKE_CODE_COLUMN, VERTEX_ERR_COLUMN)
from ..io.writer import (VERTEX_ERR_HEADER, check_lod_column_free, check_vertex_err_free,
                         geo_metadata)
from .builder import ArtifactBuilder, SortedInput, renderable_rows, rows_in
from .stages import rank, scan_features, stream_sorted


def _prepare_batch(tb, geom_col, promote_multi, vertex_err=False):
    """Decode one sorted batch's geometry: returns the table the write cuts - every
    source attribute, the decoded `geometry`, the hidden `_lv`/`_ext` the sort carried,
    `_h` (its `hilbert`), and `_bytes` (raw coordinate bytes, what the row-group byte
    budget counts) - and the batch's geometry type.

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
        """Stages 1-3 over `src` (a path or an open `GeoParquetReader`, left open), all on
        the reader's one connection: the per-feature table, its levels, and the spilling
        sort. Adaptive stroke spacing streams paths in batches to bounded coverage grids."""
        cfg = self.config
        reader = src if isinstance(src, GeoParquetReader) else GeoParquetReader(
            src, threads=cfg.threads, memory_limit=cfg.memory_limit)
        try:
            check_lod_column_free(reader.schema.names, cfg.lod_column)
            check_vertex_err_free(reader.schema.names, cfg.vertex_err)
            selector = (lod.default_selector(reader.geom_type) if cfg.selector in (None, "auto")
                        else cfg.selector)
            line_info = {}
            bbox, has_multi = scan_features(reader, selector, self.class_column,
                                            line_paths=cfg.level_bytes is not None and
                                            cfg.level_ratio is None and cfg.n_feature_levels is None)
            codes = rank(reader.connection, "_cogp_features", selector=selector,
                         n_levels=cfg.n_feature_levels, class_order=cfg.class_order,
                         level_bytes=cfg.level_bytes, level_ratio=cfg.level_ratio,
                         oversize_span=cfg.oversize_span, line_info=line_info)
            batches = stream_sorted(reader.path, "_cogp_lut", con=reader.connection,
                                    batch_size=cfg.batch_size, temp_directory=cfg.spill_dir)
            try:
                yield SortedInput(
                    batches=batches, bbox=bbox, source_schema=reader.schema,
                    source_geometry=reader.geometry_column,
                    info={"geom_col": reader.geometry_column, "promote_multi": has_multi,
                          "level_codes": codes, "line_lod": line_info,
                          "vertex_grid": LineVertexGrid(bbox) if line_info else None})
            finally:
                batches.close()
                reader.connection.execute("DROP TABLE IF EXISTS _cogp_lut")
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

    def _output(self, chunk, run):
        grid = run.info.get("vertex_grid")
        if grid is not None:
            level = chunk[LEVEL_COLUMN][0].as_py()
            if level != NULL_LEVEL:
                grid.add(level, chunk["geometry"])
        return super()._output(chunk, run)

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
                "level_bytes": cfg.level_bytes,
                "level_ratio": lod.LEVEL_RATIO if cfg.level_ratio is None else cfg.level_ratio,
                "rows": rows, "features": rows,
                "renderable_features": renderable_rows(groups)}
        if run.info.get("line_lod"):
            policy = run.info["line_lod"]
            grid = run.info["vertex_grid"].select(policy["overview_level"])
            head.update(level_ratio=None, line_lod={**policy, "vertex_grid": grid})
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
