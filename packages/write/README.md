# `co-geoparquet`

[![PyPI](https://img.shields.io/pypi/v/co-geoparquet?style=flat-square)](https://pypi.org/project/co-geoparquet/)

Build cloud-optimized GeoParquet artifacts: a GeoParquet file whose rows are sorted along a
Hilbert curve and grouped into LOD levels, plus a small gzipped manifest (`.gpqm`) that
records each row group's Hilbert range and byte range. A browser turns a viewport into HTTP
range requests against that manifest and downloads only the row groups it needs, straight
from S3, GCS or any static host. The Parquet file stays ordinary GeoParquet that DuckDB,
GDAL and geopandas open unchanged.

Part of [co-geoparquet](https://github.com/ready/co-geoparquet). The companion npm package,
[`@ready.net/co-geoparquet-layers`](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers),
reads these artifacts and draws them with deck.gl.

> **Developed with AI.** Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite and its performance numbers are measured, not estimated, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.

## Install

```sh
pip install co-geoparquet
```

Requires Python 3.12 or later.

## Rust writer comparison

The standalone Rust CLI reads WKB or GeoArrow input, assigns LOD and Hilbert
order, and writes both Parquet and GPQM3. Its runtime consists of the native
binary and system libraries. Build it in `packages/write` with Rust and a C
toolchain for Zstandard.

```sh
cargo build --release --locked --bin co-geoparquet
time target/release/co-geoparquet build /absolute/path/to/input.parquet /tmp/rust.parquet
```

Use the Python CLI on `feat/deck-native-lines-polygons` with the same input and
options to compare decoded rows, LOD levels, row-group counts, and sizes. Each
GPQM records byte ranges for its own Parquet file. Encoders can produce different
bytes for the same rows.

The native CLI can read input in batches and sort payloads on disk for point,
line, and polygon data, including their supported multi-geometries. This mode
uses the same Parquet and GPQM output format and supports `--vertex-err` for
lines and polygons.

```sh
TMPDIR=/path/to/scratch co-geoparquet build input.parquet output.parquet --stream
```

`--batch-rows` controls the number of rows decoded at a time. Point LOD selection
spills to disk and supports the default selector. Line endpoints also spill to
disk for stroke grouping. Line and polygon selection keeps per-feature summaries
and its working indexes in memory while geometry and attributes are read,
sorted, and written in batches. Set `TMPDIR` to a volume with scratch space if
needed.

### GitHub Actions and Docker

The [Rust writer artifact workflow](../../.github/workflows/rust-writer.yml)
builds Linux archives for `amd64` and `arm64` and smoke-tests each archive in
Docker. Each archive contains the executable, its license, and a Dockerfile
that uses Debian Bookworm.

Set `RUN_ID` to a successful workflow run and choose the architecture of the
host that will run the container.

```sh
arch=arm64
artifact="co-geoparquet-linux-$arch"
gh run download "$RUN_ID" --name "$artifact" --dir dist
docker build --platform "linux/$arch" -t co-geoparquet:artifact - < "dist/$artifact.tar.gz"
docker run --rm --user "$(id -u):$(id -g)" --volume "$PWD:/data" \
  co-geoparquet:artifact build /data/input.parquet /data/output.parquet
```

To use the CLI in an existing Debian Bookworm-based image, extract
`co-geoparquet` into its build context and copy it with
`COPY --chmod=0755 co-geoparquet /usr/local/bin/co-geoparquet`.

## Use

```sh
co-geoparquet build input.parquet out.parquet    # -> out.parquet + out.gpqm
co-geoparquet inspect out.gpqm
```

Upload **both** files to a bucket that serves HTTP Range requests with CORS.

From Python:

```python
import co_geoparquet

co_geoparquet.build("input.parquet", "out.parquet")  # writes out.gpqm beside it
```
