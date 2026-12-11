"""co-geoparquet's decoder must reproduce the fixtures exactly.

The same files are asserted by packages/layers's JS suite, which is what stops
the two implementations of GPQM3 drifting apart.

Every fixture in `conformance/fixtures` is checked, whatever its field set: they cover
points and geometry, both encodings, and the optional `max_extent`, `byte_length_verr` and
attribute field groups. So the arrays to compare come from each fixture's own
`header.fields` rather than a list hardcoded here - the same rule a reader must follow
(docs/FORMAT.md: "A reader must use `header.fields` rather than assuming a fixed set").
"""
import json
from pathlib import Path

import pytest

from co_geoparquet.manifest.format import Manifest

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "conformance" / "fixtures"
EXPECTED = ROOT / "conformance" / "expected"

CASES = sorted(p.stem for p in FIXTURES.glob("*.gpqm"))


def _case(name):
    doc = json.loads((EXPECTED / f"{name}.json").read_text())
    return doc, Manifest.read(str(FIXTURES / f"{name}.gpqm"))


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


def test_line_policy_round_trips_with_its_layer_vertex_counts(tmp_path):
    doc, manifest = _case("line_adaptive")
    path = tmp_path / "roundtrip.gpqm"
    manifest.write(path)
    decoded = Manifest.read(path)
    assert decoded.header == doc["header"]
    policy = decoded.header["line_lod"]
    grid = policy["vertex_grid"]
    assert decoded.header["level_ratio"] is None
    assert 0 <= policy["overview_level"] < len(decoded.layers)
    assert grid["size"] in (16, 32, 64)
    total = 0
    for layer, cells, expected in zip(decoded.layers, grid["counts"],
                                      policy["cumulative_vertices"], strict=True):
        assert len(cells) == grid["size"] ** 2
        assert all(isinstance(n, int) and n >= 0 for n in cells)
        assert sum(cells) == sum(layer.num_values)
        total += sum(cells)
        assert total == expected
