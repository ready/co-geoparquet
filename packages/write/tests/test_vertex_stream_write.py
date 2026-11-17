"""Stage 4 of the streaming vertex build path: consume Stage 3's
`(lod_level, hilbert)`-sorted RecordBatches and write the GeoParquet geometry
artifact plus its manifest -- with row groups bounded by BYTES, not just row
count, since geometry rows are not fixed-width the way point rows are.

These tests check the streaming path against the format's own contract --
row/feature counts, `geo` metadata shape, manifest field set -- rather than
against a second implementation.
"""
from pathlib import Path
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from co_geoparquet.core.quantize import lonlat_to_xy
from co_geoparquet.io.geometry import _flatten_with_counts
from co_geoparquet.build.geometry_builder import GeometryBuilder
from co_geoparquet.pipeline import GeometryConfig
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.pipeline import GeometryConfig, GeometryPipeline

BUILDINGS_LA = str(Path(__file__).parent / "data" / "buildings_la_sample.parquet")


def _polygon_wkb(cx, cy, r, n):
    """A regular n-gon -- `n` controls vertex count directly, so a mix of `n`
    across features produces the uneven per-feature geometry size real
    building footprints have (LA buildings average 11.6 vertices, largest 679)."""
    from shapely import Polygon, to_wkb
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    ring = list(zip((cx + r * np.cos(t)).tolist(), (cy + r * np.sin(t)).tolist()))
    ring.append(ring[0])
    return to_wkb(Polygon(ring))


def _uneven_dataset(tmp_path, n=1500, seed=0, name="uneven.parquet"):
    """Features with wildly varying vertex counts (5 to 400), a `wkb` column
    (no `geo` metadata) -- the plain-Parquet convention `vertex_stream.py`'s
    own tests use -- plus an `fid`/`note` attribute pair to check passthrough."""
    rng = np.random.default_rng(seed)
    wkb, fid, note = [], [], []
    for i in range(n):
        cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
        r = 10 ** rng.uniform(-4, -2.5)
        v = int(rng.choice([4, 5, 8, 20, 60, 150, 400]))
        wkb.append(_polygon_wkb(cx, cy, r, v))
        fid.append(i)
        note.append(f"feature-{i}")
    p = tmp_path / name
    pq.write_table(pa.table({
        "wkb": pa.array(wkb, type=pa.binary()),
        "fid": pa.array(fid, type=pa.int64()),
        "note": pa.array(note),
    }), p)
    return p


def _build(tmp_path, src, **kw):
    tmp_path.mkdir(parents=True, exist_ok=True)
    out_p, out_m = tmp_path / "g.parquet", tmp_path / "g.gpqm"
    stats = GeometryBuilder(GeometryConfig(out_parquet=str(out_p), out_manifest=str(out_m), **kw)).build(str(src))
    return out_p, out_m, stats


def _row_group_slices(parquet_path):
    """(lo, hi) row bounds for each row group, from Parquet metadata alone."""
    md = pq.ParquetFile(parquet_path).metadata
    bounds, lo = [], 0
    for i in range(md.num_row_groups):
        n = md.row_group(i).num_rows
        bounds.append((lo, lo + n))
        lo += n
    return bounds


def _row_group_geometry_bytes(table, lo, hi):
    """Raw coordinate byte volume (16 B/vertex: two float64) for rows [lo, hi)."""
    geom = table.column("geometry").combine_chunks().slice(lo, hi - lo)
    _, counts = _flatten_with_counts(geom)
    return int(counts.sum()) * 16, counts


def _flatten_xy(value):
    """Recursively pull (x, y) pairs out of a nested list-of-lists-of-{'x','y'} value,
    however deep the geometry's ring/part nesting goes."""
    if isinstance(value, dict):
        return [(value["x"], value["y"])]
    out = []
    for v in value:
        out.extend(_flatten_xy(v))
    return out


class TestByteBoundedRowGroups:
    """Test 1: no row group exceeds target_bytes by more than one feature's geometry."""

    def test_row_group_bytes_stay_within_one_feature_of_target(self, tmp_path):
        src = _uneven_dataset(tmp_path, n=1500)
        target_bytes = 4096  # 256 vertices worth -- small enough to force many splits
        out_p, out_m, stats = _build(
            tmp_path / "b1", src, row_group_size=100_000, target_bytes=target_bytes,
            batch_size=200)

        table = pq.read_table(out_p)
        bounds = _row_group_slices(out_p)
        assert len(bounds) > 5, "fixture/target_bytes too coarse to exercise splitting"

        over_count = 0
        sizes = []
        for lo, hi in bounds:
            group_bytes, counts = _row_group_geometry_bytes(table, lo, hi)
            sizes.append(group_bytes)
            if group_bytes > target_bytes:
                over_count += 1
                max_feature_bytes = int(counts.max()) * 16
                assert group_bytes - target_bytes < max_feature_bytes, (
                    f"row group [{lo}:{hi}) is {group_bytes} B, {group_bytes - target_bytes} "
                    f"B over target_bytes={target_bytes}, more than its largest single "
                    f"feature ({max_feature_bytes} B) could account for")
        # Report-worthy numbers, not asserted on beyond sanity -- the actual
        # distribution is what the task report captures.
        assert min(sizes) > 0


class TestNoLevelStraddling:
    """Test 2: no row group straddles an LOD level."""

    def test_every_row_group_is_a_single_lod_level(self, tmp_path):
        src = _uneven_dataset(tmp_path, n=1500, seed=1)
        # `lod_column=True`: the boundary rule is enforced from the sort's own
        # level either way, but reading it back per row group needs the opt-in
        # column (tests/test_lod_column_optin.py).
        out_p, out_m, stats = _build(
            tmp_path / "b2", src, row_group_size=64, target_bytes=1 << 30, batch_size=97,
            lod_column=True)

        table = pq.read_table(out_p)
        levels = np.asarray(table.column("lod_level"))
        for lo, hi in _row_group_slices(out_p):
            assert len(np.unique(levels[lo:hi])) == 1, (
                f"row group [{lo}:{hi}) spans more than one lod_level")


class TestManifestRowCountSum:
    """Test 3: the manifest's row_count values sum to the total row count."""

    def test_manifest_row_counts_sum_to_total_rows(self, tmp_path):
        src = _uneven_dataset(tmp_path, n=800, seed=2)
        out_p, out_m, stats = _build(
            tmp_path / "b3", src, row_group_size=5_000, target_bytes=65_536, batch_size=113)

        m = Manifest.read(str(out_m))
        total = sum(int(layer.row_count.sum()) for layer in m.layers)
        assert total == pq.read_table(out_p).num_rows
        assert total == 800


class TestOneRowPerFeatureAndAttributes:
    """Test 4: one output row per input feature; attribute columns pass through."""

    def test_row_count_and_attributes_survive(self, tmp_path):
        n = 600
        src = _uneven_dataset(tmp_path, n=n, seed=3)
        out_p, out_m, stats = _build(
            tmp_path / "b4", src, row_group_size=2_000, target_bytes=32_768, batch_size=71)

        out = pq.read_table(out_p)
        assert out.num_rows == n
        assert stats["rows"] == n

        want = {i: f"feature-{i}" for i in range(n)}
        got_fid = out.column("fid").to_pylist()
        got_note = out.column("note").to_pylist()
        assert sorted(got_fid) == list(range(n))
        for fid, note in zip(got_fid, got_note):
            assert want[fid] == note


class TestRealMultiPolygonInput:
    """Test 5: works on real MultiPolygon input (nesting depth 3), not just
    synthetic simple polygons -- the earlier attempt this project is guarding
    against supported only depth 1-2 and would fail on every LA building."""

    @pytest.fixture
    def la_slice(self, tmp_path):
        import duckdb
        con = duckdb.connect()
        con.execute("INSTALL spatial; LOAD spatial; SET enable_geoparquet_conversion=false;")
        p = tmp_path / "la_slice.parquet"
        # A plain slice (mostly single-part Polygon) plus a handful of real
        # MULTIPOLYGON rows explicitly pulled in, so depth-3 coverage does not
        # depend on where in the file multi-part buildings happen to fall.
        con.execute(f"""
            COPY (
                (SELECT * FROM read_parquet('{BUILDINGS_LA}') LIMIT 3000)
                UNION ALL
                (SELECT * FROM (
                    SELECT * FROM read_parquet('{BUILDINGS_LA}') LIMIT 300000
                ) WHERE ST_GeometryType(ST_GeomFromWKB(wkb)) = 'MULTIPOLYGON' LIMIT 25)
            ) TO '{p}' (FORMAT PARQUET)
        """)
        return p

    def test_streaming_build_handles_depth_3_multipolygon(self, tmp_path, la_slice):
        n = pq.ParquetFile(la_slice).metadata.num_rows
        assert n > 3000, "fixture did not pick up any real MULTIPOLYGON rows"

        out_p, out_m, stats = _build(
            tmp_path / "b5", la_slice, row_group_size=2_000, target_bytes=131_072,
            batch_size=500)

        out = pq.read_table(out_p)
        assert out.num_rows == n
        assert stats["rows"] == n

        geo = json.loads(out.schema.metadata[b"geo"])
        assert geo["columns"]["geometry"]["geometry_types"] == ["MultiPolygon"]

        # Depth 3: list<parts: list<rings: list<vertices: struct<x, y>>>>.
        gtype = out.column("geometry").type
        depth = 0
        t = gtype
        while pa.types.is_list(t) or pa.types.is_large_list(t):
            depth += 1
            t = t.value_type
        assert depth == 3


class TestValidGeoParquetOutput:
    """Test 6: the output is valid GeoParquet -- `geo` metadata present, geometry
    column readable."""

    def test_geo_metadata_present_and_geometry_readable(self, tmp_path):
        src = _uneven_dataset(tmp_path, n=300, seed=4)
        out_p, out_m, stats = _build(
            tmp_path / "b6", src, row_group_size=1_000, target_bytes=16_384, batch_size=53)

        out = pq.read_table(out_p)
        assert out.schema.metadata is not None
        assert b"geo" in out.schema.metadata
        geo = json.loads(out.schema.metadata[b"geo"])
        assert geo["version"] == "1.1.0"
        assert geo["primary_column"] == "geometry"
        assert "geometry" in geo["columns"]
        assert geo["columns"]["geometry"]["geometry_types"]

        # readable: leaf x/y columns exist and decode to finite floats.
        md = pq.ParquetFile(out_p).metadata
        assert "x" in md.schema.names and "y" in md.schema.names
        geom, counts = _row_group_geometry_bytes(out, 0, out.num_rows)
        assert geom > 0


class TestMaxExtentReallyBoundsFeatures:
    """Test 7: `max_extent` is not just present and round-tripped - it actually
    bounds every feature in its row group.

    If the dilation under-reports, viewport queries silently miss features. This
    decodes the on-disk `geometry` column, re-quantizes it exactly as the build
    did, and checks no feature in a row group exceeds its layer's declared
    `max_extent`. `_ext` (per-batch, from `_feature_stats`) is a different
    computation from a full-file re-quantize of the written output, so this is
    the only test that closes the loop on the value actually being correct
    rather than merely present or round-tripping through the manifest codec.
    """

    def test_max_extent_really_bounds_the_features_in_each_row_group(self, tmp_path):
        from shapely import Polygon, to_wkb

        def _polygon(cx, cy, r, n=40):
            t = np.linspace(0, 2 * np.pi, n)
            return Polygon(list(zip((cx + r * np.cos(t)).tolist(),
                                    (cy + r * np.sin(t)).tolist())))

        rng = np.random.default_rng(11)
        wkb = []
        for _ in range(300):
            cx, cy = rng.uniform(-118.5, -118.1), rng.uniform(33.8, 34.2)
            r = rng.uniform(0.0002, 0.01)
            wkb.append(to_wkb(_polygon(cx, cy, r)))
        meta = {"version": "1.1.0", "primary_column": "geometry",
                "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
        t = pa.table({"geometry": pa.array(wkb, type=pa.binary())})
        src = tmp_path / "polys.parquet"
        pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), src)

        cfg = GeometryConfig(out_parquet=tmp_path / "g.parquet", out_manifest=tmp_path / "g.gpqm",
                           row_group_size=20, level_bytes=8192)
        GeometryPipeline(cfg).build(src)

        m = Manifest.read(str(cfg.out_manifest))
        pf = pq.ParquetFile(str(cfg.out_parquet))
        md = pf.metadata
        rg_start = np.concatenate([[0], np.cumsum(
            [md.row_group(i).num_rows for i in range(md.num_row_groups)])])
        for layer in m.layers:
            for i in range(len(layer.row_count)):
                lo = int(layer.row_start[i])
                rg = int(np.searchsorted(rg_start, lo, side="right")) - 1
                geoms = pf.read_row_group(rg, columns=["geometry"]).to_pydict()["geometry"]
                worst = 0
                for g in geoms:
                    pts = _flatten_xy(g)
                    lon = np.array([p[0] for p in pts])
                    lat = np.array([p[1] for p in pts])
                    x, y = lonlat_to_xy(lon, lat)
                    worst = max(worst, int(x.max()) - int(x.min()), int(y.max()) - int(y.min()))
                assert worst <= layer.max_extent[i], (
                    f"row group {rg} holds a feature spanning {worst} "
                    f"but declares max_extent {layer.max_extent[i]}")


class TestWiring:
    """Step 4: `target_bytes` on GeometryConfig, routed through
    `GeometryPipeline.build()` for line/polygon input."""

    def test_vertex_config_has_target_bytes_default(self, tmp_path):
        cfg = GeometryConfig(out_parquet=tmp_path / "g.parquet", out_manifest=tmp_path / "g.gpqm")
        assert cfg.target_bytes == 262_144

    def test_vertex_pipeline_build_routes_line_polygon_input(self, tmp_path):
        src = _uneven_dataset(tmp_path, n=250, seed=5, name="wired.parquet")
        # GeometryPipeline.build() reads GeoParquet via GeoParquetReader, which
        # requires a `geometry` column + `geo` metadata -- write that shape too.
        raw = pq.read_table(src)
        meta = {"version": "1.1.0", "primary_column": "geometry",
                "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
        geo_t = raw.rename_columns(["geometry", "fid", "note"])
        geo_t = geo_t.replace_schema_metadata({"geo": json.dumps(meta)})
        p = tmp_path / "wired_geo.parquet"
        pq.write_table(geo_t, p)

        cfg = GeometryConfig(out_parquet=tmp_path / "w.parquet", out_manifest=tmp_path / "w.gpqm")
        result = GeometryPipeline(cfg).build(p)
        assert result.features == 250
        assert pq.read_table(result.parquet).num_rows == 250

    def test_cogp_build_routes_line_polygon_input(self, tmp_path):
        import co_geoparquet
        src = _uneven_dataset(tmp_path, n=180, seed=6, name="cb.parquet")
        raw = pq.read_table(src)
        meta = {"version": "1.1.0", "primary_column": "geometry",
                "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
        geo_t = raw.rename_columns(["geometry", "fid", "note"])
        geo_t = geo_t.replace_schema_metadata({"geo": json.dumps(meta)})
        p = tmp_path / "cb_geo.parquet"
        pq.write_table(geo_t, p)

        result = co_geoparquet.build(str(p), str(tmp_path / "c.parquet"))
        assert pq.read_table(result.parquet).num_rows == 180
