"""Byte-level pin on build output.

Stands in for the streaming-vs-in-memory byte-identity test, which loses its
second operand when the in-memory path is deleted. Any change to these digests
is a change to what users' artifacts contain: regenerate them with
`tests/pinned/generate_pins.py` only when that is the intent, and say so.
"""
import importlib.util
import json
from pathlib import Path

import pytest

_PINNED = Path(__file__).parent / "pinned"

# Loaded by path, deliberately: `tests/` is not a package and must not become one.
# Adding __init__.py would change pytest's import semantics for every existing test
# in this suite, which is a strange price for one import in one file.
_spec = importlib.util.spec_from_file_location(
    "generate_pins", _PINNED / "generate_pins.py")
_gp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_gp)
build_all = _gp.build_all

PINS = json.loads((_PINNED / "checksums.json").read_text())


def test_there_is_at_least_one_pin():
    """An empty `checksums.json` makes the parametrized test below collect zero
    cases -- pytest reports `SKIPPED (got empty parameter set)` and exits 0, so
    the branch's only byte pin can go silently unenforced. This must fail loud
    instead."""
    assert PINS, f"no pinned digests found in {_PINNED / 'checksums.json'}"


@pytest.mark.parametrize("name", sorted(PINS))
def test_output_matches_pins(name, tmp_path):
    got = build_all(tmp_path)[name]
    assert got == PINS[name], (
        f"{name} build output changed. If intended, regenerate with "
        f"tests/pinned/generate_pins.py and note it in the commit.")
