#!/usr/bin/env bash
# Install the published `co-geoparquet` into a throwaway venv and check it is healthy with
# smoke/python/test_published.py.
#
# Usage:
#   smoke/run-python.sh                    # the wheel attached to the latest co-geoparquet-v* release
#   smoke/run-python.sh wheel v0.1.2       # that release's wheel   (tag: co-geoparquet-v0.1.2)
#   smoke/run-python.sh git                # the `pip install git+...@TAG` form docs/guide/installing.md
#                                          # tells consumers to use - builds from source at the tag
#   smoke/run-python.sh path/to.whl [VERSION]   # a locally built wheel, before it is ever published
#
# The venv gets the package and pytest, and NOTHING else: no `[dev]` extra, no editable repo.
# That is the point - it is the install a consumer gets, so a dependency the wheel forgot to
# declare fails here instead of in their project. SMOKE_KEEP=1 leaves the venv behind.
set -euo pipefail

REPO="${SMOKE_REPO:-ready/co-geoparquet}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
MODE="${1:-wheel}"
TAG="${2:-}"

PYTHON="${SMOKE_PYTHON:-$(command -v python3.12 || command -v python3)}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cogp-py-smoke.XXXXXX")"
cleanup() { [ -n "${SMOKE_KEEP:-}" ] && echo "kept $WORK" || rm -rf "$WORK"; }
trap cleanup EXIT

resolve_tag() {
  # `co-geoparquet-layers-v*` also begins with "co-geoparquet-", so match the version
  # separator too or the newest npm release wins and pip is handed a tag with no wheel.
  gh release list --repo "$REPO" --limit 50 --json tagName \
    -q '[.[].tagName | select(test("^co-geoparquet-v"))][0]'
}

EXPECT_VERSION=""
if [[ "$MODE" == *.whl ]]; then
  SPEC="$(cd "$(dirname "$MODE")" && pwd)/$(basename "$MODE")"
  EXPECT_VERSION="${2:-}"          # optional: the version this wheel is supposed to be
  echo "==> source: local wheel $SPEC"
else
  [ -n "$TAG" ] || TAG="$(resolve_tag)"
  [ -n "$TAG" ] || { echo "no co-geoparquet-v* release found in $REPO" >&2; exit 1; }
  # Accept the tag, the tag without its prefix, or a bare version: `co-geoparquet-v0.1.2`,
  # `v0.1.2` and `0.1.2` all name the same release, and a workflow input gets typed by hand.
  EXPECT_VERSION="${TAG#co-geoparquet-}"
  EXPECT_VERSION="${EXPECT_VERSION#v}"
  TAG="co-geoparquet-v$EXPECT_VERSION"
  case "$MODE" in
    wheel)
      gh release download "$TAG" --repo "$REPO" --pattern '*.whl' --dir "$WORK"
      SPEC="$(echo "$WORK"/*.whl)"
      echo "==> source: release asset $(basename "$SPEC") from $TAG"
      ;;
    git)
      SPEC="co-geoparquet @ git+https://github.com/$REPO@$TAG#subdirectory=packages/write"
      echo "==> source: the documented git install at $TAG"
      ;;
    *) echo "usage: $0 [wheel|git|path/to.whl] [TAG]" >&2; exit 2 ;;
  esac
fi

echo "==> creating a clean venv with $($PYTHON -V)"
"$PYTHON" -m venv "$WORK/venv"
"$WORK/venv/bin/python" -m pip install --quiet --upgrade pip
"$WORK/venv/bin/python" -m pip install --quiet "$SPEC" pytest

# Tolerant on purpose: if the install is broken enough that the import fails, the useful
# output is pytest's, naming which dependency or module is missing - not a bare traceback here.
INSTALLED="$("$WORK/venv/bin/python" -c 'import co_geoparquet; print(co_geoparquet.__version__)' 2>/dev/null || echo "not importable")"
echo "==> installed co-geoparquet $INSTALLED"

cp "$HERE/python/test_published.py" "$WORK/"
EXPECT_VERSION="$EXPECT_VERSION" REPO_ROOT="$REPO_ROOT" \
  "$WORK/venv/bin/python" -m pytest "$WORK/test_published.py" -q

echo "==> co-geoparquet $INSTALLED is healthy"
