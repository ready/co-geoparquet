# Vendored loaders.gl (temporary)

`loaders.gl/` is an esbuild bundle of **unreleased** loaders.gl master, for
[visgl/loaders.gl#4725](https://github.com/visgl/loaders.gl/pull/4725): `ParquetSource` opening
from a supplied (optionally trimmed) footer. The last release, 5.0.4, does not have it.
`packages/layers` installs the same build from `packages/layers/vendor/*.tgz`.

`loaders.gl/VERSION` names the build (`5.0.5-master.<loaders.gl commit>`).

## Rebuild

```sh
cd <loaders.gl checkout> && yarn && yarn build
cd <this repo> && scripts/vendor-loadersgl.sh <loaders.gl checkout>
```

## Remove, once a loaders.gl release includes #4725

1. In `packages/layers`: `npm install --save-dev --save-exact @loaders.gl/core@<release> @loaders.gl/tables@<release>`,
   raise the `@loaders.gl/*` peer ranges to `^<release>`, delete `packages/layers/vendor/`.
2. In `viewer/index.html`, point the five `@loaders.gl/*` import-map entries back at esm.sh
   (`https://esm.sh/@loaders.gl/core@<release>/geoarrow?deps=apache-arrow@21.2.0`, ...) and
   drop the paragraph about this directory.
3. Delete `viewer/vendor/`, `scripts/vendor-loadersgl.sh`, and the `vendor` copy in
   `docs/.vitepress/stage-viewer.mts`.
