"""What every artifact builder is: one write algorithm, and the hooks a data shape fills in.

A builder writes ONE artifact - a GeoParquet file and its `.gpqm` manifest - and returns
the stats the pipeline reports. Every builder does the same thing once its input is
sorted, and `ArtifactBuilder.build` does it, once:

    sorted batches --_prepare--> RowGroupCutter --_output--> ParquetWriter
                                                          `-> one RowGroup each
    written file + RowGroups --> ArtifactSpans --> layers + header --> manifest

What differs between data shapes is a handful of hooks:

    _sorted(src)       the input sorted by (level, hilbert, position), as a `SortedInput`
                       - which is also where its LOD is decided (`lod.py`)
    _prepare(table)    per batch, before the cut: decode what the cut must measure
    _geometry(chunk)   per row group, after the cut: the `geometry` column as written
    _header(...)       the manifest header's builder-specific keys
    _stats(...)        the builder-specific stats

`PointBuilder` (points) and `GeometryBuilder` (lines and polygons) are the two. Each is
made from its build's config (`pipeline.PointConfig`, `pipeline.GeometryConfig`), so what
a build can be told is declared once, on the config, and never re-listed here.
"""
import os
from contextlib import contextmanager
from dataclasses import dataclass, field

import pyarrow as pa
import pyarrow.parquet as pq

from .._writer import PARQUET_CODEC, write_parquet
from ..columns import (BYTES_COLUMN, EXTENT_COLUMN, HILBERT_COLUMN, LEVEL_COLUMN,
                       LOD_COLUMN, NULL_LEVEL)
from ..io.writer import VALID_ENCODINGS, conform_to_source
from ..manifest.format import FieldSet, Manifest
from ..manifest.spans import ArtifactSpans, make_layer
from .rowgroup import RowGroup, RowGroupCutter

#: The hidden per-row columns that feed the cut and the manifest and are never written.
_HIDDEN = (HILBERT_COLUMN, BYTES_COLUMN, EXTENT_COLUMN)


@dataclass
class SortedInput:
    """What a builder's `_sorted` hands the write: batches ordered by `(level, hilbert,
    source position)` carrying the hidden `_lv`/`_h` columns, the artifact's lon/lat
    bbox, and whatever the builder's own hooks need later (`info`)."""
    batches: object
    bbox: list
    #: The source's Arrow schema and geometry column: the output keeps its attribute
    #: types, its file metadata and every `geo` field the writer does not decide
    #: (`io.writer.conform_to_source`).
    source_schema: pa.Schema
    source_geometry: str
    #: `GeoParquetReader.source_geo`: the source's `geo` JSON, completed from Parquet.
    source_geo: str
    geometry_type: str | None = None
    info: dict = field(default_factory=dict)


class ArtifactBuilder:
    """Base for every artifact builder: the output contract, and the write that fulfils
    it. Subclasses fill in the hooks listed in the module docstring."""

    #: Whether the manifest carries each row group's largest feature extent.
    writes_extent = False

    def __init__(self, config):
        #: The build's config: `BuildConfig`'s output contract plus the subclass's own.
        self.config = config

    @property
    def out_parquet(self):
        return str(self.config.out_parquet)

    @property
    def out_manifest(self):
        return str(self.config.out_manifest)

    # --- hooks -------------------------------------------------------------------------

    @contextmanager
    def _sorted(self, src):
        """Yield `src` as a `SortedInput`; release whatever it holds on exit."""
        raise NotImplementedError
        yield  # pragma: no cover

    def _prepare(self, table, run):
        """One sorted batch, before the cut. Keeps the hidden `_lv`/`_h` columns, and
        adds `_bytes` when `_target_bytes()` budgets bytes."""
        return table

    def _geometry(self, chunk, run):
        """One row group with the hidden columns gone: the table exactly as written,
        `geometry` column and `geo` metadata included."""
        raise NotImplementedError

    def _target_bytes(self):
        """The raw-geometry byte budget a row group closes at, or `None`."""
        return None

    @property
    def writes_vertex_err(self):
        return False

    def _header(self, run, groups, spans):
        """The header's builder-specific keys, as `(head, middle)`: what comes before
        `parquet`, and what comes between `lod_column` and the attribute and footer-free
        keys every artifact carries."""
        raise NotImplementedError

    def _stats(self, run, groups, spans):
        raise NotImplementedError

    # --- the write -----------------------------------------------------------------------

    def build(self, src):
        """Write the artifact from `src`, and return the stats dict: `rows`, `layers`,
        `row_groups`, `parquet_bytes`, `manifest_bytes`, plus the builder's own."""
        cfg = self.config
        if cfg.encoding not in VALID_ENCODINGS:
            raise ValueError(
                f"encoding must be one of {VALID_ENCODINGS!r}, got {cfg.encoding!r}")
        with self._sorted(src) as run:
            groups = self._write(run)
        md = pq.ParquetFile(self.out_parquet).metadata
        assert md.num_row_groups == len(groups), (
            f"writer emitted {md.num_row_groups} row groups, tracked {len(groups)}")
        spans = ArtifactSpans(self.out_parquet, md, cfg.encoding, cfg.attribute_offsets,
                              vertex_err=self.writes_vertex_err)
        layers = self._layers(groups, spans)
        head, middle = self._header(run, groups, spans)
        header = {**head,
                  "parquet": os.path.basename(self.out_parquet),
                  "encoding": cfg.encoding,
                  # Present only when the column is.
                  **({"lod_column": True} if cfg.lod_column else {}),
                  **middle,
                  **spans.attribute_header(),
                  **spans.footer_free_header(run.bbox, [run.geometry_type], PARQUET_CODEC),
                  # Last: by far the largest value, and the least interesting to a reader
                  # of the JSON.
                  **spans.supplied_footer_header()}
        manifest_bytes = Manifest(header=header, layers=layers).write(
            self.out_manifest,
            fields=FieldSet.for_artifact(extent=self.writes_extent,
                                         vertex_err=self.writes_vertex_err,
                                         attributes=len(spans.attr_names)))
        return {"rows": rows_in(groups), "layers": len(layers),
                "row_groups": md.num_row_groups,
                "parquet_bytes": os.path.getsize(self.out_parquet),
                "manifest_bytes": manifest_bytes, **self._stats(run, groups, spans)}

    def _write(self, run):
        """Cut the sorted batches into row groups and write them: one `RowGroup` each."""
        cutter = RowGroupCutter(self.config.row_group_size, self._target_bytes())
        groups = []

        def prepared_groups():
            for batch in run.batches:
                if batch.num_rows:
                    yield from cutter.push(self._prepare(pa.Table.from_batches([batch]), run))
            yield from cutter.finish()

        def output_groups():
            written = 0
            for chunk in prepared_groups():
                hilbert = chunk.column(HILBERT_COLUMN)
                extent = (int(chunk.column(EXTENT_COLUMN).to_numpy(zero_copy_only=False).max())
                          if EXTENT_COLUMN in chunk.column_names else None)
                level = chunk.column(LEVEL_COLUMN)[0].as_py()
                out = self._output(chunk, run)
                groups.append(RowGroup(level, hilbert[0].as_py(), hilbert[-1].as_py(),
                                       written, len(out), extent))
                written += len(out)
                yield out

        write_parquet(self.out_parquet, self.config.encoding, output_groups())
        return groups

    def _output(self, chunk, run):
        """A row group as written: hidden columns dropped, the level kept as `lod_level`
        when asked for - renamed in place, so it sits after the attributes and before
        `geometry` - and the geometry built by the subclass."""
        out = chunk.drop_columns([c for c in _HIDDEN if c in chunk.column_names])
        if self.config.lod_column:
            out = out.rename_columns([LOD_COLUMN if n == LEVEL_COLUMN else n
                                      for n in out.column_names])
        else:
            out = out.drop_columns([LEVEL_COLUMN])
        return conform_to_source(self._geometry(out, run), run.source_schema,
                                 run.source_geometry, run.source_geo)

    def _layers(self, groups, spans):
        """One manifest layer per level, from its row groups. The NULL_LEVEL tail -
        unrenderable rows - is written but is in no layer."""
        layers = []
        for level in sorted({g.level for g in groups} - {NULL_LEVEL}):
            idxs = [i for i, g in enumerate(groups) if g.level == level]
            geom = [spans.span(i) for i in idxs]
            layers.append(make_layer(
                # The trailing sentinel bounds the last row group: this layer's largest
                # hilbert plus one, NOT the next layer's first, since layers restart low.
                [groups[i].hilbert_first for i in idxs] + [groups[idxs[-1]].hilbert_last + 1],
                [groups[i].row_start for i in idxs],
                spans=geom,
                row_counts=[groups[i].row_count for i in idxs],
                max_extent=([groups[i].max_extent for i in idxs]
                            if self.writes_extent else None),
                byte_length_verr=([spans.verr(i, s) for i, s in zip(idxs, geom)]
                                  if self.writes_vertex_err else None),
                attribute_spans=[list(col) for col in zip(*(spans.attrs(i) for i in idxs))]))
        return layers


def rows_in(groups):
    """Every row written."""
    return sum(g.row_count for g in groups)


def renderable_rows(groups):
    """Rows in a manifest layer: every row group but the NULL_LEVEL tail."""
    return sum(g.row_count for g in groups if g.level != NULL_LEVEL)
