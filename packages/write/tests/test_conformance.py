"""co-geoparquet's decoder must reproduce the fixtures exactly.

The same files are asserted by packages/layers's JS suite, which is what stops
the two implementations of GPQM3 drifting apart.

Every fixture in `conformance/fixtures` is checked, whatever its field set:
`small_points.gpqm` is a legacy `gpq` artifact carrying only the x/y byte-range
fields, while the fixtures `conformance/generate.py` writes cover WKB
(`byte_offset_geom`) and `kind: "geometry"` (`max_extent`) too. So the arrays to
compare come from each fixture's own `header.fields` rather than a list hardcoded
here - the same rule a reader must follow (docs/FORMAT.md: "A reader must use
`header.fields` rather than assuming a fixed set").
"""
import json
from pathlib import Path

import pytest

from co_geoparquet.manifest.format import read_manifest

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "conformance" / "fixtures"
EXPECTED = ROOT / "conformance" / "expected"

CASES = sorted(p.stem for p in FIXTURES.glob("*.gpqm"))


def _case(name):
    doc = json.loads((EXPECTED / f"{name}.json").read_text())
    return doc, read_manifest(str(FIXTURES / f"{name}.gpqm"))


def test_there_is_at_least_one_fixture():
    assert CASES, f"no .gpqm fixtures found in {FIXTURES}"


@pytest.mark.parametrize("name", CASES)
def test_decoded_layers_match_the_fixture(name):
    doc, m = _case(name)

    assert len(m.layers) == len(doc["layers"])
    for i, (layer, want) in enumerate(zip(m.layers, doc["layers"])):
        for field in ["hilbert_start"] + list(m.header["fields"]):
            assert getattr(layer, field).tolist() == want[field], f"layer {i}, {field}"


@pytest.mark.parametrize("name", CASES)
def test_header_round_trips(name):
    doc, m = _case(name)
    assert m.header == doc["header"]
