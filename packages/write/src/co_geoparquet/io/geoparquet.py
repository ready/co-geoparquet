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


def geometry_column_of(names, metadata, geometry_column=None, wkb_fallback=False):
    """Which column holds the geometry, by one precedence rule.

    Explicit override, else GeoParquet's declared `primary_column`, else a literal
    `geometry`, else -- only when `wkb_fallback` -- a literal `wkb`, which is the
    plain-Parquet convention for a file with no `geo` metadata at all.

    Takes the names and metadata rather than a table or a path, because the callers differ
    only in where those come from: `read_geoparquet` has a decoded Table, the builders have
    a Parquet file's schema. The precedence itself lives here once -- it used to exist three
    times, and the third copy built a fake table so it could call the first.
    """
    if geometry_column is not None:
        if geometry_column not in names:
            raise ValueError(
                f"geometry column {geometry_column!r} not found; file has {list(names)}")
        return geometry_column

    meta = metadata or {}
    if GEO_METADATA_KEY in meta:
        primary = json.loads(meta[GEO_METADATA_KEY]).get("primary_column")
        if primary and primary in names:
            return primary
    if "geometry" in names:
        return "geometry"
    if wkb_fallback and "wkb" in names:
        return "wkb"
    raise ValueError(
        "no geometry column found: the input must be GeoParquet (a geometry column "
        "plus 'geo' file metadata), or pass geometry_column explicitly. "
        f"File has {list(names)}.")


def _find_geometry_column(table, geometry_column):
    return geometry_column_of(table.column_names, table.schema.metadata, geometry_column)


def _crs_is_crs84(crs):
    """Judge the TOP-LEVEL CRS identity only — never a nested value.

    GeoParquet 1.1 specifies `crs` as PROJJSON, a nested dict. A *projected*
    CRS's PROJJSON embeds its geographic base under `base_crs` — Web Mercator's
    base_crs is literally EPSG:4326 — so a naive substring/recursive search over
    the whole blob would match "4326" inside a projected CRS and wrongly accept
    it. Only the dict's own top-level `id` (or, failing that, `type`/`name`)
    counts; `base_crs`, `conversion`, etc. are never inspected.
    """
    if isinstance(crs, str):
        return any(marker in crs for marker in _ACCEPTED_CRS_MARKERS)

    if isinstance(crs, dict):
        # A projected CRS is precisely what must not pass, regardless of what
        # its base_crs says.
        if crs.get("type") == "ProjectedCRS":
            return False
        ident = crs.get("id")
        if isinstance(ident, dict):
            authority = ident.get("authority")
            code = ident.get("code")
            if authority == "OGC" and code == "CRS84":
                return True
            if authority == "EPSG" and code in (4326, "4326"):
                return True
            return False
        # Lenient fallback: no usable `id`, but a plain geographic CRS whose
        # name says WGS 84.
        if crs.get("type") == "GeographicCRS" and "WGS 84" in str(crs.get("name", "")):
            return True
        return False

    return False


def _check_crs(table, col):
    """Reject any declared CRS other than OGC:CRS84 / EPSG:4326.

    Accepts: no `geo` metadata, no per-column entry, an explicit `null`/`None`
    (per the GeoParquet spec, absent-or-null both mean CRS84), a CRS string
    naming CRS84/4326, or a PROJJSON dict whose own top-level identity is
    CRS84/4326 (see `_crs_is_crs84`). Anything else — most commonly a projected
    CRS such as EPSG:3857 — is rejected: this pipeline assumes lon/lat degrees
    (core/quantize.py's lonlat_to_xy does no reprojection) and would otherwise
    silently quantize projected coordinates into garbage.
    """
    meta = table.schema.metadata or {}
    if GEO_METADATA_KEY not in meta:
        return
    geo = json.loads(meta[GEO_METADATA_KEY])
    crs = geo.get("columns", {}).get(col, {}).get("crs")
    if crs is None:
        return
    if _crs_is_crs84(crs):
        return
    raise ValueError(
        f"input CRS {crs!r} is not supported: co-geoparquet assumes lon/lat degrees "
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
