"""A WKB view of the build input.

Every read of the source decodes WKB: `GeoParquetReader.depth` and the geometry
builder's batches go through `GeoArrowGeometry.from_wkb`, and the DuckDB scans
(`lod.features_sql`, `build/point_builder.py`) call `ST_GeomFromWKB(col::BLOB)`: the
cast is a no-op on a plain WKB column and turns a column with the Parquet GEOMETRY or
GEOGRAPHY logical type (GeoParquet 2.0), which DuckDB always reads as GEOMETRY, back into
its WKB, so both forms take the same path without a copy. DuckDB
cannot read a GeoArrow-encoded column as GEOMETRY at all (DuckDB 2.0.1: "Unimplemented
type for cast (STRUCT(x DOUBLE, y DOUBLE)[][] -> GEOMETRY)"), so the SQL scans
cannot take one either.

`wkb_input` keeps that single read path. A WKB input is used as it is. A
GeoArrow-encoded input is streamed, one row group at a time, into a temporary
WKB GeoParquet under `spill_dir` (or the system temp dir), the build reads that,
and the copy is removed when the build ends, failed or not. The copy costs one
pass over the input; the build already makes several.
"""
from __future__ import annotations

import contextlib
import json
import shutil
import tempfile
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

from .reader import geometry_column_of

#: GeoParquet 1.1 native encodings; each names its geoarrow-pyarrow type constructor.
_NATIVE = ("point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon")


def _is_wkb(field: pa.Field) -> bool:
    t = field.type
    if isinstance(t, pa.ExtensionType):
        t = t.storage_type
    return pa.types.is_binary(t) or pa.types.is_large_binary(t)


def _encoding(schema: pa.Schema, column: str) -> str | None:
    raw = (schema.metadata or {}).get(b"geo")
    if not raw:
        return None
    try:
        return (json.loads(raw)["columns"][column].get("encoding") or "").lower() or None
    except (KeyError, TypeError, ValueError):
        return None


def _coords(storage_type: pa.DataType) -> pa.DataType:
    """The innermost coordinate type: a struct (separated) or a fixed-size list
    (interleaved), under however many list levels the encoding nests."""
    t = storage_type
    while pa.types.is_list(t) or pa.types.is_large_list(t):
        t = t.value_type
    return t


def _geoarrow_type(encoding: str, storage_type: pa.DataType):
    import geoarrow.pyarrow as ga

    coords = _coords(storage_type)
    if pa.types.is_struct(coords):
        # Separated: the struct's field names say which dimensions there are.
        coord_type, dims = ga.CoordType.SEPARATED, "".join(f.name for f in coords).lower()
    elif pa.types.is_fixed_size_list(coords):
        # Interleaved: only the width is known, and 3 is read as XYZ (the GeoArrow default).
        coord_type, dims = ga.CoordType.INTERLEAVED, "xyzm"[:coords.list_size]
    else:
        raise ValueError(f"geometry column has GeoArrow encoding {encoding!r} but its "
                         f"coordinates are {coords}, not a struct or a fixed-size list")
    dimensions = {"xy": ga.Dimensions.XY, "xyz": ga.Dimensions.XYZ,
                  "xym": ga.Dimensions.XYM, "xyzm": ga.Dimensions.XYZM}.get(dims)
    if dimensions is None:
        raise ValueError(f"geometry coordinates {coords} have unsupported dimensions {dims!r}")
    return (getattr(ga, encoding)()
            .with_coord_type(coord_type)
            .with_dimensions(dimensions))


def _to_wkb(column: pa.Array, gtype) -> pa.Array:
    import geoarrow.pyarrow as ga

    storage = column.storage if isinstance(column.type, pa.ExtensionType) else column
    return ga.as_wkb(gtype.wrap_array(storage)).storage


@contextlib.contextmanager
def wkb_input(src, *, geometry_column: str | None = None, spill_dir=None):
    """Yield a path whose geometry column is WKB: `src` itself, or a temporary copy.

    The copy keeps every other column and the row order (one output row group per
    input row group), and its `geo` metadata is the input's with the column's
    `encoding` set to `WKB`, so the CRS check and the column lookup see the same file.
    """
    src = Path(src)
    schema = pq.read_schema(src)
    column = geometry_column_of(schema.names, schema.metadata, geometry_column,
                                wkb_fallback=True)
    field = schema.field(column)
    if _is_wkb(field):
        yield src
        return

    encoding = _encoding(schema, column)
    if encoding not in _NATIVE:
        raise ValueError(
            f"{src}: geometry column {column!r} is neither WKB nor a GeoArrow encoding "
            f"declared in the file's `geo` metadata (encoding {encoding!r}, type {field.type})")
    storage_type = (field.type.storage_type if isinstance(field.type, pa.ExtensionType)
                    else field.type)
    gtype = _geoarrow_type(encoding, storage_type)

    geo = json.loads(schema.metadata[b"geo"])
    geo["columns"][column]["encoding"] = "WKB"
    index = schema.get_field_index(column)
    out_schema = schema.set(index, pa.field(column, pa.binary(), nullable=field.nullable))
    out_schema = out_schema.with_metadata({**schema.metadata, b"geo": json.dumps(geo).encode()})

    tmpdir = Path(tempfile.mkdtemp(prefix="cogp-wkb-input-",
                                   dir=str(spill_dir) if spill_dir else None))
    try:
        path = tmpdir / f"{src.stem}.wkb.parquet"
        pf = pq.ParquetFile(src)
        with pq.ParquetWriter(path, out_schema) as writer:
            for i in range(pf.num_row_groups):
                table = pf.read_row_group(i)
                wkb = pa.chunked_array([_to_wkb(c, gtype) for c in table.column(index).chunks],
                                       type=pa.binary())
                table = table.set_column(index, out_schema.field(index), wkb)
                writer.write_table(table.cast(out_schema))
        yield path
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
