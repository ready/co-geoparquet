"""cogp's decoder must reproduce the fixtures exactly.

The same files are asserted by packages/render's JS suite, which is what stops
the two implementations of GPQM3 drifting apart.
"""
import json
from pathlib import Path

import pytest

from cogp.manifest.format import read_manifest

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "conformance" / "fixtures"
EXPECTED = ROOT / "conformance" / "expected"
ARRAYS = ("hilbert_start", "row_start", "byte_offset_x", "byte_length_x",
          "byte_offset_y", "byte_length_y", "row_count")

CASES = sorted(p.stem for p in FIXTURES.glob("*.gpqm"))


def test_there_is_at_least_one_fixture():
    assert CASES, f"no .gpqm fixtures found in {FIXTURES}"


@pytest.mark.parametrize("name", CASES)
def test_decoded_layers_match_the_fixture(name):
    doc = json.loads((EXPECTED / f"{name}.json").read_text())
    m = read_manifest(str(FIXTURES / f"{name}.gpqm"))

    assert len(m.layers) == len(doc["layers"])
    for i, (layer, want) in enumerate(zip(m.layers, doc["layers"])):
        for field in ARRAYS:
            assert getattr(layer, field).tolist() == want[field], f"layer {i}, {field}"


@pytest.mark.parametrize("name", CASES)
def test_header_round_trips(name):
    doc = json.loads((EXPECTED / f"{name}.json").read_text())
    m = read_manifest(str(FIXTURES / f"{name}.gpqm"))
    assert m.header["order"] == doc["header"]["order"]
    assert m.header["rows"] == doc["header"]["rows"]
    assert m.header["fields"] == doc["header"]["fields"]
