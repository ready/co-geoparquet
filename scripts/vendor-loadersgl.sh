#!/usr/bin/env bash
# Vendor an unreleased loaders.gl build into this repo, from a loaders.gl checkout.
#
#   scripts/vendor-loadersgl.sh <loaders.gl checkout> [version]
#
# Writes:
#   packages/layers/vendor/loaders.gl-{core,tables}-<version>.tgz   (installed as devDependencies)
#   viewer/vendor/loaders.gl/                                       (the viewer's import-map targets)
#
# The checkout must already be built (`yarn && yarn build` there). <version> defaults to
# 5.0.5-master.<short sha>. Absolute paths of the build machine that loaders.gl's bundled
# workers carry in comments are rewritten before anything is written here.
# Remove all of it once a loaders.gl release has the change: see viewer/vendor/README.md.
set -euo pipefail

src=$(cd "${1:?usage: $0 <loaders.gl checkout> [version]}" && pwd)
repo=$(cd "$(dirname "$0")/.." && pwd)
sha=$(git -C "$src" rev-parse --short=7 HEAD)
version=${2:-5.0.5-master.$sha}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for m in core tables; do
  [ -f "$src/modules/$m/dist/index.js" ] || { echo "$src/modules/$m is not built; run yarn build there" >&2; exit 1; }
  rsync -a --exclude node_modules "$src/modules/$m/" "$work/$m/"
  # Published versions; @loaders.gl/* siblings resolve to the latest release on npm.
  jq --arg v "$version" '.version = $v
    | if .dependencies then .dependencies |= with_entries(
        if (.key | startswith("@loaders.gl/")) then .value = "5.0.4" else . end) else . end
    | if .peerDependencies["@loaders.gl/core"] then .peerDependencies["@loaders.gl/core"] = $v else . end
    | del(.scripts)' "$work/$m/package.json" > "$work/$m/package.json.new"
  mv "$work/$m/package.json.new" "$work/$m/package.json"
done

python3 - "$work" "$src" <<'EOF'
import os, sys
work, src = sys.argv[1], sys.argv[2].encode()
home = os.path.expanduser("~").encode()
for d, _, files in os.walk(work):
    for f in files:
        p = os.path.join(d, f)
        b = open(p, "rb").read()
        if src in b or home + b"/" in b:
            open(p, "wb").write(b.replace(src + b"/", b"loaders.gl/").replace(home + b"/", b"~/"))
EOF

rm -f "$repo"/packages/layers/vendor/loaders.gl-*.tgz
mkdir -p "$repo/packages/layers/vendor"
for m in core tables; do (cd "$work/$m" && npm pack --silent --pack-destination "$repo/packages/layers/vendor" >/dev/null); done
(cd "$repo/packages/layers" && npm install --save-dev --save-exact \
  "./vendor/loaders.gl-core-$version.tgz" "./vendor/loaders.gl-tables-$version.tgz")

# One entry per bare specifier the compiled package imports; split so they share modules.
# Arrow stays external (the page has exactly one); `apache-arrow/type` is aliased to the root,
# which exports the same classes, so the import map needs no deep entry.
entries="$work/entries"
mkdir -p "$entries"
echo 'export * from "@loaders.gl/core";'              > "$entries/core.js"
echo 'export * from "@loaders.gl/core/geoarrow";'     > "$entries/core-geoarrow.js"
echo 'export * from "@loaders.gl/core/loader-utils";' > "$entries/core-loader-utils.js"
echo 'export * from "@loaders.gl/core/schema-utils";' > "$entries/core-schema-utils.js"
echo 'export * from "@loaders.gl/tables/parquet";'    > "$entries/tables-parquet.js"
out="$repo/viewer/vendor/loaders.gl"
rm -rf "$out"
NODE_PATH="$repo/packages/layers/node_modules" "$src/node_modules/.bin/esbuild" "$entries"/*.js \
  --bundle --splitting --format=esm --platform=browser --target=es2022 --minify \
  --external:apache-arrow --alias:apache-arrow/type=apache-arrow \
  --outdir="$out" '--chunk-names=chunks/[name]-[hash]' \
  "--define:__VERSION__=\"$version\"" --log-level=warning
# ParquetSource starts its worker from `../parquet-source-worker.js` next to the chunk that
# holds it (chunks/), i.e. from this directory.
cp "$work/tables/dist/parquet-source-worker.js" "$out/parquet-source-worker.js"
echo "$version" > "$out/VERSION"

if grep -rqF "$src" "$out" || grep -rqF "$HOME/" "$out"; then
  echo "a local path survived in $out" >&2; exit 1
fi
echo "vendored loaders.gl $version"
