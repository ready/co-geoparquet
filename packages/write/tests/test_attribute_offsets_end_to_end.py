"""A built artifact's attribute offsets must address exactly what the footer says.

This is the assertion the whole feature rests on: if an offset is wrong by a byte, a reader
that trusts the manifest decodes garbage and has no way to notice.
"""
import json

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Polygon, to_wkb

from co_geoparquet.io.writer import attribute_span
from co_geoparquet.manifest.format import read_manifest
from co_geoparquet.pipeline import VertexConfig, VertexPipeline


@pytest.fixture
def src(tmp_path):
    rng = np.random.default_rng(3)
    n = 400
    polys, klass, height = [], [], []
    for i in range(n):
        cx, cy = rng.uniform(-118.3, -118.2), rng.uniform(34.0, 34.1)
        polys.append(to_wkb(Polygon([(cx, cy), (cx + 2e-3, cy),
                                     (cx + 2e-3, cy + 2e-3), (cx, cy)])))
        klass.append("residential" if i % 2 else "commercial")
        height.append(float(i % 30))
    t = pa.table({"geometry": pa.array(polys, pa.binary()),
                  "class": pa.array(klass), "height": pa.array(height)})
    meta = {"version": "1.1.0", "primary_column": "geometry",
            "columns": {"geometry": {"encoding": "WKB", "crs": None}}}
    p = tmp_path / "src.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(meta)}), p)
    return p


def _build(src, out, **kw):
    manifest = out.with_suffix(".gpqm")
    cfg = VertexConfig(out_parquet=out, out_manifest=manifest,
                       row_group_size=100, **kw)
    VertexPipeline(cfg).run(str(src))
    return read_manifest(manifest)


def test_addressed_offsets_match_the_footer(src, tmp_path):
    out = tmp_path / "out.parquet"
    m = _build(src, out)
    names = [a["name"] for a in m.header["attributes"]]
    assert names == ["class", "height"], "every eligible passthrough column, in schema order"

    md = pq.ParquetFile(out).metadata
    arrow_names = [f.name for f in pq.ParquetFile(out).schema_arrow]
    for i, name in enumerate(names):
        ci = arrow_names.index(name)
        pairs = []
        for layer in m.layers:
            pairs.extend(zip(getattr(layer, f"byte_offset_attr{i}").tolist(),
                             getattr(layer, f"byte_length_attr{i}").tolist()))
        # The layers together must cover every row group of the file exactly once.
        assert len(pairs) == md.num_row_groups
        want = sorted(attribute_span(md, rg, ci) for rg in range(md.num_row_groups))
        assert sorted(pairs) == want, f"column {name} offsets disagree with the footer"


def test_each_entry_carries_a_usable_schema_subtree(src, tmp_path):
    out = tmp_path / "out.parquet"
    m = _build(src, out)
    for entry in m.header["attributes"]:
        elements = entry["parquet_schema"]
        assert elements[0]["name"] == "schema" and elements[0]["num_children"] == 1
        assert elements[1]["name"] == entry["name"]
        assert "type" in elements[1], "a flat column's leaf declares a physical type"


def test_attribute_offsets_can_be_narrowed_and_disabled(src, tmp_path):
    m = _build(src, tmp_path / "n.parquet", attribute_offsets=("height",))
    assert [a["name"] for a in m.header["attributes"]] == ["height"]
    assert "byte_offset_attr1" not in m.header["fields"]

    m2 = _build(src, tmp_path / "o.parquet", attribute_offsets=())
    assert "attributes" not in m2.header
    assert not [f for f in m2.header["fields"] if "attr" in f]
