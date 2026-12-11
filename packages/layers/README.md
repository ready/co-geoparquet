# `@ready.net/co-geoparquet-layers`

[![npm](https://img.shields.io/npm/v/@ready.net/co-geoparquet-layers?style=flat-square)](https://www.npmjs.com/package/@ready.net/co-geoparquet-layers)

Read a cloud-optimized GeoParquet artifact straight from object storage and draw it with
deck.gl: decode the manifest, plan a viewport into HTTP range requests, and render each row
group as it arrives.

Part of [co-geoparquet](https://github.com/ready/co-geoparquet). The companion Python
package, `co-geoparquet`, builds the artifacts this one reads.

> **Developed with AI.** Most of this project's code, tests and documentation were written by AI coding assistants (Anthropic's Claude, through Claude Code), directed and reviewed by a human maintainer. It has a test suite, but AI-written code can be wrong in ways that look right. Check its output against your own data, review it before you depend on it in production, and report anything that looks off.

## Install

This is the deck.gl 10 line, published as `2.x` betas under the npm `next` tag. Apps on
deck.gl 9 install `1.x`, the `latest` tag, built from the `deckgl-9` branch.

```sh
npm install @ready.net/co-geoparquet-layers@next
```

### Peer dependencies

| Package | Why |
|---|---|
| `@deck.gl/core` ^10.0.0-alpha.3 | The layer is a `CompositeLayer` |
| `@deck.gl/layers` ^10.0.0-alpha.3 | Its `ScatterplotLayer`, `PathLayer` and `SolidPolygonLayer` draw the geometry |
| `@math.gl/geometry` ^5.0.5 | earcut, to triangulate polygon fills |
| `@loaders.gl/core` ^5.0.5 | `COGeoParquetSource` is a loaders.gl 5 `DataSource` |
| `@loaders.gl/tables` ^5.0.5 | Its `ParquetSource` reads the row groups, with or without a manifest |
| `apache-arrow` >=21 | The record batches the source yields |

The deck.gl and math.gl packages are optional: only the `./layers` entry point needs them. See
[Installing](https://github.com/ready/co-geoparquet/blob/master/docs/guide/installing.md).

## Usage

```js
import { COGeoParquetLayer } from "@ready.net/co-geoparquet-layers/layers";

new COGeoParquetLayer({ id: "buildings", source: "https://…/buildings.parquet" });
```

The layer looks for `buildings.gpqm` beside the file. Found, it plans the current view into
byte ranges, fetches the row groups it needs, and picks its deck.gl sublayer (Scatterplot /
Path / Polygon) from the geometry it finds. Not found, it reads the file whole as **plain
GeoParquet**, with no viewport planning. Pass `missingManifest: "error"` to get an error
instead.

## Entry points

| Import | Contains |
|---|---|
| `@ready.net/co-geoparquet-layers` | `COGeoParquetSource` (a loaders.gl 5 `DataSource`), manifest decoding, view planning, the byte-range stack, error types. No Parquet reader, no deck.gl |
| `@ready.net/co-geoparquet-layers/layers` | `COGeoParquetLayer` and the deck.gl layers it draws with |
| `@ready.net/co-geoparquet-layers/plain` | **Deprecated**: `openPlainParquet`. Use the source |

## Documentation

- [deck.gl layer and props](https://github.com/ready/co-geoparquet/blob/master/docs/guide/deckgl-layer.md)
- [Attribute columns and styling](https://github.com/ready/co-geoparquet/blob/master/docs/guide/attributes.md)
- [Simplify by zoom](https://github.com/ready/co-geoparquet/blob/master/docs/guide/simplify.md)
- [Plain GeoParquet without a manifest](https://github.com/ready/co-geoparquet/blob/master/docs/guide/plain-geoparquet.md)
- [Using the source without deck.gl](https://github.com/ready/co-geoparquet/blob/master/docs/guide/source.md)
- [Errors](https://github.com/ready/co-geoparquet/blob/master/docs/guide/errors.md)
- [Format specification](https://github.com/ready/co-geoparquet/blob/master/docs/FORMAT.md)

## Development

`dist/` is gitignored, and the docs site and demo viewer import from it, so build first:

```sh
npm install && npm run build && npm test
```

## License

MIT — see [LICENSE](./LICENSE).
