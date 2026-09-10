"""A passthrough attribute column named `x`/`y`/`hilbert` used to crash the build,
or worse, silently shadow the real coordinate leaf in the manifest.

`FeaturePipeline._quantize_and_index` (pipeline.py) appends internal columns to
carry quantized coordinates and the Hilbert index into the low-level builder.
Before the fix those were literally named `x`, `y`, `hilbert` - and `x`/`y` are
extremely common attribute names, so a real-world input with its own `x`/`y`
columns hit `pyarrow.lib.ArrowInvalid: Multiple matches for FieldRef.Name(x)`
(or, downstream, a `KeyError` - the exact pyarrow error text varies by version,
but a duplicate-named column is always broken somewhere).

There was a second, quieter hazard even without a crash: build/feature.py used
to resolve the manifest's coordinate columns with `md.schema.names.index("x")`.
`ParquetSchema.names` lists each leaf column by its own field name, dropping the
parent struct name, so a passthrough `x` attribute and the GeoArrow `geometry`
column's `x` leaf are indistinguishable in that list - `.index()` returns the
FIRST match, which is the passthrough column (written before `geometry`),
silently pointing the manifest's byte ranges at the wrong column.

Both are fixed by (1) renaming the internal columns to the reserved
`__cogp_x`/`__cogp_y`/`__cogp_hilbert`, dropped before the artifact is written,
and (2) resolving the manifest's coordinate leaves by full dotted Parquet path
(`resolve_leaf_index`), not by bare name.

`lod_level` is the one remaining name co-geoparquet can want for itself, and only when
asked to (`lod_column=True`, off by default - see `pipeline.BuildConfig`). So it
is not reserved the way `__cogp_*` is: with the column off a user's own
`lod_level` is an ordinary passthrough attribute, and with it on the build
refuses rather than writing two columns of that name (which is what it used to
do, silently). Both directions are pinned at the end of this file; the flag
itself is `tests/test_lod_column_optin.py`.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Point, to_wkb

import co_geoparquet
from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.io.geoparquet import read_geoparquet
from co_geoparquet.pipeline import FeatureConfig, FeaturePipeline


def _geoparquet_with_xyzabc(path, n=500, seed=0):
    """A GeoParquet point file whose attribute columns are literally named
    `x, y, z, a, b, c` - the exact reproduction case from the bug report -
    plus a `geometry` column holding the real coordinates."""
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "x": pa.array(rng.integers(0, 1000, n)),
        "y": pa.array(rng.integers(0, 1000, n)),
        "z": pa.array(rng.integers(0, 1000, n)),
        "a": pa.array([f"a{i}" for i in range(n)]),
        "b": pa.array(rng.uniform(size=n)),
        "c": pa.array([i % 2 == 0 for i in range(n)]),
        "geometry": pa.array([to_wkb(Point(lo, la)) for lo, la in zip(lon, lat)], pa.binary()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return lon, lat


def test_input_with_x_y_attribute_columns_builds_successfully(tmp_path):
    """The exact reproduction case: a real input with `x`/`y` attribute columns
    (extremely common names) must not crash the build."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_xyzabc(src, n=500)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")
    assert result.rows == 500


def test_output_columns_are_exactly_expected_with_no_internal_leakage(tmp_path):
    src = tmp_path / "src.parquet"
    _geoparquet_with_xyzabc(src, n=500)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")
    names = set(pq.ParquetFile(result.parquet).schema_arrow.names)
    # No `lod_level`: it is opt-in, and this build did not ask for it.
    assert names == {"x", "y", "z", "a", "b", "c", "geometry"}
    assert not any(n.startswith("__cogp_") for n in names)


def test_passthrough_x_and_y_retain_their_original_values(tmp_path):
    """The whole point: the user's `x`/`y` attributes must survive untouched,
    not get overwritten with quantized coordinates."""
    src = tmp_path / "src.parquet"
    _geoparquet_with_xyzabc(src, n=500, seed=1)
    original = pq.read_table(src, columns=["x", "y"])
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")

    # Read the passthrough attrs and the nested geometry leaves separately:
    # `columns=` flattens dotted paths to bare names, so asking for both "x"
    # and "geometry.x" at once would itself be ambiguous.
    out_attrs = pq.read_table(result.parquet, columns=["x", "y"])
    out_geom = pq.read_table(result.parquet, columns=["geometry.x", "geometry.y"])
    # Row order changes (Hilbert/LOD sort), so compare as multisets rather than
    # position-by-position.
    got = sorted(zip(out_attrs.column("x").to_pylist(), out_attrs.column("y").to_pylist()))
    want = sorted(zip(original.column("x").to_pylist(), original.column("y").to_pylist()))
    assert got == want

    # And the geometry leaf really is the geographic coordinate, not the
    # passthrough attribute's value.
    lon = np.asarray(out_geom.column("x"))
    lat = np.asarray(out_geom.column("y"))
    assert lon.min() >= -122.5 - 1e-6 and lon.max() <= -117.9 + 1e-6
    assert lat.min() >= 32.6 - 1e-6 and lat.max() <= 38.0 + 1e-6


def test_manifest_byte_ranges_still_point_at_the_real_geometry_leaf(tmp_path):
    """The quiet hazard: with a passthrough `x`/`y`, the manifest's byte ranges
    must address `geometry.x`/`geometry.y`, not the passthrough columns."""
    from co_geoparquet.manifest.format import read_manifest

    src = tmp_path / "src.parquet"
    _geoparquet_with_xyzabc(src, n=2_000, seed=2)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm",
                        row_group_size=200)
    m = read_manifest(str(result.manifest))
    md = pq.ParquetFile(result.parquet).metadata
    paths = [md.schema.column(i).path for i in range(len(md.schema.names))]
    gi_x, gi_y = paths.index("geometry.x"), paths.index("geometry.y")

    # The 0.2 span starts at the geometry.x leaf and runs through geometry.y -
    # so a manifest that had resolved "x" to the passthrough attribute column
    # would fail here on the offset, exactly as it did on the 0.1 field pair.
    truth = {(md.row_group(i).column(gi_x).data_page_offset,
              md.row_group(i).column(gi_x).total_compressed_size
              + md.row_group(i).column(gi_y).total_compressed_size)
             for i in range(md.num_row_groups)}
    for layer in m.layers:
        for o, n in zip(layer.byte_offset_geom.tolist(),
                        layer.byte_length_geom.tolist()):
            assert (o, n) in truth, "manifest byte range does not match the geometry leaves"


def test_a_column_named_with_the_reserved_prefix_raises(tmp_path):
    """__cogp_x etc. are reserved; a user column with that literal name must
    raise a clear error rather than being silently overwritten or colliding."""
    rng = np.random.default_rng(9)
    n = 10
    lon = rng.uniform(-120, -118, n)
    lat = rng.uniform(33, 35, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    t = pa.table({
        "__cogp_x": pa.array(rng.integers(0, 10, n)),
        "geometry": pa.array([to_wkb(Point(lo, la)) for lo, la in zip(lon, lat)], pa.binary()),
    })
    src = tmp_path / "reserved.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), src)

    cfg = FeatureConfig(out_parquet=tmp_path / "o.parquet", out_manifest=tmp_path / "o.gpqm")
    with pytest.raises(ValueError, match="__cogp_"):
        FeaturePipeline(cfg).build_from_source(read_geoparquet(src))


def _geoparquet_with_lod_level(path, n=300, seed=4):
    """A GeoParquet point file whose attribute columns include one literally
    named `lod_level` - the name co-geoparquet writes its own level under when asked."""
    rng = np.random.default_rng(seed)
    lon = rng.uniform(-122.5, -117.9, n)
    lat = rng.uniform(32.6, 38.0, n)
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    values = [f"L{i % 5}" for i in range(n)]
    t = pa.table({
        "lod_level": pa.array(values),
        "geometry": pa.array([to_wkb(Point(lo, la)) for lo, la in zip(lon, lat)], pa.binary()),
    })
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), path)
    return values


def test_a_passthrough_column_named_lod_level_survives_the_default_build(tmp_path):
    """`lod_level` is not reserved: with the column off (the default) co-geoparquet writes
    nothing of its own under that name, so a user column keeps its type and its
    values - here strings, which co-geoparquet's own uint8 level could never be."""
    src = tmp_path / "lod.parquet"
    values = _geoparquet_with_lod_level(src, n=300)
    result = co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm")

    t = pq.read_table(result.parquet)
    assert t.schema.names == ["lod_level", "geometry"]
    assert t.schema.field("lod_level").type == pa.string()
    # Rows are reordered by (level, hilbert), so compare as a multiset.
    assert sorted(t.column("lod_level").to_pylist()) == sorted(values)


def test_the_lod_column_opt_in_refuses_to_shadow_that_column(tmp_path):
    """Asked to write its own `lod_level` over the user's, the build stops. It
    used to append a second column of the same name instead, leaving a schema
    with two `lod_level` fields."""
    src = tmp_path / "lod.parquet"
    _geoparquet_with_lod_level(src, n=300)
    with pytest.raises(ValueError, match="lod_level"):
        co_geoparquet.build(src, tmp_path / "out.parquet", tmp_path / "out.gpqm", lod_column=True)
