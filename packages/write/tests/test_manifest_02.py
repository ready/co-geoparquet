"""Manifest 0.2: one geometry span per row group, `num_values`, footer-free header keys.

0.1 modelled GeoArrow geometry as two byte ranges (`byte_offset_x`/`byte_length_x`
plus the `_y` pair) and WKB as one (`byte_offset_geom`/`byte_length_geom`) - two
layouts for what a reader always fetched as a single range, since the `x` and `y`
leaves are written adjacently. 0.2 collapses both to that one span and adds the
`num_values` a reader needs to find the x/y boundary inside it by walking page
headers, plus the header keys (`bbox`, `geometry_types`, `codec`,
`parquet_schema`) that let a reader synthesize Parquet column metadata without
reading the footer at all.

These tests check the arithmetic against real written files - a span that merely
looks plausible is exactly the failure mode the 0.1 layout hid.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, Polygon, to_wkb

import co_geoparquet
from co_geoparquet.io.footer import geometry_schema_elements, schema_elements
from co_geoparquet.manifest.format import (_DILATED_FIELDS_02, _FIELDS_02, Layer, Manifest,
                                  read_manifest, write_manifest)

_WKB_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _points_src(path, n=400, seed=20250903):
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    t = pa.table({"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                       pa.binary())})
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_WKB_META)}), path)
    return path


def _polygons_src(path, n=200, seed=20250904):
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    t = pa.table({"geometry": pa.array(wkb, pa.binary())})
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_WKB_META)}), path)
    return path


@pytest.fixture
def point_artifact(tmp_path):
    src = _points_src(tmp_path / "points_src.parquet")
    out = tmp_path / "points.parquet"
    co_geoparquet.build(src, out, targets=(120, 260), row_group_size=64)
    return out, out.with_suffix(".gpqm")


@pytest.fixture
def point_wkb_artifact(tmp_path):
    src = _points_src(tmp_path / "points_src.parquet")
    out = tmp_path / "points_wkb.parquet"
    co_geoparquet.build(src, out, targets=(120, 260), row_group_size=64, encoding="wkb")
    return out, out.with_suffix(".gpqm")


@pytest.fixture
def polygon_artifact(tmp_path):
    src = _polygons_src(tmp_path / "polys_src.parquet")
    out = tmp_path / "polys.parquet"
    co_geoparquet.build(src, out, row_group_size=64, n_feature_levels=3, level_bytes=320)
    return out, out.with_suffix(".gpqm")


# ---------------------------------------------------------------------------
# Field sets
# ---------------------------------------------------------------------------

def test_the_02_field_set_is_the_same_for_both_encodings(point_artifact,
                                                          point_wkb_artifact):
    ga = read_manifest(str(point_artifact[1])).header["fields"]
    wkb = read_manifest(str(point_wkb_artifact[1])).header["fields"]
    assert ga == wkb == [n for n, _ in _FIELDS_02]


def test_a_geometry_manifest_adds_max_extent_and_nothing_else(polygon_artifact):
    m = read_manifest(str(polygon_artifact[1]))
    assert m.header["fields"] == [n for n, _ in _DILATED_FIELDS_02]
    assert m.header["fields"][:5] == [n for n, _ in _FIELDS_02]


@pytest.mark.parametrize("fixture", ["point_artifact", "point_wkb_artifact",
                                     "polygon_artifact"])
def test_the_removed_01_fields_are_gone_from_every_manifest(fixture, request):
    m = read_manifest(str(request.getfixturevalue(fixture)[1]))
    for gone in ("byte_offset_x", "byte_length_x", "byte_offset_y", "byte_length_y",
                 "bbox_xmin", "bbox_ymin", "bbox_xmax", "bbox_ymax"):
        assert gone not in m.header["fields"], gone


# ---------------------------------------------------------------------------
# The span and num_values, against the real file
# ---------------------------------------------------------------------------

def _leaf(md, path):
    for i in range(len(md.schema.names)):
        if md.schema.column(i).path == path:
            return i
    raise AssertionError(f"no leaf at {path!r}: {[md.schema.column(i).path for i in range(len(md.schema.names))]}")


def _row_group_index(m, layer_index, rg):
    """Absolute Parquet row-group index of layer `layer_index`'s row group `rg`.

    Layers are written in level order and row groups within a level in file
    order, so counting the row groups of every earlier layer gets there.
    """
    return sum(len(l.row_count) for l in m.layers[:layer_index]) + rg


def test_point_span_covers_exactly_the_x_and_y_leaves(point_artifact):
    parquet, manifest = point_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    xi, yi = _leaf(md, "geometry.x"), _leaf(md, "geometry.y")

    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            i = _row_group_index(m, li, rg)
            cx, cy = md.row_group(i).column(xi), md.row_group(i).column(yi)
            assert int(layer.byte_offset_geom[rg]) == cx.data_page_offset
            assert int(layer.byte_length_geom[rg]) == (
                cy.data_page_offset + cy.total_compressed_size - cx.data_page_offset)
            # The two leaves are adjacent, so the span is exactly their sum -
            # not merely a range that happens to contain them.
            assert int(layer.byte_length_geom[rg]) == (
                cx.total_compressed_size + cy.total_compressed_size)


def test_point_num_values_equals_the_row_count(point_artifact):
    """One coordinate per row for points: num_values is row_count, and it is the
    x leaf's own Parquet num_values, not a recomputation."""
    parquet, manifest = point_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    xi, yi = _leaf(md, "geometry.x"), _leaf(md, "geometry.y")
    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            i = _row_group_index(m, li, rg)
            assert int(layer.num_values[rg]) == md.row_group(i).column(xi).num_values
            assert int(layer.num_values[rg]) == md.row_group(i).column(yi).num_values
            assert int(layer.num_values[rg]) == int(layer.row_count[rg])


def test_wkb_span_covers_exactly_the_single_binary_leaf(point_wkb_artifact):
    parquet, manifest = point_wkb_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    gi = _leaf(md, "geometry")
    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            c = md.row_group(_row_group_index(m, li, rg)).column(gi)
            assert int(layer.byte_offset_geom[rg]) == c.data_page_offset
            assert int(layer.byte_length_geom[rg]) == c.total_compressed_size
            assert int(layer.num_values[rg]) == c.num_values == int(layer.row_count[rg])


def test_polygon_num_values_counts_vertices_not_rows(polygon_artifact):
    """A nested geometry leaf carries one value per VERTEX, so num_values is the
    row group's vertex count - the number the page walk must account for."""
    parquet, manifest = polygon_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    xi = md.schema.names.index("x")
    yi = md.schema.names.index("y")

    saw_more_than_rows = False
    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            i = _row_group_index(m, li, rg)
            cx, cy = md.row_group(i).column(xi), md.row_group(i).column(yi)
            assert int(layer.num_values[rg]) == cx.num_values == cy.num_values
            assert int(layer.byte_offset_geom[rg]) == cx.data_page_offset
            assert int(layer.byte_length_geom[rg]) == (
                cy.data_page_offset + cy.total_compressed_size - cx.data_page_offset)
            if int(layer.num_values[rg]) > int(layer.row_count[rg]):
                saw_more_than_rows = True
    assert saw_more_than_rows, "a polygon fixture must have more vertices than rows"


# ---------------------------------------------------------------------------
# The page-walk split contract
# ---------------------------------------------------------------------------

def _walk_pages(blob, want_values):
    """Where x's chunk ends inside a geometry span, by walking its page headers.

    The contract docs/FORMAT.md hands readers: Parquet page headers are
    self-describing thrift structs (`PageHeader`, with `compressed_page_size` and
    a per-page value count), so summing header length + compressed size until
    `want_values` values are accounted for lands exactly on the y leaf's
    `data_page_offset`. Implemented here with the writer's own thrift reader, so
    the test exercises the contract rather than restating the arithmetic that
    produced the manifest.
    """
    from co_geoparquet.io.footer import _Reader

    pos, seen, pages = 0, 0, 0
    while seen < want_values:
        r = _Reader(blob, pos)
        hdr = r.struct()
        header_len = r.pos - pos
        compressed = hdr[3]
        # field 5 is DataPageHeader (v1), field 8 DataPageHeaderV2; both carry
        # num_values as their own field 1.
        page_header = hdr.get(8) or hdr.get(5)
        assert page_header is not None, f"page at {pos} is not a data page: {sorted(hdr)}"
        seen += page_header[1]
        pos += header_len + compressed
        pages += 1
        assert pages < 10_000, "page walk did not terminate"
    return pos, pages


def test_the_page_walk_finds_the_x_y_boundary_inside_the_span(point_artifact):
    parquet, manifest = point_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    xi, yi = _leaf(md, "geometry.x"), _leaf(md, "geometry.y")
    raw = parquet.read_bytes()

    checked = 0
    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            i = _row_group_index(m, li, rg)
            off = int(layer.byte_offset_geom[rg])
            blob = raw[off:off + int(layer.byte_length_geom[rg])]
            split, _pages = _walk_pages(blob, int(layer.num_values[rg]))
            assert off + split == md.row_group(i).column(yi).data_page_offset
            assert split == md.row_group(i).column(xi).total_compressed_size
            checked += 1
    assert checked, "no row groups walked"


def test_the_page_walk_works_on_a_multi_page_polygon_span(polygon_artifact):
    """Nested geometry puts many values in a row group, so x's chunk can span
    several pages - which is the case the walk exists for."""
    parquet, manifest = polygon_artifact
    m = read_manifest(str(manifest))
    md = pq.ParquetFile(parquet).metadata
    yi = md.schema.names.index("y")
    raw = parquet.read_bytes()

    for li, layer in enumerate(m.layers):
        for rg in range(len(layer.row_count)):
            i = _row_group_index(m, li, rg)
            off = int(layer.byte_offset_geom[rg])
            blob = raw[off:off + int(layer.byte_length_geom[rg])]
            split, _pages = _walk_pages(blob, int(layer.num_values[rg]))
            assert off + split == md.row_group(i).column(yi).data_page_offset


# ---------------------------------------------------------------------------
# Header keys
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("fixture", ["point_artifact", "point_wkb_artifact",
                                     "polygon_artifact"])
def test_the_new_header_keys_are_present(fixture, request):
    parquet, manifest = request.getfixturevalue(fixture)
    m = read_manifest(str(manifest))
    assert m.header["version"] == "0.2"
    assert m.header["codec"] == "zstd"
    assert len(m.header["bbox"]) == 4
    w, s, e, n = m.header["bbox"]
    assert w <= e and s <= n
    assert isinstance(m.header["geometry_types"], list)
    assert m.header["geometry_types"]
    assert isinstance(m.header["parquet_schema"], list)


def test_the_point_pipeline_declares_its_geometry_type(point_artifact):
    m = read_manifest(str(point_artifact[1]))
    assert m.header["geometry_types"] == ["Point"]


def test_the_header_bbox_matches_the_geoparquet_geo_bbox(point_artifact):
    parquet, manifest = point_artifact
    m = read_manifest(str(manifest))
    geo = json.loads(pq.ParquetFile(parquet).schema_arrow.metadata[b"geo"])
    assert m.header["bbox"] == geo["columns"]["geometry"]["bbox"]


@pytest.mark.parametrize("fixture", ["point_artifact", "point_wkb_artifact",
                                     "polygon_artifact"])
def test_parquet_schema_is_the_files_own_geometry_subtree(fixture, request):
    """Copied from the footer, not reconstructed: it must equal what a thrift
    read of the written file produces for the same subtree."""
    parquet, manifest = request.getfixturevalue(fixture)
    m = read_manifest(str(manifest))
    assert m.header["parquet_schema"] == geometry_schema_elements(parquet)


def test_parquet_schema_is_a_self_contained_hyparquet_schema(point_artifact):
    """Element 0 is the root (hyparquet indexes its schema list from the root),
    it declares exactly the one geometry child, and the leaves are the x/y
    doubles a reader will assign column chunks to."""
    parquet, manifest = point_artifact
    els = read_manifest(str(manifest)).header["parquet_schema"]
    assert els[0]["num_children"] == 1
    assert "type" not in els[0], "the root is a group, not a leaf"
    assert els[1]["name"] == "geometry"
    leaves = [e for e in els if "type" in e]
    assert [e["name"] for e in leaves] == ["x", "y"]
    assert [e["type"] for e in leaves] == ["DOUBLE", "DOUBLE"]
    assert {e["repetition_type"] for e in els[1:]} <= {"REQUIRED", "OPTIONAL", "REPEATED"}


def test_parquet_schema_omits_the_files_other_columns(tmp_path):
    """`lod_level` is deliberately outside the span and outside the schema: the
    layer index IS the level, so a reader must never read that column.

    Built with `lod_column=True` on purpose - that is the only build where the
    column is in the Parquet at all now, so it is the only one where "the
    manifest omits it" says anything. (A default build has nothing to omit; see
    tests/test_lod_column_optin.py.)"""
    src = _points_src(tmp_path / "points_src.parquet")
    parquet = tmp_path / "points_lodcol.parquet"
    co_geoparquet.build(src, parquet, targets=(120, 260), row_group_size=64, lod_column=True)
    els = read_manifest(str(parquet.with_suffix(".gpqm"))).header["parquet_schema"]
    assert "lod_level" not in [e["name"] for e in els]
    assert "lod_level" in [e["name"] for e in schema_elements(parquet)]


def test_parquet_schema_for_wkb_is_one_byte_array_leaf(point_wkb_artifact):
    els = read_manifest(str(point_wkb_artifact[1])).header["parquet_schema"]
    assert len(els) == 2
    assert els[1]["name"] == "geometry"
    assert els[1]["type"] == "BYTE_ARRAY"


def test_parquet_schema_for_a_polygon_keeps_the_full_list_nesting(polygon_artifact):
    """Depth-3 nesting (rings of vertices) is what a reader must rebuild to
    assemble the column, so every intermediate group element is carried."""
    els = read_manifest(str(polygon_artifact[1])).header["parquet_schema"]
    assert els[1]["name"] == "geometry"
    assert els[1]["converted_type"] == "LIST"
    assert els[1]["logical_type"] == {"type": "LIST"}
    repeated = [e for e in els if e.get("repetition_type") == "REPEATED"]
    assert len(repeated) == 2, "a polygon is two list levels above the vertex struct"
    leaves = [e for e in els if "type" in e]
    assert [e["name"] for e in leaves] == ["x", "y"]


# ---------------------------------------------------------------------------
# gzip determinism
# ---------------------------------------------------------------------------

def _tiny_manifest(header=None):
    n = 3
    return Manifest(header=header or {"version": "0.2", "order": 31},
                    layers=[Layer(
                        hilbert_start=np.arange(n + 1, dtype=np.int64) * 10,
                        row_start=np.arange(n, dtype=np.int64) * 5,
                        row_count=np.full(n, 5, dtype=np.int32),
                        byte_offset_geom=np.arange(n, dtype=np.int64) * 100,
                        byte_length_geom=np.full(n, 90, dtype=np.int32),
                        num_values=np.full(n, 5, dtype=np.int32))])


def test_identical_content_is_identical_bytes(tmp_path):
    """`write_manifest` gzips with mtime=0 through a plain file object, so
    neither the clock nor the output filename reaches the gzip header - two
    manifests with the same content are the same bytes, whatever they are
    called and whenever they are written."""
    a, b = tmp_path / "a.gpqm", tmp_path / "differently-named-b.gpqm"
    write_manifest(_tiny_manifest(), str(a), fields=_FIELDS_02)
    write_manifest(_tiny_manifest(), str(b), fields=_FIELDS_02)
    assert a.read_bytes() == b.read_bytes()


def test_the_gzip_mtime_field_is_zero(tmp_path):
    p = tmp_path / "m.gpqm"
    write_manifest(_tiny_manifest(), str(p), fields=_FIELDS_02)
    raw = p.read_bytes()
    assert raw[:2] == b"\x1f\x8b"
    assert raw[4:8] == b"\x00\x00\x00\x00", "MTIME must be 0, not the clock"
    assert not raw[3] & 0x08, "FNAME must not be set"


# ---------------------------------------------------------------------------
# 0.1 still reads
# ---------------------------------------------------------------------------

def test_the_legacy_01_fixture_still_reads():
    from pathlib import Path
    root = Path(__file__).resolve().parents[3]
    m = read_manifest(str(root / "conformance" / "fixtures" / "small_points.gpqm"))
    assert m.header["fields"] == ["row_start", "byte_offset_x", "byte_length_x",
                                  "byte_offset_y", "byte_length_y", "row_count"]
    layer = m.layers[0]
    assert layer.has_legacy_xy()
    assert not layer.has_num_values()
    # A 0.1 layer's span is derivable, which is exactly what a 0.2 reader does
    # with one: [byte_offset_x, byte_offset_y + byte_length_y).
    assert np.all(layer.byte_offset_y >= layer.byte_offset_x)


def test_a_01_manifest_round_trips_through_read_then_write(tmp_path):
    from pathlib import Path
    root = Path(__file__).resolve().parents[3]
    src = root / "conformance" / "fixtures" / "small_points.gpqm"
    out = tmp_path / "again.gpqm"
    m = read_manifest(str(src))
    write_manifest(m, str(out))
    got = read_manifest(str(out))
    assert got.header == m.header
    for f in m.header["fields"]:
        assert np.array_equal(getattr(got.layers[0], f), getattr(m.layers[0], f)), f
