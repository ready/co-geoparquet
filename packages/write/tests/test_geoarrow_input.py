"""`build()` on a GeoArrow-encoded input.

The docs promise an input "with its geometry in either WKB or a GeoArrow encoding", but every
read of the source decoded WKB: `GeoParquetReader.depth` and `_prepare_batch` call
`GeoArrowGeometry.from_wkb`, and the DuckDB scans call `ST_GeomFromWKB`. A GeoArrow input
(which geopandas writes with `geometry_encoding="geoarrow"`, and which this package itself
writes by default) failed with `ArrowTypeError: Expected bytes, got a 'dict' object`.

Each case builds the same features twice, once from WKB and once from GeoArrow, and the two
artifacts must hold the same rows in the same order.
"""
import json
import os

import geoarrow.pyarrow as ga
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import shapely

import co_geoparquet

GEOMS = {
    "point": [shapely.Point(-118.0 + i * 1e-3, 34.0 + (i % 37) * 1e-3) for i in range(500)],
    "multipoint": [shapely.MultiPoint([(-118 + i * 1e-3, 34), (-118 + i * 1e-3, 34.01)])
                   for i in range(300)],
    "linestring": [shapely.LineString([(-118 + i * 1e-3, 34), (-118 + i * 1e-3, 34.01),
                                       (-117.99 + i * 1e-3, 34.02)]) for i in range(300)],
    "multilinestring": [shapely.MultiLineString([
        [(-118 + i * 1e-3, 34), (-118 + i * 1e-3, 34.01)],
        [(-118 + i * 1e-3, 34.02), (-118 + i * 1e-3, 34.03)],
    ]) for i in range(300)],
    "polygon": [shapely.box(-118 + i * 1e-3, 34, -118 + i * 1e-3 + 5e-4, 34 + 5e-4)
                for i in range(300)],
    "multipolygon": [shapely.MultiPolygon([shapely.box(-118 + i * 1e-3, 34, -117.9995 + i * 1e-3,
                                                       34.0005)]) for i in range(300)],
}


def _write(path, geoms, encoding, coord_type=ga.CoordType.SEPARATED):
    wkb = pa.array(shapely.to_wkb(geoms).tolist(), pa.binary())
    if encoding == "WKB":
        col = wkb
    else:
        native = ga.as_geoarrow(ga.wkb().wrap_array(wkb), coord_type=coord_type)
        col = native.storage
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": encoding,
                                    "geometry_types": [geoms[0].geom_type]
                                    if encoding != "WKB" else []}}}
    table = pa.table({"id": pa.array(range(len(geoms)), pa.int64()), "geometry": col})
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    pq.write_table(table, path)
    return path


def _rows(parquet):
    t = pq.read_table(parquet)
    return t.column("id").to_pylist(), t.column("geometry").to_pylist()


@pytest.mark.parametrize("kind", sorted(GEOMS))
def test_geoarrow_input_builds_the_same_artifact_as_wkb(tmp_path, kind):
    geoms = GEOMS[kind]
    wkb_src = _write(tmp_path / "wkb.parquet", geoms, "WKB")
    ga_src = _write(tmp_path / "ga.parquet", geoms, kind)

    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    a = co_geoparquet.build(wkb_src, tmp_path / "a" / "out.parquet", threads=1,
                            memory_limit="512MB")
    b = co_geoparquet.build(ga_src, tmp_path / "b" / "out.parquet", threads=1,
                            memory_limit="512MB")

    assert (b.rows, b.levels) == (a.rows, a.levels)
    assert _rows(b.parquet) == _rows(a.parquet)
    assert b.manifest.exists()
    assert "wkb_input" in b.stages and "wkb_input" not in a.stages
    metadata = pq.read_metadata(b.parquet)
    coordinate_indices = [
        i for i in range(metadata.num_columns)
        if metadata.schema.column(i).path.startswith("geometry.")
    ]
    assert len(coordinate_indices) == 2
    for i in range(metadata.num_row_groups):
        group = metadata.row_group(i)
        for column_index in coordinate_indices:
            assert "BYTE_STREAM_SPLIT" in group.column(column_index).encodings


def test_interleaved_geoarrow_input(tmp_path):
    geoms = GEOMS["polygon"]
    a_dir, b_dir = tmp_path / "a", tmp_path / "b"
    a_dir.mkdir(), b_dir.mkdir()
    a = co_geoparquet.build(_write(tmp_path / "wkb.parquet", geoms, "WKB"),
                            a_dir / "out.parquet", threads=1, memory_limit="512MB")
    b = co_geoparquet.build(_write(tmp_path / "ga.parquet", geoms, "polygon",
                                   coord_type=ga.CoordType.INTERLEAVED),
                            b_dir / "out.parquet", threads=1, memory_limit="512MB")
    assert _rows(b.parquet) == _rows(a.parquet)


def test_temporary_wkb_copy_is_removed(tmp_path):
    spill = tmp_path / "spill"
    spill.mkdir()
    out = tmp_path / "out"
    out.mkdir()
    src = _write(tmp_path / "ga.parquet", GEOMS["polygon"], "polygon")
    co_geoparquet.build(src, out / "out.parquet", spill_dir=spill, threads=1,
                        memory_limit="512MB")
    assert os.listdir(spill) == []
    assert sorted(os.listdir(out)) == ["out.gpqm", "out.parquet"]


def test_temporary_wkb_copy_is_removed_when_the_build_fails(tmp_path, monkeypatch):
    spill = tmp_path / "spill"
    spill.mkdir()
    src = _write(tmp_path / "ga.parquet", GEOMS["polygon"], "polygon")

    def boom(self, reader):
        raise RuntimeError("boom")

    monkeypatch.setattr(co_geoparquet.pipeline.GeometryPipeline, "build", boom)
    with pytest.raises(RuntimeError, match="boom"):
        co_geoparquet.build(src, tmp_path / "out.parquet", spill_dir=spill, threads=1,
                            memory_limit="512MB")
    assert os.listdir(spill) == []
