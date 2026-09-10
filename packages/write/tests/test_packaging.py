import tomllib
from pathlib import Path

import co_geoparquet

ROOT = Path(__file__).resolve().parents[1]


def test_package_imports_and_declares_a_version():
    assert co_geoparquet.__version__ == "0.1.0"


def test_runtime_deps_are_duckdb_and_geoarrow_only():
    """C5: one dependency stack. shapely is a test oracle, never a runtime import."""
    cfg = tomllib.loads((ROOT / "pyproject.toml").read_text())
    deps = " ".join(cfg["project"]["dependencies"])
    assert "geoarrow-pyarrow" in deps
    assert "duckdb" in deps
    assert "shapely" not in deps
