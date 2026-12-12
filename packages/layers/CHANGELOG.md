# Changelog

## [2.0.0-beta.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v2.0.0-beta.0...co-geoparquet-layers-v2.0.0-beta.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* **layers:** draw every geometry with deck.gl's own layers, ([#43](https://github.com/ready/co-geoparquet/issues/43))
* **layers:** the `renderer` prop is removed; the layer reports it through onError and otherwise ignores it. Drop @geoarrow/deck.gl-geoarrow and its npm `overrides` entry, and install @deck.gl/layers and @math.gl/geometry if the app does not already have them. A `sublayer` factory that builds GeoArrow layers keeps working if the app installs that package itself.

### Features

* **layers:** add keepPreviousView to keep the last level drawn while the next loads ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **layers:** draw every geometry with deck.gl's own layers, ([#43](https://github.com/ready/co-geoparquet/issues/43)) ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **lod:** add spatial polygon selectors and automatic selection ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))


### Bug Fixes

* **layers:** count lines hidden by feature_cap out of loaded features ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **layers:** trim over-long 206 range responses from dev servers ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **polygon-lod:** preserve measure names and cap overview bounds at 180/90 ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **viewer:** skip re-opening the loaded dataset and stop __cogpZoom hanging on plain reads ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))


### Performance Improvements

* **layers:** cut zoom-out frame time on large polygon views ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))

## [2.0.0-beta.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v2.0.0-beta.0...co-geoparquet-layers-v2.0.0-beta.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* **layers:** draw every geometry with deck.gl's own layers, ([#43](https://github.com/ready/co-geoparquet/issues/43))
* **layers:** the `renderer` prop is removed; the layer reports it through onError and otherwise ignores it. Drop @geoarrow/deck.gl-geoarrow and its npm `overrides` entry, and install @deck.gl/layers and @math.gl/geometry if the app does not already have them. A `sublayer` factory that builds GeoArrow layers keeps working if the app installs that package itself.

### Features

* **layers:** add keepPreviousView to keep the last level drawn while the next loads ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **layers:** draw every geometry with deck.gl's own layers, ([#43](https://github.com/ready/co-geoparquet/issues/43)) ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **lod:** add spatial polygon selectors and automatic selection ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))


### Bug Fixes

* **layers:** count lines hidden by feature_cap out of loaded features ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **layers:** trim over-long 206 range responses from dev servers ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **polygon-lod:** preserve measure names and cap overview bounds at 180/90 ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))
* **viewer:** skip re-opening the loaded dataset and stop __cogpZoom hanging on plain reads ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))


### Performance Improvements

* **layers:** cut zoom-out frame time on large polygon views ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))

## [2.0.0-beta.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.3.0...co-geoparquet-layers-v2.0.0-beta.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **layers:** the `renderer` prop is removed; the layer reports it through onError and otherwise ignores it. Drop @geoarrow/deck.gl-geoarrow and its npm `overrides` entry, and install @deck.gl/layers and @math.gl/geometry if the app does not already have them. A `sublayer` factory that builds GeoArrow layers keeps working if the app installs that package itself.

### Features

* **layers:** add keepPreviousView to keep the last level drawn while the next loads ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))
* **lod:** add spatial polygon selectors and automatic selection ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))


### Bug Fixes

* **layers:** count lines hidden by feature_cap out of loaded features ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))
* **layers:** trim over-long 206 range responses from dev servers ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))
* **polygon-lod:** preserve measure names and cap overview bounds at 180/90 ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))
* **viewer:** skip re-opening the loaded dataset and stop __cogpZoom hanging on plain reads ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))


### Performance Improvements

* **layers:** cut zoom-out frame time on large polygon views ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))

## [0.3.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-layers-v0.2.0...co-geoparquet-layers-v0.3.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **deps:** the `./hyparquet` subpath export, `createHyparquetFetcher` and the `reader: "hyparquet" | "loaders.gl"` source option are removed, and `@loaders.gl/tables` is now a required peer dependency while `hyparquet` and `hyparquet-compressors` are no longer used. Use `COGeoParquetSource` or `COGeoParquetLayer`, drop the `reader` option, and install `@loaders.gl/tables`. feat(write): embed trimmed parquet footer in manifests feat(write): add embed-footer command for existing artifacts fix(layers): raise ObjectChangedError on plain path when file changes
* **layers:** the optional peer dependency parquet-wasm is replaced by @loaders.gl/tables (^5.0.4). Apps that open manifest-less GeoParquet must install @loaders.gl/tables instead of parquet-wasm and map @loaders.gl/tables/parquet in their import map. Peer ranges rise to @deck.gl/core ^10.0.0-alpha.3 and @loaders.gl/core ^5.0.3. The @loaders.gl/core npm override is no longer needed; only the @geoarrow/deck.gl-geoarrow override remains.

### Features

* **layers:** open loaders.gl reader from a supplied parquet footer ([#39](https://github.com/ready/co-geoparquet/issues/39)) ([0b8de43](https://github.com/ready/co-geoparquet/commit/0b8de436b7c044a8f817e48f6b3fac026961e425))


### Bug Fixes

* **viewer:** keep filled polygons drawing after switching from outline ([5da0eb5](https://github.com/ready/co-geoparquet/commit/5da0eb57254226afc7b21a468084a28c55f77894))


### Performance Improvements

* **layers:** pass concurrency to ParquetSource reads on the plain path ([5da0eb5](https://github.com/ready/co-geoparquet/commit/5da0eb57254226afc7b21a468084a28c55f77894))
* **layers:** send plain-path reads through core.fetch and abort in flight ([5da0eb5](https://github.com/ready/co-geoparquet/commit/5da0eb57254226afc7b21a468084a28c55f77894))


### Build System

* **deps:** vendor unreleased loaders.gl build for viewer and layers ([0b8de43](https://github.com/ready/co-geoparquet/commit/0b8de436b7c044a8f817e48f6b3fac026961e425))


### Continuous Integration

* **layers:** read the version stamp from src/version.ts ([5da0eb5](https://github.com/ready/co-geoparquet/commit/5da0eb57254226afc7b21a468084a28c55f77894))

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
