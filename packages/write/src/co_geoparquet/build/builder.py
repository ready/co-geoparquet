"""What every artifact builder is, independent of how it assigns levels.

A builder writes ONE artifact: a GeoParquet file and its `.gpqm` manifest, and returns
the stats the pipeline reports. Both builders stream - neither ever materialises the
sorted table - so streaming is not what distinguishes them. Two things are:

    what the LOD comes from   `DensityBuilder` bins quantized coordinates and gives each
                              cell a sublinear quota (`lod.DensitySelector`).
                              `FeatureBuilder` ranks features by area or class and cuts
                              the ranking at byte or count budgets (`lod.FeatureSelector`).

    the row grain it writes   `DensityBuilder` writes one row per feature carrying a
                              centroid; the manifest calls it `kind: "points"`.
                              `FeatureBuilder` writes geometry chunked by vertex level;
                              the manifest calls it `kind: "geometry"`.

What they share is the OUTPUT contract - where it goes, how it is encoded, how its row
groups are sized, which optional columns it carries - which is what this base holds. The
knobs that belong to one strategy stay on that subclass, so a caller cannot pass
`alpha` to a feature build or `oversize_span` to a density one and have it silently
ignored.
"""


class ArtifactBuilder:
    """Base for every artifact builder: it holds the output contract, and promises
    `build()`."""

    def __init__(self, out_parquet, out_manifest, *, encoding="geoarrow",
                 row_group_size=10_000, lod_column=False, attribute_offsets=None,
                 threads=10):
        self.out_parquet = str(out_parquet)
        self.out_manifest = str(out_manifest)
        self.encoding = encoding
        self.row_group_size = row_group_size
        self.lod_column = lod_column
        self.attribute_offsets = attribute_offsets
        self.threads = threads

    def build(self, src):
        """Write the artifact from `src`, and return the stats dict.

        The dict carries `rows`, `features`, `layers`, `parquet_bytes` and
        `manifest_bytes`; `pipeline.py` maps it onto a `BuildResult`.
        """
        raise NotImplementedError
