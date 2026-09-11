"""Geometry-column selection and CRS rules for GeoParquet input.

Input is GeoParquet and nothing else: a geometry column plus `geo` file metadata.
`geometry_column_of` picks the geometry column by one precedence rule, and
`_check_crs`/`_crs_is_crs84` reject anything but lon/lat degrees (OGC:CRS84 /
EPSG:4326). Both are rules the reader applies on every path.
"""
import json

GEO_METADATA_KEY = b"geo"

# Substrings that identify a declared CRS as OGC:CRS84 / EPSG:4326 (lon/lat degrees),
# the only CRS this pipeline understands: core/quantize.py's lonlat_to_xy quantizes
# degrees directly, with no reprojection step.
_ACCEPTED_CRS_MARKERS = ("CRS84", "4326")


def geometry_column_of(names, metadata, geometry_column=None, wkb_fallback=False):
    """Which column holds the geometry, by one precedence rule.

    Explicit override, else GeoParquet's declared `primary_column`, else a literal
    `geometry`, else -- only when `wkb_fallback` -- a literal `wkb`, which is the
    plain-Parquet convention for a file with no `geo` metadata at all.

    Takes the names and metadata rather than a table or a path: `GeoParquetReader.__init__`
    resolves this straight from the Parquet footer, before any row data is read or a
    connection opens. The precedence lives here once, checked by that one caller, rather
    than duplicated inline.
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


def _check_crs(metadata, col):
    """Reject any declared CRS other than OGC:CRS84 / EPSG:4326.

    Accepts: no `geo` metadata, no per-column entry, an explicit `null`/`None`
    (per the GeoParquet spec, absent-or-null both mean CRS84), a CRS string
    naming CRS84/4326, or a PROJJSON dict whose own top-level identity is
    CRS84/4326 (see `_crs_is_crs84`). Anything else — most commonly a projected
    CRS such as EPSG:3857 — is rejected: this pipeline assumes lon/lat degrees
    (core/quantize.py's lonlat_to_xy does no reprojection) and would otherwise
    silently quantize projected coordinates into garbage.
    """
    meta = metadata or {}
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
