"""Manifest 0.2's supplied footer: `parquet_bytes` and a trimmed `footer`.

A reader hands both to a Parquet reader (loaders.gl's `ParquetSource`) so it never reads the
file's own footer. The trimmed footer is only safe if it describes the kept columns EXACTLY
as the file does, so the strongest check here is the end-to-end one: splice the trimmed
footer onto the file's data in place of the real one and have pyarrow read it back.
"""
import base64
import gzip
import io
import json
import os
import struct

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from shapely import Polygon, to_wkb

import co_geoparquet
from co_geoparquet.cli import main
from co_geoparquet.manifest.footer import embed_footer, raw_footer, trimmed_footer
from co_geoparquet.manifest.format import Manifest
from co_geoparquet.manifest.thrift import decode_struct, encode_struct

_WKB_META = {"version": "1.1.0", "primary_column": "geometry",
             "columns": {"geometry": {"encoding": "WKB", "crs": None}}}


@pytest.fixture
def artifact(tmp_path):
    """A polygon artifact with vertex_err, the opt-in lod_level column, one addressed
    attribute (`height`) and one that is not (`class`)."""
    rng = np.random.default_rng(11)
    n = 300
    polys, klass, height = [], [], []
    for i in range(n):
        cx, cy = rng.uniform(-118.3, -118.2), rng.uniform(34.0, 34.1)
        s = 10 ** rng.uniform(-4, -2.5)
        polys.append(to_wkb(Polygon([(cx, cy), (cx + s, cy), (cx + s, cy + s), (cx, cy)])))
        klass.append("residential" if i % 2 else "commercial")
        height.append(float(i % 30))
    t = pa.table({"geometry": pa.array(polys, pa.binary()),
                  "class": pa.array(klass), "height": pa.array(height)})
    src = tmp_path / "src.parquet"
    pq.write_table(t.replace_schema_metadata({"geo": json.dumps(_WKB_META)}), src)
    out = tmp_path / "polys.parquet"
    co_geoparquet.build(src, out, row_group_size=64, n_feature_levels=3, level_bytes=320,
                        vertex_err=True, lod_column=True, attribute_offsets=("height",))
    return out, out.with_suffix(".gpqm")


def _footer(header):
    return base64.b64decode(header["footer"], validate=True)


def _spliced(parquet, footer):
    """The file's bytes with `footer` in place of its own footer."""
    data = parquet.read_bytes()
    n = len(raw_footer(parquet))
    return data[:len(data) - 8 - n] + footer + struct.pack("<I", len(footer)) + b"PAR1"


def test_a_build_writes_both_keys(artifact):
    parquet, manifest = artifact
    header = Manifest.read(manifest).header
    assert header["parquet_bytes"] == os.path.getsize(parquet)
    assert len(_footer(header)) > 0


def test_the_footer_keeps_exactly_the_read_columns(artifact):
    parquet, manifest = artifact
    header = Manifest.read(manifest).header
    spliced = pq.ParquetFile(io.BytesIO(_spliced(parquet, _footer(header))))
    assert {"lod_level", "class"} <= set(pq.ParquetFile(parquet).schema_arrow.names)
    # geometry, vertex_err and the addressed attribute; never lod_level or `class`.
    assert sorted(spliced.schema_arrow.names) == ["geometry", "height", "vertex_err"]


def test_the_trimmed_footer_reads_back_identically(artifact):
    parquet, manifest = artifact
    header = Manifest.read(manifest).header
    got = pq.read_table(io.BytesIO(_spliced(parquet, _footer(header))))
    want = pq.read_table(parquet, columns=got.schema.names)
    assert got.equals(want, check_metadata=False)
    assert got.num_rows == pq.ParquetFile(parquet).metadata.num_rows


def test_one_chunk_per_kept_leaf_in_every_row_group_and_no_statistics(artifact):
    parquet, manifest = artifact
    fmd = decode_struct(_footer(Manifest.read(manifest).header))
    schema = fmd.get(2).values
    leaves = sum(1 for el in schema[1:] if not el.get(5))
    row_groups = fmd.get(4).values
    assert len(row_groups) == pq.ParquetFile(parquet).metadata.num_row_groups
    for rg in row_groups:
        chunks = rg.get(1).values
        assert len(chunks) == leaves
        for cc in chunks:
            assert all(cc.get(f) is None for f in (4, 5, 6, 7)), "page-index locations"
            md = cc.get(3)
            assert all(md.get(f) is None for f in (12, 13, 14, 15, 16, 17)), "statistics"
    assert len(fmd.get(7).values) == leaves, "column_orders trimmed with the leaves"


def test_geo_metadata_is_kept_and_arrow_schema_dropped(artifact):
    parquet, manifest = artifact
    fmd = decode_struct(_footer(Manifest.read(manifest).header))
    keys = [kv.get(1) for kv in fmd.get(5).values]
    assert keys == [b"geo"]
    assert b"ARROW:schema" in {kv.get(1) for kv in decode_struct(raw_footer(parquet)).get(5).values}


def test_the_codec_round_trips_the_real_footer_byte_for_byte(artifact):
    parquet, _ = artifact
    raw = raw_footer(parquet)
    assert encode_struct(decode_struct(raw)) == raw


def test_trimming_is_deterministic(artifact):
    parquet, _ = artifact
    keep = ["geometry", "vertex_err", "height"]
    assert trimmed_footer(parquet, keep) == trimmed_footer(parquet, keep)


def test_trimming_refuses_a_column_the_file_lacks(artifact):
    parquet, _ = artifact
    with pytest.raises(ValueError, match="nope"):
        trimmed_footer(parquet, ["geometry", "nope"])


def _strip(manifest):
    """Rewrite `manifest` without the two keys, as a pre-footer writer would have."""
    m = Manifest.read(manifest)
    m.header.pop("footer")
    m.header.pop("parquet_bytes")
    m.write(manifest, fields=m.fields)


def _layers(manifest):
    raw = gzip.decompress(manifest.read_bytes())
    (n,) = struct.unpack_from("<I", raw, 8)
    return raw[12 + n:]


def test_embed_footer_matches_a_fresh_build_and_leaves_everything_else(artifact):
    parquet, manifest = artifact
    built = Manifest.read(manifest).header
    _strip(manifest)
    stripped_layers = _layers(manifest)

    header = embed_footer(parquet, manifest)
    assert header["footer"] == built["footer"]
    assert header["parquet_bytes"] == built["parquet_bytes"]
    assert Manifest.read(manifest).header == header
    assert {k: v for k, v in header.items() if k not in ("footer", "parquet_bytes")} == {
        k: v for k, v in built.items() if k not in ("footer", "parquet_bytes")}
    assert _layers(manifest) == stripped_layers, "the layer stream is copied verbatim"


def test_embed_footer_is_idempotent(artifact):
    parquet, manifest = artifact
    embed_footer(parquet, manifest)
    once = manifest.read_bytes()
    embed_footer(parquet, manifest)
    assert manifest.read_bytes() == once


def test_the_cli_embeds_a_footer(artifact, capsys):
    parquet, manifest = artifact
    _strip(manifest)
    assert main(["embed-footer", str(parquet)]) == 0
    assert "footer" in Manifest.read(manifest).header
    assert manifest.name in capsys.readouterr().out


def test_the_cli_reports_a_missing_manifest(tmp_path, capsys):
    lone = tmp_path / "lone.parquet"
    pq.write_table(pa.table({"a": [1]}), lone)
    assert main(["embed-footer", str(lone)]) == 1
    assert "lone.gpqm" in capsys.readouterr().err
