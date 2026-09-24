"""GeoParquet output, in either of two encodings: `"geoarrow"` (default) or
`"wkb"`. GeoArrow is the default because the renderer (deck.gl via
`@geoarrow/deck.gl-layers`) reads it natively and it is smaller; WKB exists for
tooling that only understands plain WKB geometry. Both are valid GeoParquet.

Manifest 0.2 gives both encodings the SAME column model: one geometry span,
`byte_offset_geom`/`byte_length_geom`, covering GeoArrow's adjacent
`geometry.x`/`geometry.y` leaf chunks or WKB's single binary leaf. (0.1 declared
two field sets for that one fetch.) See `manifest.format.FieldSet` and
`docs/FORMAT.md`.

DuckDB round-trips of both encodings (WKB via core `spatial`'s
`ST_GeometryType`, GeoArrow via the `duck_geoarrow` community extension's
`ST_GeomFromGeoArrowPoint`) were verified manually rather than as an automated
test here, to avoid a network-dependent `INSTALL ... FROM community` in the
suite - see the task-9 report for the exact commands and output.
"""
import json

import pyarrow.parquet as pq
import pytest

from co_geoparquet.manifest.format import FieldSet, Manifest
from co_geoparquet.pipeline import BuildConfig, FeatureConfig, VertexConfig


def test_geoarrow_output_has_a_struct_geometry_column(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "g.parquet")
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert "geometry" in s.names
    t = s.field("geometry").type
    assert str(t.field(0).type) == "double" and str(t.field(1).type) == "double"


def test_geoarrow_output_carries_geo_file_metadata(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "g.parquet")
    meta = pq.ParquetFile(r.parquet).metadata.metadata
    assert b"geo" in meta
    assert json.loads(meta[b"geo"])["primary_column"] == "geometry"


def test_manifest_header_records_the_encoding(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "g.parquet")
    assert Manifest.read(str(r.manifest)).header["encoding"] == "geoarrow"


def test_wkb_output_has_a_binary_geometry_column(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb")
    s = pq.ParquetFile(r.parquet).schema_arrow
    assert "geometry" in s.names
    assert str(s.field("geometry").type) in ("binary", "large_binary")


def test_wkb_output_carries_geo_file_metadata_with_wkb_encoding(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb")
    meta = pq.ParquetFile(r.parquet).metadata.metadata
    assert b"geo" in meta
    geo = json.loads(meta[b"geo"])
    assert geo["primary_column"] == "geometry"
    assert geo["columns"]["geometry"]["encoding"] == "WKB"


def test_invalid_encoding_raises_naming_the_accepted_values(tmp_path, geoparquet_points):
    import co_geoparquet
    with pytest.raises(ValueError, match="geoarrow.*wkb|wkb.*geoarrow"):
        co_geoparquet.build(geoparquet_points, tmp_path / "z.parquet", encoding="shapefile")


def test_both_entry_points_default_to_the_same_encoding(tmp_path, geoparquet_points):
    """A previous version of this codebase had a knob (`layout`) that resolved
    differently depending on whether you called the top-level function or built
    a config directly. `co_geoparquet.build()` forwards `encoding` straight into the
    config it constructs rather than re-deriving it, so there is only one
    default to drift - this pins that down."""
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "g.parquet")
    assert Manifest.read(str(r.manifest)).header["encoding"] == "geoarrow"

    cfg = FeatureConfig(out_parquet=tmp_path / "d.parquet", out_manifest=tmp_path / "d.gpqm")
    assert cfg.encoding == "geoarrow"
    assert cfg.encoding == Manifest.read(str(r.manifest)).header["encoding"]

    assert BuildConfig(out_parquet=tmp_path / "x", out_manifest=tmp_path / "y").encoding \
        == "geoarrow"
    assert VertexConfig(out_parquet=tmp_path / "x", out_manifest=tmp_path / "y").encoding \
        == "geoarrow"


# --- Part 2's hard part: the manifest's column model differs by encoding ---

def test_both_encodings_declare_the_one_02_field_set(tmp_path, geoparquet_points):
    """The point of 0.2: one span field set, whatever the encoding."""
    import co_geoparquet
    for enc in ("geoarrow", "wkb"):
        r = co_geoparquet.build(geoparquet_points, tmp_path / f"{enc}.parquet", encoding=enc)
        m = Manifest.read(str(r.manifest))
        assert m.header["fields"] == FieldSet.base().names, enc
        assert "byte_offset_x" not in m.header["fields"], enc
        assert "byte_offset_y" not in m.header["fields"], enc
        for layer in m.layers:
            assert layer.has_geom_field()
            assert layer.has_num_values()


def test_a_geoarrow_span_covers_both_coordinate_leaves(tmp_path, geoparquet_points):
    """GeoArrow's two leaves are written adjacently, which is why one span
    addresses both - and why 0.1's second pair was redundant."""
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "g.parquet", encoding="geoarrow",
                   row_group_size=500)
    m = Manifest.read(str(r.manifest))
    md = pq.ParquetFile(r.parquet).metadata
    paths = [md.schema.column(i).path for i in range(len(md.schema.names))]
    xi, yi = paths.index("geometry.x"), paths.index("geometry.y")
    truth = {(md.row_group(i).column(xi).data_page_offset,
              md.row_group(i).column(xi).total_compressed_size
              + md.row_group(i).column(yi).total_compressed_size)
             for i in range(md.num_row_groups)}
    for layer in m.layers:
        for o, n in zip(layer.byte_offset_geom.tolist(), layer.byte_length_geom.tolist()):
            assert (o, n) in truth


def test_wkb_manifests_byte_ranges_point_at_the_real_geometry_column(tmp_path, geoparquet_points):
    import co_geoparquet
    r = co_geoparquet.build(geoparquet_points, tmp_path / "w.parquet", encoding="wkb",
                   row_group_size=500)
    m = Manifest.read(str(r.manifest))
    md = pq.ParquetFile(r.parquet).metadata
    gi = md.schema.names.index("geometry")
    truth = {(md.row_group(i).column(gi).data_page_offset,
              md.row_group(i).column(gi).total_compressed_size)
             for i in range(md.num_row_groups)}
    for layer in m.layers:
        for o, n in zip(layer.byte_offset_geom.tolist(), layer.byte_length_geom.tolist()):
            assert (o, n) in truth


def test_both_encodings_round_trip_through_manifest_read(tmp_path, geoparquet_points):
    import co_geoparquet
    for enc in ("geoarrow", "wkb"):
        r = co_geoparquet.build(geoparquet_points, tmp_path / f"{enc}.parquet", encoding=enc)
        m = Manifest.read(str(r.manifest))
        assert m.header["encoding"] == enc
        assert len(m.layers) > 0
        for layer in m.layers:
            assert len(layer.hilbert_start) == len(layer.row_count) + 1


def test_geoarrow_output_and_manifest_are_unchanged_by_the_encoding_parameter(tmp_path, geoparquet_points):
    """The default path must stay byte-identical whether or not `encoding` is
    passed explicitly: `build()` forwards it into the config whose own default is
    the same "geoarrow", so there is no second resolution path to drift."""
    import co_geoparquet
    r_default = co_geoparquet.build(geoparquet_points, tmp_path / "default.parquet")
    r_explicit = co_geoparquet.build(geoparquet_points, tmp_path / "explicit.parquet",
                            encoding="geoarrow")
    assert (tmp_path / "default.parquet").read_bytes() == \
           (tmp_path / "explicit.parquet").read_bytes()

    # The manifests differ only in the `parquet` header key (the companion
    # file's basename) - everything else, including every layer array, agrees.
    md, me = Manifest.read(str(r_default.manifest)), Manifest.read(str(r_explicit.manifest))
    assert {k: v for k, v in md.header.items() if k != "parquet"} == \
           {k: v for k, v in me.header.items() if k != "parquet"}
    assert len(md.layers) == len(me.layers)
    for la, lb in zip(md.layers, me.layers):
        for f in ("hilbert_start", "row_start", "byte_offset_geom",
                  "byte_length_geom", "num_values", "row_count"):
            assert (getattr(la, f) == getattr(lb, f)).all(), f
