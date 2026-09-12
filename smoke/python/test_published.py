"""Health check for the PUBLISHED `co-geoparquet`, run inside a throwaway venv that has
installed it from a release asset or the documented git tag.

The in-repo suite proves the source is correct; it runs against an editable install with the
`[dev]` extra, so it cannot see the things that only exist in a release: whether the wheel
carries every subpackage, whether `[project.scripts]` produced a working `co-geoparquet`
command, whether the declared runtime dependencies are enough to build an artifact WITHOUT
the dev extra (shapely is dev-only - so nothing here may import it), and whether the version
a user reports in a bug matches the tag that shipped.

Run it through `smoke/run-python.sh`, which creates the venv, installs, and sets
EXPECT_VERSION. Running it against the repo checkout proves nothing, so
`test_the_package_under_test_is_installed` fails rather than passes in that case.
"""
import gzip
import importlib.metadata
import json
import os
import struct
import subprocess
import sys
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

import co_geoparquet

EXPECT_VERSION = os.environ.get("EXPECT_VERSION") or None
REPO_ROOT = os.environ.get("REPO_ROOT")

# --- points and polygons, built with pyarrow alone -----------------------------------
# shapely is a dev-only extra, so a smoke test that used it would be testing an install no
# consumer gets. WKB is small enough to write by hand, and doing so keeps this file honest
# about which dependencies the published package actually needs.

def _wkb_point(x, y):
    return b"\x01" + struct.pack("<I", 1) + struct.pack("<dd", x, y)


def _wkb_square(x, y, size):
    ring = [(x, y), (x + size, y), (x + size, y + size), (x, y + size), (x, y)]
    body = b"".join(struct.pack("<dd", px, py) for px, py in ring)
    return b"\x01" + struct.pack("<I", 3) + struct.pack("<I", 1) + struct.pack("<I", 5) + body


def _write_geoparquet(path, wkbs):
    geo = {"version": "1.1.0", "primary_column": "geometry",
           "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    table = pa.table({"geometry": pa.array(wkbs, type=pa.binary()),
                      "name": pa.array([f"f{i}" for i in range(len(wkbs))])})
    pq.write_table(table.replace_schema_metadata({b"geo": json.dumps(geo).encode()}), path)
    return path


@pytest.fixture(scope="module")
def points_src(tmp_path_factory):
    d = tmp_path_factory.mktemp("src")
    return _write_geoparquet(d / "points.parquet",
                             [_wkb_point(-118.4 + i * 1e-3, 33.9 + i * 1e-3) for i in range(500)])


@pytest.fixture(scope="module")
def polygons_src(tmp_path_factory):
    d = tmp_path_factory.mktemp("src")
    return _write_geoparquet(d / "polys.parquet",
                             [_wkb_square(-118.4 + i * 1e-3, 33.9 + i * 1e-3, 5e-4)
                              for i in range(300)])


# --- what is installed ----------------------------------------------------------------

def test_the_package_under_test_is_installed_not_this_checkout():
    where = Path(co_geoparquet.__file__).resolve()
    assert "site-packages" in where.parts, f"imported from {where}, which is not an install"
    if REPO_ROOT:
        assert not str(where).startswith(str(Path(REPO_ROOT).resolve()) + os.sep), (
            f"imported from the repo ({where}) - this run would be testing source, not the release")


@pytest.mark.skipif(not EXPECT_VERSION, reason="no EXPECT_VERSION given")
def test_the_installed_version_is_the_one_the_release_cut():
    assert co_geoparquet.__version__ == EXPECT_VERSION


def test_the_dunder_version_matches_the_distribution_metadata():
    # release-please stamps `pyproject.toml` and `__init__.py` separately (`extra-files`).
    # They drift when a release is cut by hand, and then a bug report names a version that
    # was never published.
    assert co_geoparquet.__version__ == importlib.metadata.version("co-geoparquet")


def test_every_declared_runtime_dependency_is_installed():
    """A dependency dropped from the wheel's metadata fails here with its name, rather than
    as an ImportError from somewhere inside a build."""
    requires = importlib.metadata.requires("co-geoparquet") or []
    runtime = [r.split(";")[0].strip() for r in requires if "extra ==" not in r]
    assert runtime, "the wheel declares no runtime dependencies at all"
    for req in runtime:
        dist = req.split("[")[0].split(">")[0].split("<")[0].split("=")[0].split("!")[0].strip()
        importlib.metadata.version(dist)  # raises PackageNotFoundError if pip did not install it


def test_the_public_api_is_importable():
    for name in co_geoparquet.__all__:
        assert hasattr(co_geoparquet, name), f"__all__ names {name}, which is not there"


# --- reading the manifest back, without the package's own reader ----------------------

def _varints(buf, pos, count):
    """LEB128 zigzag first-order deltas - `docs/FORMAT.md`'s wire codec."""
    out, acc = [], 0
    for _ in range(count):
        v = shift = 0
        while True:
            b = buf[pos]
            pos += 1
            v |= (b & 0x7F) << shift
            if not b & 0x80:
                break
            shift += 7
        acc += (v >> 1) ^ -(v & 1)
        out.append(acc)
    return out, pos


def _read_gpqm(path):
    """Decode a .gpqm straight from the format spec rather than calling the package's own
    reader, for two reasons.

    A smoke test has to work against whatever version is currently published, and that
    reader has already moved: 0.1.2 shipped `read_manifest(path)` where the working tree has
    `Manifest.read(path)`. A test bound to either name reports an internal refactor as a
    broken release.

    And the manifest is a public format that third parties parse - `packages/layers` does
    exactly this in TypeScript. Parsing it here the same way checks what a round-trip
    through our own writer and reader cannot: that what shipped is readable WITHOUT our
    code. Field names come from `header["fields"]`, never from a list spelled here, which is
    what docs/FORMAT.md requires of any reader.
    """
    raw = gzip.decompress(Path(path).read_bytes())
    assert raw[:8] == b"GPQM3\0\0\0", f"{path} does not start with the GPQM3 magic"
    (hdr_len,) = struct.unpack_from("<I", raw, 8)
    header = json.loads(raw[12:12 + hdr_len])
    pos = 12 + hdr_len

    names = list(header["fields"])
    layers = []
    while pos < len(raw):
        (n,) = struct.unpack_from("<I", raw, pos)
        pos += 4
        arrays = []
        for count in [n + 1] + [n] * len(names):
            (blen,) = struct.unpack_from("<I", raw, pos)
            pos += 4
            values, _ = _varints(raw, pos, count)
            pos += blen
            arrays.append(values)
        layers.append(dict(zip(["hilbert_start"] + names, arrays)))
    return header, layers


# --- it builds an artifact ------------------------------------------------------------

def _check_artifact(out_parquet, out_manifest, n_rows):
    table = pq.read_table(out_parquet)
    assert table.num_rows == n_rows
    assert "geometry" in table.column_names
    assert "name" in table.column_names, "attribute columns must survive the build"

    header, layers = _read_gpqm(out_manifest)
    assert header["version"] == "0.2"
    assert header["rows"] == n_rows
    assert header["parquet"] == Path(out_parquet).name
    assert layers, "a manifest with no layers addresses nothing"

    size = Path(out_parquet).stat().st_size
    for i, layer in enumerate(layers):
        starts = layer["hilbert_start"]
        counts = layer["row_count"]
        assert len(starts) == len(counts) + 1, f"layer {i}: missing the end sentinel"
        assert starts == sorted(starts), f"layer {i}: hilbert_start is not sorted"
        assert sum(counts) > 0, f"layer {i}: addresses no rows"
        if "byte_offset_geom" in header["fields"]:
            for off, length in zip(layer["byte_offset_geom"], layer["byte_length_geom"]):
                assert length > 0 and off > 0 and off + length <= size, (
                    f"layer {i}: byte range {off}+{length} is not inside the {size}-byte file")
    return header, layers


@pytest.mark.parametrize("grain", ["points", "polygons"])
def test_build_produces_an_addressable_artifact(request, tmp_path, grain):
    """Both pipelines: depth 0 (points) goes through FeaturePipeline, depth >= 1 through
    VertexPipeline, and `build()` picks between them by reading the source."""
    src = request.getfixturevalue(f"{grain}_src")
    out = tmp_path / f"{grain}.parquet"
    gpqm = tmp_path / f"{grain}.gpqm"
    co_geoparquet.build(str(src), str(out), str(gpqm))
    _check_artifact(out, gpqm, pq.ParquetFile(src).metadata.num_rows)


def test_the_wkb_encoding_also_builds(tmp_path, points_src):
    out, gpqm = tmp_path / "wkb.parquet", tmp_path / "wkb.gpqm"
    co_geoparquet.build(str(points_src), str(out), str(gpqm), encoding="wkb")
    header, _ = _check_artifact(out, gpqm, pq.ParquetFile(points_src).metadata.num_rows)
    assert header["encoding"] == "wkb"


# --- the console script the wheel installs --------------------------------------------

def _cli():
    exe = Path(sys.executable).parent / "co-geoparquet"
    if not exe.exists():
        pytest.fail(f"[project.scripts] did not install a co-geoparquet command at {exe}")
    return str(exe)


def test_the_cli_builds_the_documented_way(tmp_path, polygons_src):
    """`co-geoparquet build input.parquet out.parquet` - the command in the README, run as
    the installed console script rather than through `python -m`, because that is the part
    the wheel has to get right."""
    out = tmp_path / "cli.parquet"
    r = subprocess.run([_cli(), "build", str(polygons_src), str(out)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    _check_artifact(out, out.with_suffix(".gpqm"),
                    pq.ParquetFile(polygons_src).metadata.num_rows)


def test_the_cli_inspects_a_manifest(tmp_path, points_src):
    out = tmp_path / "inspect.parquet"
    co_geoparquet.build(str(points_src), str(out), str(out.with_suffix(".gpqm")))
    r = subprocess.run([_cli(), "inspect", str(out.with_suffix(".gpqm"))],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert "GPQM3" in r.stdout, r.stdout
    assert "version" in r.stdout and "0.2" in r.stdout, r.stdout
