#!/usr/bin/env bash
# Install the published @ready.net/co-geoparquet-layers into a throwaway project and check it is
# healthy: smoke/npm/smoke.test.mjs (runtime) and smoke/npm/consumer.ts (types, via tsc).
#
# Usage:
#   smoke/run-npm.sh                 # whatever the registry currently calls latest
#   smoke/run-npm.sh 0.1.1           # a specific published version, asserted to be what installs
#   smoke/run-npm.sh path/to/pkg.tgz # a local `npm pack` tarball (no registry, no token)
#
# Registry installs come from npmjs.com and need no token; NPM_REGISTRY overrides the registry.
# Peers install unpinned on purpose: a consumer starting today gets today's deck.gl, Arrow and
# hyparquet, so the weekly run is what tells us an upstream release broke the published package
# while nothing here changed. SMOKE_KEEP=1 leaves the project behind for debugging.
set -euo pipefail

PKG="@ready.net/co-geoparquet-layers"
REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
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
  printf '@ready.net:registry=%s\n' "$REGISTRY" > .npmrc
  SPEC="$PKG@$SOURCE"
  # "latest" is whatever the registry resolves; a named version must install exactly.
  EXPECT_VERSION=""
  [ "$SOURCE" != "latest" ] && EXPECT_VERSION="$SOURCE"
  echo "==> source: $REGISTRY  spec: $SPEC"
fi

echo "==> installing the package and the peers a consumer would have"
# A version published seconds ago is missing from npmjs's read path for a few minutes ("may
# take a few minutes to become available"), and the post-publish CI job asks exactly then.
# Wait for it to appear before installing. --prefer-online throughout: npm otherwise reuses
# the cached packument that lacked the version for as long as its max-age allows.
if [ -n "$EXPECT_VERSION" ] && [[ "$SOURCE" != *.tgz ]]; then
  for attempt in $(seq 1 30); do
    npm view --prefer-online "$SPEC" version >/dev/null 2>&1 && break
    [ "$attempt" = 30 ] && { echo "$SPEC not on $REGISTRY after 10 minutes" >&2; exit 1; }
    echo "   $SPEC not on the registry yet, checking again in 20s (attempt $attempt)"
    sleep 20
  done
fi

# Retried for transient network failures.
for attempt in 1 2 3; do
  if npm install --prefer-online --no-audit --no-fund --loglevel=error "$SPEC" \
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
