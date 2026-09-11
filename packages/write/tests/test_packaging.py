import tomllib
from pathlib import Path

import co_geoparquet

ROOT = Path(__file__).resolve().parents[1]


def test_package_imports_and_declares_a_version():
    """`__version__` and pyproject's `version` must agree.

    Asserted against each other rather than against a literal: release-please bumps both on
    every release (see `release-please-config.json`'s `extra-files`), so a literal here would
    fail on each one while proving nothing. What is worth pinning is that the two cannot
    drift -- an installed package whose `__version__` disagrees with its distribution
    metadata is the kind of thing nobody notices until a bug report cites the wrong version.
    """
    cfg = tomllib.loads((ROOT / "pyproject.toml").read_text())
    assert co_geoparquet.__version__ == cfg["project"]["version"]


def test_runtime_deps_are_duckdb_and_geoarrow_only():
    """C5: one dependency stack. shapely is a test oracle, never a runtime import."""
    cfg = tomllib.loads((ROOT / "pyproject.toml").read_text())
    deps = " ".join(cfg["project"]["dependencies"])
    assert "geoarrow-pyarrow" in deps
    assert "duckdb" in deps
    assert "shapely" not in deps
