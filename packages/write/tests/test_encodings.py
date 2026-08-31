"""GeoParquet output, in either of two encodings: `"geoarrow"` (default) or
`"wkb"`. GeoArrow is the default because the renderer (deck.gl via
`@geoarrow/deck.gl-layers`) reads it natively and it is smaller; WKB exists for
tooling that only understands plain WKB geometry. Both are valid GeoParquet.

WKB changes the manifest's column model: GeoArrow has two coordinate leaves
(`geometry.x`, `geometry.y`), WKB has one binary leaf (`geometry`), so there is
nothing for `byte_offset_y` to address. See `manifest.format._GEOM_FIELDS` /
`_WKB_BASE_FIELDS` and `docs/FORMAT.md`.

DuckDB round-trips of both encodings (WKB via core `spatial`'s
`ST_GeometryType`, GeoArrow via the `duck_geoarrow` community extension's
`ST_GeomFromGeoArrowPoint`) were verified manually rather than as an automated
test here, to avoid a network-dependent `INSTALL ... FROM community` in the
suite - see the task-9 report for the exact commands and output.
"""
import json

import pyarrow.parquet as pq
import pytest

from cogp.manifest.format import _BASE_FIELDS, _WKB_BASE_FIELDS, read_manifest
from cogp.pipeline import BuildConfig, FeatureConfig, VertexConfig


def test_geoarrow_output_has_a_struct_geometry_column(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert "geometry" in s.names
    t = s.field("geometry").type
    assert str(t.field(0).type) == "double" and str(t.field(1).type) == "double"


def test_geoarrow_output_carries_geo_file_metadata(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    meta = pq.ParquetFile(r.parquet).metadata.metadata
    assert b"geo" in meta
    assert json.loads(meta[b"geo"])["primary_column"] == "geometry"


def test_manifest_header_records_the_encoding(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    assert read_manifest(str(r.manifest)).header["encoding"] == "geoarrow"


def test_wkb_output_has_a_binary_geometry_column(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb")
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert "geometry" in s.names
    assert str(s.field("geometry").type) in ("binary", "large_binary")


def test_wkb_output_carries_geo_file_metadata_with_wkb_encoding(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb")
    meta = pq.ParquetFile(r.parquet).metadata.metadata
    assert b"geo" in meta
    geo = json.loads(meta[b"geo"])
    assert geo["primary_column"] == "geometry"
    assert geo["columns"]["geometry"]["encoding"] == "WKB"


def test_invalid_encoding_raises_naming_the_accepted_values(tmp_path, geoparquet_points):
    import cogp
    with pytest.raises(ValueError, match="geoarrow.*wkb|wkb.*geoarrow"):
        cogp.build(geoparquet_points, tmp_path / "z.parquet", encoding="shapefile")


def test_both_entry_points_default_to_the_same_encoding(tmp_path, geoparquet_points):
    """A previous version of this codebase had a knob (`layout`) that resolved
    differently depending on whether you called the top-level function or built
    a config directly. `cogp.build()` forwards `encoding` straight into the
    config it constructs rather than re-deriving it, so there is only one
    default to drift - this pins that down."""
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet")
    assert read_manifest(str(r.manifest)).header["encoding"] == "geoarrow"

    cfg = FeatureConfig(out_parquet=tmp_path / "d.parquet", out_manifest=tmp_path / "d.gpqm")
    assert cfg.encoding == "geoarrow"
    assert cfg.encoding == read_manifest(str(r.manifest)).header["encoding"]

    assert BuildConfig(out_parquet=tmp_path / "x", out_manifest=tmp_path / "y").encoding \
        == "geoarrow"
    assert VertexConfig(out_parquet=tmp_path / "x", out_manifest=tmp_path / "y").encoding \
        == "geoarrow"


# --- Part 2's hard part: the manifest's column model differs by encoding ---

def test_geoarrow_manifest_has_the_xy_field_pair_and_not_the_geom_pair(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "g.parquet", encoding="geoarrow")
    m = read_manifest(str(r.manifest))
    assert set(m.header["fields"]) == {n for n, _ in _BASE_FIELDS}
    assert "byte_offset_geom" not in m.header["fields"]
    assert "byte_offset_y" in m.header["fields"]


def test_wkb_manifest_has_the_geom_field_pair_and_not_the_xy_pair(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb")
    m = read_manifest(str(r.manifest))
    assert set(m.header["fields"]) == {n for n, _ in _WKB_BASE_FIELDS}
    assert "byte_offset_geom" in m.header["fields"]
    assert "byte_offset_x" not in m.header["fields"]
    assert "byte_offset_y" not in m.header["fields"]
    for layer in m.layers:
        assert layer.has_geom_field()


def test_wkb_manifests_byte_ranges_point_at_the_real_geometry_column(tmp_path, geoparquet_points):
    import cogp
    r = cogp.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb",
                   row_group_size=500)
    m = read_manifest(str(r.manifest))
    md = pq.ParquetFile(r.parquet).metadata
    gi = md.schema.names.index("geometry")
    truth = {(md.row_group(i).column(gi).data_page_offset,
              md.row_group(i).column(gi).total_compressed_size)
             for i in range(md.num_row_groups)}
    for layer in m.layers:
        for o, n in zip(layer.byte_offset_geom.tolist(), layer.byte_length_geom.tolist()):
            assert (o, n) in truth


def test_both_encodings_round_trip_through_read_manifest(tmp_path, geoparquet_points):
    import cogp
    for enc in ("geoarrow", "wkb"):
        r = cogp.build(geoparquet_points, tmp_path / f"{enc}.parquet", encoding=enc)
        m = read_manifest(str(r.manifest))
        assert m.header["encoding"] == enc
        assert len(m.layers) > 0
        for layer in m.layers:
            assert len(layer.hilbert_start) == len(layer.row_count) + 1


def test_geoarrow_output_and_manifest_are_unchanged_by_the_encoding_parameter(tmp_path, geoparquet_points):
    """The default path must stay byte-identical to what it produced before
    the `encoding` parameter existed - this is what keeps the migration-parity
    test (geoparquet-tiling repo) valid."""
    import cogp
    r_default = cogp.build(geoparquet_points, tmp_path / "default.parquet")
    r_explicit = cogp.build(geoparquet_points, tmp_path / "explicit.parquet",
                            encoding="geoarrow")
    assert (tmp_path / "default.parquet").read_bytes() == \
           (tmp_path / "explicit.parquet").read_bytes()

    # The manifests differ only in the `parquet` header key (the companion
    # file's basename) - everything else, including every layer array, agrees.
    md, me = read_manifest(str(r_default.manifest)), read_manifest(str(r_explicit.manifest))
    assert {k: v for k, v in md.header.items() if k != "parquet"} == \
           {k: v for k, v in me.header.items() if k != "parquet"}
    assert len(md.layers) == len(me.layers)
    for la, lb in zip(md.layers, me.layers):
        for f in ("hilbert_start", "row_start", "byte_offset_x", "byte_length_x",
                  "byte_offset_y", "byte_length_y", "row_count"):
            assert (getattr(la, f) == getattr(lb, f)).all(), f
