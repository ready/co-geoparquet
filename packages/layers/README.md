# `@ready.net/co-geoparquet-layers`

[![npm](https://img.shields.io/npm/v/@ready.net/co-geoparquet-layers?style=flat-square)](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers)

Read a cloud-optimized GeoParquet artifact straight from object storage and draw it with
deck.gl — decoding the manifest, planning a viewport into HTTP range requests, and
rendering each row group as it arrives.

Part of [co-geoparquet](https://github.com/ready/co-geoparquet). The companion Python
package, `co-geoparquet`, builds the artifacts this one reads.

> **Developed with AI.** Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite and its performance numbers are measured, not estimated, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.

## Install

```sh
npm install @ready.net/co-geoparquet-layers
```

### Peer dependencies

Required:

| Package | Why |
|---|---|
| `@deck.gl/core` ^10.0.0-alpha.2 | The layer is a `CompositeLayer` |
| `@geoarrow/deck.gl-geoarrow` ^0.4.2 | Draws the GeoArrow columns; brings its own deck.gl layer packages |
| `@loaders.gl/core` ^5.0.1 | `COGeoParquetSource` is a loaders.gl 5 `DataSource` |
| `apache-arrow` >=21 | The record batches the source yields |

On deck.gl 10.0.0-alpha.2 an app also needs two npm `overrides` (deck.gl alpha.2 pins
`@loaders.gl/core` 5.0.0-rc.2, and `@geoarrow/deck.gl-geoarrow` 0.4.2 peers deck.gl ^9) — copy
them from this package's `package.json`; see
[Installing](https://github.com/ready/co-geoparquet/blob/master/docs/guide/installing.md).

Optional, each reached through a dynamic `import()` so you only install what you use:

| Package | Needed for |
|---|---|
| `hyparquet`, `hyparquet-compressors` | Reading an artifact through its manifest |
| `parquet-wasm` ^0.6 | Reading a plain `.parquet` with no manifest. Carries a 5.5 MB wasm binary |

## Usage

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "buildings", source: "https://…/buildings.parquet" });
```

The layer probes for `buildings.gpqm` beside the file with a one-byte range GET. Found, it
plans the current view into byte ranges, fetches the row groups it needs, and picks its
deck.gl sublayer (Scatterplot / Path / Polygon) from the geometry it actually finds — you
never pass a geometry type. Not found, the file is read as **plain GeoParquet** —
whole, every row group, no viewport planning — which is what makes a `.parquet` link
someone sent you render at all. Pass `missingManifest: "error"` if you would rather hear
about a missing manifest than work around it.

## Entry points

| Import | Contains |
|---|---|
| `@ready.net/co-geoparquet-layers` | `COGeoParquetSource` (a loaders.gl 5 `DataSource`), manifest decoding, view planning, the byte-range stack, error types. No Parquet reader, no deck.gl |
| `@ready.net/co-geoparquet-layers/layers` | `COGeoParquetLayer`. Separate because it pulls in `@geoarrow/deck.gl-geoarrow`, whose published ESM build does not resolve under plain Node |
| `@ready.net/co-geoparquet-layers/hyparquet` | **Deprecated**, kept for one release: `createHyparquetFetcher`. Use the source |
| `@ready.net/co-geoparquet-layers/plain` | **Deprecated**, kept for one release: `openPlainParquet`. Use the source |

## Documentation

- [deck.gl layer and props](https://github.com/ready/co-geoparquet/blob/master/docs/guide/deckgl-layer.md)
- [Attribute columns and styling](https://github.com/ready/co-geoparquet/blob/master/docs/guide/attributes.md)
- [Simplify by zoom](https://github.com/ready/co-geoparquet/blob/master/docs/guide/simplify.md)
- [Plain GeoParquet without a manifest](https://github.com/ready/co-geoparquet/blob/master/docs/guide/plain-geoparquet.md)
- [Using the source without deck.gl](https://github.com/ready/co-geoparquet/blob/master/docs/guide/source.md)
- [Errors](https://github.com/ready/co-geoparquet/blob/master/docs/guide/errors.md)
- [Format specification](https://github.com/ready/co-geoparquet/blob/master/docs/FORMAT.md)

## Development

`dist/` is gitignored and the docs site and demo viewer both import from it, so the build
is not optional in a checkout:

```sh
npm install && npm run build && npm test
```

## License

MIT — see [LICENSE](./LICENSE).
