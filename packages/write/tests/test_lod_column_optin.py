"""`lod_level` is an opt-in output column, not a fixture of every artifact.

Every pipeline used to append a `lod_level: uint8` column to the output Parquet.
Manifest 0.2 made that column dead weight for this format's own reader: the layer
index IS the level (a row group never straddles one) and the geometry span
deliberately excludes it, so the reader never fetches it. Adding a column to
someone else's data for a reader that does not read it is the wrong default, so it
is now written only when asked for - `lod_column=True`, `co-geoparquet build --lod-column` -
for a consumer that wants LOD filtering in a plain GeoParquet reader
(`WHERE lod_level <= 1`).

What must NOT change when the column is off: the row ORDER and the row-group
boundaries, both still decided by the level internally (the numpy `level` array
in-memory, the `ORDER BY` key streaming). Pinned here by building the same input
both ways and comparing the geometry values and every manifest array that is not
a byte offset - the offsets legitimately move, because a column left out of the
file is bytes the geometry chunks no longer sit behind.

The streaming/in-memory byte-identity guarantee is exercised in BOTH modes by
`test_stream_geoarrow_geoparquet.py` and `test_vertex_streaming_byte_identity.py`,
which are parametrized on `lod_column` rather than duplicated here.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, Polygon, to_wkb

import co_geoparquet
from co_geoparquet.cli import main
from co_geoparquet.manifest.format import read_manifest

_GEO_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


def _write(path, columns):
    t = pa.table(columns).replace_schema_metadata({"geo": json.dumps(_GEO_META)})
    pq.write_table(t, path)
    return path


def _points_src(path, n=4_000, seed=7, extra=None):
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    columns = {"geometry": pa.array([to_wkb(Point(a, b)) for a, b in zip(lon, lat)],
                                    pa.binary())}
    columns.update(extra or {})
    return _write(path, columns)


def _polygons_src(path, n=400, seed=11, extra=None):
    rng = np.random.default_rng(seed)
    wkb = []
    for _ in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        s = 10 ** rng.uniform(-4, -2.0)
        wkb.append(to_wkb(Polygon([(cx, cy), (cx, cy + s), (cx + s, cy + s),
                                   (cx + s, cy), (cx, cy)])))
    columns = {"geometry": pa.array(wkb, type=pa.binary())}
    columns.update(extra or {})
    return _write(path, columns)


#: `co_geoparquet.build` kwargs per pipeline, small enough that every build here produces
#: several row groups across several levels - the shape that would expose a
#: row-group boundary or level-ordering regression, which one big layer would not.
_POINT_KW = dict(targets=(1_200, 2_600), row_group_size=256)
_POLYGON_KW = dict(row_group_size=64, n_feature_levels=3, level_bytes=320)


def _build(src, tmp_path, name, **kw):
    return co_geoparquet.build(src, tmp_path / f"{name}.parquet", tmp_path / f"{name}.gpqm", **kw)


def _names(parquet):
    return pq.ParquetFile(parquet).schema_arrow.names


# ---------------------------------------------------------------------------
# 1. The new default: no `lod_level` column, no `lod_column` header key.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("encoding", ["geoarrow", "wkb"])
class TestPointDefaultOmitsTheColumn:
    def test_output_schema_is_geometry_only(self, tmp_path, streaming, encoding):
        src = _points_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", streaming=streaming, encoding=encoding,
                   **_POINT_KW)
        assert _names(r.parquet) == ["geometry"]

    def test_manifest_header_omits_lod_column(self, tmp_path, streaming, encoding):
        src = _points_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", streaming=streaming, encoding=encoding,
                   **_POINT_KW)
        assert "lod_column" not in read_manifest(str(r.manifest)).header


@pytest.mark.parametrize("streaming", [False, True])
class TestGeometryDefaultOmitsTheColumn:
    def test_output_schema_is_geometry_only(self, tmp_path, streaming):
        src = _polygons_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", streaming=streaming, **_POLYGON_KW)
        assert _names(r.parquet) == ["geometry"]

    def test_manifest_header_omits_lod_column(self, tmp_path, streaming):
        src = _polygons_src(tmp_path / "src.parquet")
        r = _build(src, tmp_path, "out", streaming=streaming, **_POLYGON_KW)
        assert "lod_column" not in read_manifest(str(r.manifest)).header

    def test_passthrough_attributes_are_still_written(self, tmp_path, streaming):
        """Dropping `lod_level` must not drop the user's own columns with it -
        `note` is theirs, `lod_level` was ours."""
        src = _polygons_src(tmp_path / "src.parquet",
                            extra={"note": pa.array(["n"] * 400)})
        r = _build(src, tmp_path, "out", streaming=streaming, **_POLYGON_KW)
        assert _names(r.parquet) == ["note", "geometry"]


# ---------------------------------------------------------------------------
# 2. The opt-in: the column, its type, and the header flag that records it.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("streaming", [False, True])
def test_point_opt_in_writes_a_uint8_column_and_the_header_flag(tmp_path, streaming):
    src = _points_src(tmp_path / "src.parquet")
    r = _build(src, tmp_path, "out", streaming=streaming, lod_column=True, **_POINT_KW)
    schema = pq.ParquetFile(r.parquet).schema_arrow
    assert schema.names == ["lod_level", "geometry"]
    assert schema.field("lod_level").type == pa.uint8()
    assert read_manifest(str(r.manifest)).header["lod_column"] is True


@pytest.mark.parametrize("streaming", [False, True])
def test_geometry_opt_in_writes_a_uint8_column_and_the_header_flag(tmp_path, streaming):
    src = _polygons_src(tmp_path / "src.parquet")
    r = _build(src, tmp_path, "out", streaming=streaming, lod_column=True, **_POLYGON_KW)
    schema = pq.ParquetFile(r.parquet).schema_arrow
    assert schema.names == ["lod_level", "geometry"]
    assert schema.field("lod_level").type == pa.uint8()
    assert read_manifest(str(r.manifest)).header["lod_column"] is True


@pytest.mark.parametrize("kind,kw", [("points", _POINT_KW), ("polygons", _POLYGON_KW)])
@pytest.mark.parametrize("streaming", [False, True])
def test_the_written_level_is_the_manifest_layer_the_row_lands_in(tmp_path, kind, kw,
                                                                  streaming):
    """The opt-in column has to agree with the index that replaced it, or a
    consumer's `WHERE lod_level <= 1` would select different features than the
    reader's own level pick does."""
    src = (_points_src if kind == "points" else _polygons_src)(tmp_path / "src.parquet")
    r = _build(src, tmp_path, "out", streaming=streaming, lod_column=True, **kw)
    written = np.asarray(pq.read_table(r.parquet, columns=["lod_level"])
                         .column("lod_level").to_pylist())
    for level, layer in enumerate(read_manifest(str(r.manifest)).layers):
        for start, count in zip(layer.row_start.tolist(), layer.row_count.tolist()):
            assert set(written[start:start + count].tolist()) == {level}, (
                f"rows [{start}, {start + count}) sit in layer L{level} but carry "
                f"levels {set(written[start:start + count].tolist())}")


# ---------------------------------------------------------------------------
# 3. Turning the column off must not move a single row.
# ---------------------------------------------------------------------------

def _layer_arrays(manifest, fields):
    m = read_manifest(str(manifest))
    return [{f: getattr(layer, f).tolist() for f in fields} for layer in m.layers]


@pytest.mark.parametrize("streaming", [False, True])
def test_point_row_order_and_row_groups_are_unchanged_by_the_flag(tmp_path, streaming):
    src = _points_src(tmp_path / "src.parquet")
    off = _build(src, tmp_path, "off", streaming=streaming, **_POINT_KW)
    on = _build(src, tmp_path, "on", streaming=streaming, lod_column=True, **_POINT_KW)

    g_off = pq.read_table(off.parquet, columns=["geometry.x", "geometry.y"])
    g_on = pq.read_table(on.parquet, columns=["geometry.x", "geometry.y"])
    assert g_off.column("x").to_pylist() == g_on.column("x").to_pylist()
    assert g_off.column("y").to_pylist() == g_on.column("y").to_pylist()

    # Everything except the byte offsets, which move because the file no longer
    # carries a `lod_level` chunk ahead of each geometry chunk.
    fields = ("hilbert_start", "row_start", "row_count", "num_values")
    assert _layer_arrays(off.manifest, fields) == _layer_arrays(on.manifest, fields)


@pytest.mark.parametrize("streaming", [False, True])
def test_geometry_row_order_and_row_groups_are_unchanged_by_the_flag(tmp_path, streaming):
    src = _polygons_src(tmp_path / "src.parquet")
    off = _build(src, tmp_path, "off", streaming=streaming, **_POLYGON_KW)
    on = _build(src, tmp_path, "on", streaming=streaming, lod_column=True, **_POLYGON_KW)

    g_off = pq.read_table(off.parquet).column("geometry").to_pylist()
    g_on = pq.read_table(on.parquet).column("geometry").to_pylist()
    assert g_off == g_on

    fields = ("hilbert_start", "row_start", "row_count", "num_values", "max_extent")
    assert _layer_arrays(off.manifest, fields) == _layer_arrays(on.manifest, fields)


def test_omitting_the_column_makes_the_artifact_smaller(tmp_path):
    """The reason this is the default: those bytes buy this format's reader
    nothing, since manifest 0.2's span excludes them."""
    src = _points_src(tmp_path / "src.parquet", n=20_000)
    off = _build(src, tmp_path, "off", **_POINT_KW)
    on = _build(src, tmp_path, "on", lod_column=True, **_POINT_KW)
    assert off.parquet_bytes < on.parquet_bytes


# ---------------------------------------------------------------------------
# 4. A user column of the same name: passthrough when off, refused when on.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("streaming", [False, True])
def test_a_users_own_lod_level_column_passes_through_points(tmp_path, streaming):
    """With the column off, `lod_level` is just another attribute name: co-geoparquet
    writes nothing of its own there, so the user's values must arrive intact."""
    values = (np.arange(4_000) % 7).astype(np.int64)
    src = _points_src(tmp_path / "src.parquet",
                      extra={"lod_level": pa.array(values)})
    r = _build(src, tmp_path, "out", streaming=streaming, **_POINT_KW)
    t = pq.read_table(r.parquet)
    assert t.schema.names == ["lod_level", "geometry"]
    assert t.schema.field("lod_level").type == pa.int64(), "the user's type, not ours"
    # The build reorders rows (LOD then Hilbert), so compare as a multiset.
    assert sorted(t.column("lod_level").to_pylist()) == sorted(values.tolist())


@pytest.mark.parametrize("streaming", [False, True])
def test_a_users_own_lod_level_column_passes_through_polygons(tmp_path, streaming):
    values = (np.arange(400) % 7).astype(np.int64)
    src = _polygons_src(tmp_path / "src.parquet",
                        extra={"lod_level": pa.array(values)})
    r = _build(src, tmp_path, "out", streaming=streaming, **_POLYGON_KW)
    t = pq.read_table(r.parquet)
    assert t.schema.names == ["lod_level", "geometry"]
    assert t.schema.field("lod_level").type == pa.int64()
    assert sorted(t.column("lod_level").to_pylist()) == sorted(values.tolist())


@pytest.mark.parametrize("streaming", [False, True])
def test_the_opt_in_refuses_to_shadow_a_users_lod_level_column_points(tmp_path, streaming):
    """Writing our `lod_level` over theirs would either duplicate the name in the
    schema or silently replace their data; both are worse than refusing."""
    src = _points_src(tmp_path / "src.parquet",
                      extra={"lod_level": pa.array(np.zeros(4_000, np.int64))})
    with pytest.raises(ValueError, match="lod_level"):
        _build(src, tmp_path, "out", streaming=streaming, lod_column=True, **_POINT_KW)


@pytest.mark.parametrize("streaming", [False, True])
def test_the_opt_in_refuses_to_shadow_a_users_lod_level_column_polygons(tmp_path,
                                                                       streaming):
    src = _polygons_src(tmp_path / "src.parquet",
                        extra={"lod_level": pa.array(np.zeros(400, np.int64))})
    with pytest.raises(ValueError, match="lod_level"):
        _build(src, tmp_path, "out", streaming=streaming, lod_column=True, **_POLYGON_KW)


# ---------------------------------------------------------------------------
# 5. The CLI flag.
# ---------------------------------------------------------------------------

def test_cli_omits_the_column_by_default(tmp_path):
    src = _points_src(tmp_path / "src.parquet")
    out = tmp_path / "cli.parquet"
    assert main(["build", str(src), str(out), "--row-group-size", "256"]) == 0
    assert _names(out) == ["geometry"]


def test_cli_lod_column_flag_writes_it(tmp_path):
    src = _points_src(tmp_path / "src.parquet")
    out = tmp_path / "cli.parquet"
    assert main(["build", str(src), str(out), "--row-group-size", "256",
                 "--lod-column"]) == 0
    assert _names(out) == ["lod_level", "geometry"]
    assert read_manifest(str(out.with_suffix(".gpqm"))).header["lod_column"] is True
