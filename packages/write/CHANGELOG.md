# Changelog

## [0.5.1](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.5.0...co-geoparquet-v0.5.1) (2026-12-12)


### Features

* **write:** add inspect and embed-footer to the native CLI ([649feae](https://github.com/ready/co-geoparquet/commit/649feae1628d21763ad324431381b62ba2c53ad3))


### Bug Fixes

* **release:** stop re-releasing layers as 2.0.0-beta.0 and bump uv.lock with each release ([649feae](https://github.com/ready/co-geoparquet/commit/649feae1628d21763ad324431381b62ba2c53ad3))
* **write:** make Rust and Python writers produce identical artifacts ([649feae](https://github.com/ready/co-geoparquet/commit/649feae1628d21763ad324431381b62ba2c53ad3))

## [0.5.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.4.2...co-geoparquet-v0.5.0) (2026-12-12)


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


### Documentation

* **lines:** document adaptive line LOD behavior ([3f920bd](https://github.com/ready/co-geoparquet/commit/3f920bd4e0d5ee9edf35aec797566d9b001af677))

## [0.4.2](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.4.1...co-geoparquet-v0.4.2) (2026-12-12)


### Features

* **write:** preserve source metadata in generated artifacts ([#64](https://github.com/ready/co-geoparquet/issues/64)) ([7595699](https://github.com/ready/co-geoparquet/commit/7595699b2e5370530be5e5e863a6f30dad56ea57))

## [0.4.1](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.4.0...co-geoparquet-v0.4.1) (2026-12-12)


### Features

* **ci:** add manual recovery publishing for tagged Python releases ([10bc856](https://github.com/ready/co-geoparquet/commit/10bc8567b8d5bc256772a6e8b3e3e1cd0951ca24))
* **write:** expose the native Rust build to Python callers ([10bc856](https://github.com/ready/co-geoparquet/commit/10bc8567b8d5bc256772a6e8b3e3e1cd0951ca24))


### Bug Fixes

* **write:** package portable Python wheels with validated geometry I/O ([#62](https://github.com/ready/co-geoparquet/issues/62)) ([10bc856](https://github.com/ready/co-geoparquet/commit/10bc8567b8d5bc256772a6e8b3e3e1cd0951ca24))

## [0.4.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.3.2...co-geoparquet-v0.4.0) (2026-12-11)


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


### Documentation

* **lines:** document adaptive line LOD behavior ([6d9340e](https://github.com/ready/co-geoparquet/commit/6d9340e576956a772543c4530363eb83adf18f06))

## [0.3.2](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.3.1...co-geoparquet-v0.3.2) (2026-12-10)


### Bug Fixes

* **write:** apply byte stream split to nested GeoArrow coordinates ([#54](https://github.com/ready/co-geoparquet/issues/54)) ([40a5109](https://github.com/ready/co-geoparquet/commit/40a5109c235dfd3f3a5b890831e6109de3599c7d))

## [0.3.1](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.3.0...co-geoparquet-v0.3.1) (2026-12-09)


### Bug Fixes

* **write:** build from GeoArrow-encoded GeoParquet input ([#48](https://github.com/ready/co-geoparquet/issues/48)) ([4d769c6](https://github.com/ready/co-geoparquet/commit/4d769c6a69cca2d5b4ce9e7c25f692e3f1afbf1b))

## [0.3.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.2.0...co-geoparquet-v0.3.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **deps:** the `./hyparquet` subpath export, `createHyparquetFetcher` and the `reader: "hyparquet" | "loaders.gl"` source option are removed, and `@loaders.gl/tables` is now a required peer dependency while `hyparquet` and `hyparquet-compressors` are no longer used. Use `COGeoParquetSource` or `COGeoParquetLayer`, drop the `reader` option, and install `@loaders.gl/tables`. feat(write): embed trimmed parquet footer in manifests feat(write): add embed-footer command for existing artifacts fix(layers): raise ObjectChangedError on plain path when file changes

### Features

* **layers:** open loaders.gl reader from a supplied parquet footer ([#39](https://github.com/ready/co-geoparquet/issues/39)) ([0b8de43](https://github.com/ready/co-geoparquet/commit/0b8de436b7c044a8f817e48f6b3fac026961e425))


### Build System

* **deps:** vendor unreleased loaders.gl build for viewer and layers ([0b8de43](https://github.com/ready/co-geoparquet/commit/0b8de436b7c044a8f817e48f6b3fac026961e425))

## [0.2.0](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.7...co-geoparquet-v0.2.0) (2026-11-17)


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


### Documentation

* update badge styles in README files for consistency ([b814ffe](https://github.com/ready/co-geoparquet/commit/b814ffe5ff580aef70a295a8235400b45d2a6725))

## [0.1.7](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.6...co-geoparquet-v0.1.7) (2026-10-29)


### Features

* **release:** enable publishing to PyPI with trusted publishing setup ([f1df2d5](https://github.com/ready/co-geoparquet/commit/f1df2d57ee200ee3ce6807d0a4d7e870b6cf2629))

## [0.1.6](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.5...co-geoparquet-v0.1.6) (2026-10-19)


### Features

* **generate_pins:** add masking for created_by in checksum calculation ([d0f3c32](https://github.com/ready/co-geoparquet/commit/d0f3c320cb5e6ba9946487e72eb2bf11fbe594eb))

## [0.1.5](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.4...co-geoparquet-v0.1.5) (2026-10-06)


### Features

* **selector:** update default selector behavior for geometry types ([3d42d54](https://github.com/ready/co-geoparquet/commit/3d42d54d801d3f8719368b9514a663bcc5e8a20f))

## [0.1.4](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.3...co-geoparquet-v0.1.4) (2026-09-24)


### Documentation

* correct stale module references in docstrings: `vertex_stream.py` and
  `_decode_geometry_batch` no longer exist and are now named as
  `build/feature_builder.py` and `_prepare_batch`; `io/__init__.py` describes the reader as
  it is rather than the `sidecar.py`/`geoparquet.py` split it replaced
  ([f4a966f](https://github.com/ready/co-geoparquet/commit/f4a966f2daca5ffa660b84687ce24cbc632c0831))
* remove citations of a non-public repository from comments, keeping the measurements they
  supported ([f4a966f](https://github.com/ready/co-geoparquet/commit/f4a966f2daca5ffa660b84687ce24cbc632c0831))

**No functional change.** This release touches comments and docstrings only; the writer's
behaviour, its output bytes and its CLI are identical to 0.1.3. It is cut because the
release train bumps both packages together, not because anything here changed.

## [0.1.3](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.2...co-geoparquet-v0.1.3) (2026-09-12)


### Features

* Implement stages 2-4 of the streaming vertex build path for GeoParquet ([1732d40](https://github.com/ready/co-geoparquet/commit/1732d4089d3e8c54163c3c1e2c37bce9af0b29c3))

## [0.1.2](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.1...co-geoparquet-v0.1.2) (2026-09-11)


### Features

* add support for addressed attribute columns in GeoParquet with corresponding tests and fixtures ([17b8269](https://github.com/ready/co-geoparquet/commit/17b8269006413a4626b666386684d9e33cf49f13))
* update documentation and CI configuration for improved clarity and functionality ([5305d39](https://github.com/ready/co-geoparquet/commit/5305d391315697100a5afcc41d0d1c13104530ff))

## [0.1.1](https://github.com/ready/co-geoparquet/compare/co-geoparquet-v0.1.0...co-geoparquet-v0.1.1) (2026-09-10)


### Features

* Add demo scripts for building and planning cogp artifacts ([8ea0dd0](https://github.com/ready/co-geoparquet/commit/8ea0dd05988324396ef4a43ed5e3aa3408db926e))
* add rendering and view plan modules for GeoArrow layers ([24feeac](https://github.com/ready/co-geoparquet/commit/24feeac8ed78fb2b8fb8ccf0cf9ebee180c748d7))
* **build:** optimize table chunking to prevent Arrow offset overflow ([a28f5ca](https://github.com/ready/co-geoparquet/commit/a28f5ca9a0bd690902974f9c62e48c43148e6213))
* refactor imports to co_geoparquet namespace across tests and viewer files ([bc348a1](https://github.com/ready/co-geoparquet/commit/bc348a1b909175d5f0ae72caccd1429a6e98516d))
* **viewer:** add Hilbert curve overlay and manifest inspector ([617e737](https://github.com/ready/co-geoparquet/commit/617e7375d85fa70ee190b77ad7930dc12e92cc3a))
