# Changelog

## [0.2.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.1.4...co-geoparquet-layers-v0.2.0) (2026-11-17)


### ⚠ BREAKING CHANGES

* **write:** rename pipelines and configs to Point and Geometry

### Features

* **write:** default --feature-levels to as many as the data needs ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))
* **write:** rank strokes by class first with --class-order ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))
* **write:** rename pipelines and configs to Point and Geometry ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))


### Bug Fixes

* **write:** honour --spill-dir on line and polygon builds ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))


### Performance Improvements

* **write:** assign lod levels in duckdb sql ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))
* **write:** quantize point inputs in duckdb without a staging copy ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))
* **write:** read line sources once and drop the per-feature python loop ([d20fc3b](https://github.com/ready/co-geoparquet/commit/d20fc3b80628c4c6b193faa0ded1f7d52c11884f))

## [0.1.4](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.1.3...co-geoparquet-layers-v0.1.4) (2026-10-19)


### Documentation

* **layers:** add npm version badge to README ([dfe05ea](https://github.com/ready/co-geoparquet/commit/dfe05eaa59e5ca3a2d817c7f6d92532ebba2512f))

## [0.1.3](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.1.2...co-geoparquet-layers-v0.1.3) (2026-10-07)


### Features

* **buffer, io:** implement fetch revalidation and add related tests ([ba55603](https://github.com/ready/co-geoparquet/commit/ba55603c322c4b2713c107f3c18c945448ba7042))

## [0.1.2](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.1.1...co-geoparquet-layers-v0.1.2) (2026-09-24)


### ⚠ Required peer dependency

* **`@loaders.gl/geoarrow` (^4.4.5) is now required.** `layer-support.ts` imports
  `getGeoArrowGeometryInfo` from it statically and the package barrel re-exports that
  module, so it is needed even by a consumer who only imports `decodeManifest` and never
  constructs a layer. Install it alongside the other peers; an upgrade without it fails at
  module resolution, not at render time
  ([f4a966f](https://github.com/ready/co-geoparquet/commit/f4a966f2daca5ffa660b84687ce24cbc632c0831))

### Bug Fixes

* **layers:** stop deriving a vertex-thinning threshold on an artifact whose manifest
  declares no `vertex_err`. Thinning was already a documented no-op there, but the
  threshold was still computed from the camera -- and `qMinForZoom` moves about 8 codes per
  zoom level, so every zoom changed it and rebuilt every held row group's Arrow batch and
  GPU buffers to produce an identical frame. Measured on a 125M-point artifact at a
  500,000-row budget: ~190 ms of blocking main-thread work per zoom settle, now zero
  ([159fa6f](https://github.com/ready/co-geoparquet/commit/159fa6fa1bb475ed7b66ab91217d64ea7829aad0))

### Features

* **layers:** validate a batch's GeoArrow layout against the extension type it declares
  ([f4a966f](https://github.com/ready/co-geoparquet/commit/f4a966f2daca5ffa660b84687ce24cbc632c0831))

## [0.1.1](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.1.0...co-geoparquet-layers-v0.1.1) (2026-09-11)


### Features

* enhance GeoParquet handling and improve error management ([4dcad7d](https://github.com/ready/co-geoparquet/commit/4dcad7d9ee8456962758fae0e0634911f0f50c40))
* refactor imports to co_geoparquet namespace across tests and viewer files ([bc348a1](https://github.com/ready/co-geoparquet/commit/bc348a1b909175d5f0ae72caccd1429a6e98516d))


### Bug Fixes

* update import paths for COGeoParquetLayer to use new subpath ([52f431c](https://github.com/ready/co-geoparquet/commit/52f431cd255dcaeab8295a043b64f4adbfcb61de))
