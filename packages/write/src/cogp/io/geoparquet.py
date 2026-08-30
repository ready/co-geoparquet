"""Read a GeoParquet file into the arrays the build path needs.

Input is GeoParquet and nothing else: a geometry column plus `geo` file metadata.
The column's GeoArrow nesting depth selects the row grain — depth 0 is a point and
occupies one row, depth 1 or more is a line or polygon and is chunked across rows
by vertex level — so the caller never picks a pipeline.
"""
import json
from dataclasses import dataclass

import numpy as np
import pyarrow.parquet as pq

from .prepare import _coords_and_counts, geometry_depth

GEO_METADATA_KEY = b"geo"

# Substrings that identify a declared CRS as OGC:CRS84 / EPSG:4326 (lon/lat degrees),
# the only CRS this pipeline understands: core/quantize.py's lonlat_to_xy quantizes
# degrees directly, with no reprojection step.
_ACCEPTED_CRS_MARKERS = ("CRS84", "4326")


@dataclass(frozen=True)
class GeoSource:
    """Decoded geometry plus the table it came from."""
    x: np.ndarray            # longitude, one entry per vertex
    y: np.ndarray            # latitude, one entry per vertex
    counts: np.ndarray       # vertices per feature
    depth: int               # 0 point, 1 line, 2 polygon
    table: object            # the full pyarrow Table, geometry column included
    geometry_column: str


def _find_geometry_column(table, geometry_column):
    if geometry_column is not None:
        if geometry_column not in table.column_names:
            raise ValueError(
                f"geometry column {geometry_column!r} not found; "
                f"file has {table.column_names}")
        return geometry_column

    meta = table.schema.metadata or {}
    if GEO_METADATA_KEY in meta:
        primary = json.loads(meta[GEO_METADATA_KEY]).get("primary_column")
        if primary and primary in table.column_names:
            return primary
    if "geometry" in table.column_names:
        return "geometry"
    raise ValueError(
        "no geometry column found: the input must be GeoParquet (a geometry column "
        "plus 'geo' file metadata), or pass geometry_column explicitly. "
        f"File has {table.column_names}.")


def _check_crs(table, col):
    """Reject any declared CRS other than OGC:CRS84 / EPSG:4326.

    Accepts: no `geo` metadata, no per-column entry, an explicit `null`/`None`
    (per the GeoParquet spec, absent-or-null both mean CRS84), or a CRS value
    whose string form mentions "CRS84" or "4326". Anything else — most commonly
    a projected CRS such as EPSG:3857 — is rejected: this pipeline assumes
    lon/lat degrees (core/quantize.py's lonlat_to_xy does no reprojection) and
    would otherwise silently quantize projected coordinates into garbage.
    """
    meta = table.schema.metadata or {}
    if GEO_METADATA_KEY not in meta:
        return
    geo = json.loads(meta[GEO_METADATA_KEY])
    crs = geo.get("columns", {}).get(col, {}).get("crs")
    if crs is None:
        return
    if any(marker in str(crs) for marker in _ACCEPTED_CRS_MARKERS):
        return
    raise ValueError(
        f"input CRS {crs!r} is not supported: cogp assumes lon/lat degrees "
        "(OGC:CRS84 / EPSG:4326). Reproject before building, e.g. in DuckDB: "
        "ST_Transform(geom, 'EPSG:3857', 'EPSG:4326')."
    )


def read_geoparquet(path, geometry_column=None):
    """Decode a GeoParquet file to coordinates, vertex counts and row grain."""
    table = pq.read_table(path)
    col = _find_geometry_column(table, geometry_column)
    _check_crs(table, col)
    wkb = np.asarray(table.column(col).to_pylist(), dtype=object)
    if len(wkb) == 0:
        raise ValueError(f"{path}: geometry column {col!r} is empty")
    x, y, counts = _coords_and_counts(wkb)
    return GeoSource(x=x, y=y, counts=counts, depth=geometry_depth(wkb),
                     table=table, geometry_column=col)
