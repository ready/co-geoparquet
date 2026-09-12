#!/usr/bin/env bash
# Install the published @ready/co-geoparquet-layers into a throwaway project and check it is
# healthy: smoke/npm/smoke.test.mjs (runtime) and smoke/npm/consumer.ts (types, via tsc).
#
# Usage:
#   smoke/run-npm.sh                 # whatever the registry currently calls latest
#   smoke/run-npm.sh 0.1.1           # a specific published version, asserted to be what installs
#   smoke/run-npm.sh path/to/pkg.tgz # a local `npm pack` tarball (no registry, no token)
#
# Registry installs need NODE_AUTH_TOKEN with `read:packages` (see docs/guide/installing.md).
# Peers install unpinned on purpose: a consumer starting today gets today's deck.gl, Arrow and
# hyparquet, so the weekly run is what tells us an upstream release broke the published package
# while nothing here changed. SMOKE_KEEP=1 leaves the project behind for debugging.
set -euo pipefail

PKG="@ready/co-geoparquet-layers"
REGISTRY="${NPM_REGISTRY:-https://npm.pkg.github.com}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
SOURCE="${1:-latest}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cogp-npm-smoke.XXXXXX")"
cleanup() { [ -n "${SMOKE_KEEP:-}" ] && echo "kept $WORK" || rm -rf "$WORK"; }
trap cleanup EXIT

cd "$WORK"
printf '{\n  "name": "co-geoparquet-npm-smoke",\n  "private": true,\n  "version": "0.0.0",\n  "type": "module"\n}\n' > package.json

if [[ "$SOURCE" == *.tgz ]]; then
  # Local tarball: exactly the bytes `npm publish` would upload, without needing the registry.
  SPEC="$(cd "$(dirname "$SOURCE")" && pwd)/$(basename "$SOURCE")"
  EXPECT_VERSION="${2:-}"
  echo "==> source: local tarball $SPEC"
else
  : "${NODE_AUTH_TOKEN:?a token with read:packages is required to install from $REGISTRY}"
  cat > .npmrc <<NPMRC
@ready:registry=$REGISTRY
//${REGISTRY#https://}/:_authToken=\${NODE_AUTH_TOKEN}
NPMRC
  SPEC="$PKG@$SOURCE"
  # "latest" is whatever the registry resolves; a named version must install exactly.
  EXPECT_VERSION=""
  [ "$SOURCE" != "latest" ] && EXPECT_VERSION="$SOURCE"
  echo "==> source: $REGISTRY  spec: $SPEC"
fi

echo "==> installing the package and the peers a consumer would have"
# Retried: a version published seconds ago can 404 on the registry's read path for a short
# while, and the post-publish CI job runs exactly that soon after.
for attempt in 1 2 3; do
  if npm install --no-audit --no-fund --loglevel=error "$SPEC" \
       @deck.gl/core @geoarrow/deck.gl-geoarrow apache-arrow \
       hyparquet hyparquet-compressors parquet-wasm typescript; then
    break
  fi
  [ "$attempt" = 3 ] && { echo "install failed after 3 attempts" >&2; exit 1; }
  echo "   install failed, retrying in 15s (attempt $attempt)"
  sleep 15
done

INSTALLED="$(node -p "require('$WORK/node_modules/$PKG/package.json').version")"
echo "==> installed $PKG@$INSTALLED"

cp "$HERE/npm/smoke.test.mjs" "$HERE/npm/consumer.ts" .
cat > tsconfig.json <<'TSCONFIG'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": []
  },
  "files": ["consumer.ts"]
}
TSCONFIG

echo "==> runtime checks"
FIXTURE_ROOT="$REPO_ROOT/conformance" REPO_ROOT="$REPO_ROOT" EXPECT_VERSION="$EXPECT_VERSION" \
  node --test smoke.test.mjs

echo "==> type checks (bundler resolution, the shipped .d.ts files)"
./node_modules/.bin/tsc -p tsconfig.json

echo "==> $PKG@$INSTALLED is healthy"
