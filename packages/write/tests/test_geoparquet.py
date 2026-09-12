"""Geometry-column selection and CRS validation: the two rules every read path
applies. Tested directly against `geometry_column_of` and `_check_crs` -- the
functions themselves, not through a decode path (there is no whole-file decode
path any more; the streaming reader is Task 9/10's, and calls these same rules
on every path).
"""
import json

import pyarrow as pa
import pytest

from co_geoparquet.io.reader import _check_crs, geometry_column_of


def _meta_with_crs(crs):
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": crs}}}
    table = pa.table({"geometry": pa.array([b""], type=pa.binary())}
                     ).replace_schema_metadata({"geo": json.dumps(meta)})
    return table.schema.metadata


# ---------------------------------------------------------------------------
# geometry-column precedence
# ---------------------------------------------------------------------------

def test_rejects_a_file_with_no_geometry_column():
    # Not just "geometry": that substring also appears in the explicit-override
    # branch's message ("geometry column {name!r} not found"), so a match this
    # loose would pass even if precedence somehow routed through that branch.
    with pytest.raises(ValueError, match="no geometry column found"):
        geometry_column_of(["lon", "lat"], None)


def test_named_geometry_column_is_honoured():
    """An explicit override wins even when it is not named `geometry`."""
    assert geometry_column_of(["geom", "other"], None, geometry_column="geom") == "geom"


def test_explicit_override_must_exist_in_the_file():
    # "geom" alone is a substring of "geometry", so it also matches the
    # fallthrough's "no geometry column found" message -- removing the
    # explicit-override check entirely (io/reader.py's `geometry_column_of`) would still
    # raise (via the fallthrough) and this would keep passing. Anchor on the
    # explicit branch's own wording instead.
    with pytest.raises(ValueError, match="geometry column 'geom' not found"):
        geometry_column_of(["other"], None, geometry_column="geom")


def test_declared_primary_column_wins_over_a_literal_geometry_name():
    """GeoParquet's own `primary_column` takes precedence over the `geometry`
    convention when both are present and name different columns."""
    meta = {b"geo": json.dumps({"primary_column": "geom"}).encode()}
    assert geometry_column_of(["geometry", "geom"], meta) == "geom"


def test_literal_geometry_name_is_used_with_no_geo_metadata():
    assert geometry_column_of(["geometry", "other"], None) == "geometry"


def test_wkb_fallback_only_applies_when_requested():
    """`wkb` is the plain-Parquet convention -- only honoured when the caller
    opts in, never by default."""
    with pytest.raises(ValueError, match="no geometry column found"):
        geometry_column_of(["wkb", "other"], None)
    assert geometry_column_of(["wkb", "other"], None, wkb_fallback=True) == "wkb"


# ---------------------------------------------------------------------------
# CRS validation
# ---------------------------------------------------------------------------

def test_crs84_input_is_accepted():
    """An explicit CRS84 declaration by name (the "OGC:CRS84" string form) is
    accepted."""
    _check_crs(_meta_with_crs("OGC:CRS84"), "geometry")  # must not raise


def test_epsg_4326_string_is_accepted():
    """A bare "EPSG:4326" string -- as opposed to "OGC:CRS84" or a PROJJSON dict --
    is also accepted; `_crs_is_crs84` has an explicit substring branch for it."""
    _check_crs(_meta_with_crs("EPSG:4326"), "geometry")  # must not raise


def test_no_geo_metadata_at_all_is_accepted():
    """Per the GeoParquet spec, no `geo` key on the schema means CRS84 -- this is
    the shape this package's own plain-Parquet-with-a-`wkb`-column convention has,
    and it must not be rejected just for carrying no metadata."""
    table = pa.table({"geometry": pa.array([b""], type=pa.binary())})
    _check_crs(table.schema.metadata, "geometry")  # must not raise


def test_explicit_null_crs_is_accepted():
    """Per the GeoParquet spec, an explicit `"crs": null` means CRS84 too --
    absent and null are equivalent, and the `columns` block being present at all
    with a null `crs` must not be rejected."""
    _check_crs(_meta_with_crs(None), "geometry")  # must not raise


def test_projected_crs_input_is_rejected():
    """A projected CRS (e.g. EPSG:3857 metres) would silently quantize into garbage
    if not caught here — core/quantize.py's lonlat_to_xy assumes lon/lat degrees."""
    with pytest.raises(ValueError, match="not supported"):
        _check_crs(_meta_with_crs("EPSG:3857"), "geometry")


def test_projjson_projected_crs_is_rejected():
    """The regression test for the PROJJSON substring-match bug: EPSG:3857's PROJJSON
    embeds its geographic base_crs, which is literally EPSG:4326 — a naive search over
    the whole serialized blob would match "4326" inside it and wrongly accept a
    projected CRS. Only the dict's own top-level `id`/`type` may decide this, never a
    nested value, and `type == "ProjectedCRS"` must be rejected outright."""
    crs = {"type": "ProjectedCRS", "name": "WGS 84 / Pseudo-Mercator",
           "base_crs": {"type": "GeographicCRS", "name": "WGS 84",
                        "id": {"authority": "EPSG", "code": 4326}},
           "conversion": {"name": "Popular Visualisation Pseudo-Mercator"},
           "id": {"authority": "EPSG", "code": 3857}}
    with pytest.raises(ValueError, match="not supported"):
        _check_crs(_meta_with_crs(crs), "geometry")


def test_projjson_wgs84_geographic_crs_is_accepted():
    crs = {"type": "GeographicCRS", "name": "WGS 84",
           "id": {"authority": "EPSG", "code": 4326}}
    _check_crs(_meta_with_crs(crs), "geometry")  # must not raise


def test_projjson_ogc_crs84_is_accepted():
    crs = {"type": "GeographicCRS", "name": "WGS 84 (CRS84)",
           "id": {"authority": "OGC", "code": "CRS84"}}
    _check_crs(_meta_with_crs(crs), "geometry")  # must not raise
