# Can geometry choose a polygon LOD selector?

The offline detector selected the intended policy for 10 of 11 additional real layers. One of those ten was a small layer that took the default. The exception was a cadastral survey. For this test the intended policy was spatial sampling for measurement and map-index grids, and global area ranking for distinct administrative, cadastral, site and building features. That is a product choice about how to show a layer.

## Candidate tested

Sample up to 512 nonempty polygons without replacement. Use area ranking for layers under 32 features. Compute the population standard deviation divided by the mean of sampled areas in the equal-area CRS EPSG:6933. Above 10% variation, choose area ranking. Otherwise look for reversed matching edge endpoints in neighboring features, using consistently oriented rings and coordinates snapped to 0.000001 degrees. Choose area-within-grid when at least 80% of the sample shares at least half its edges. Query neighbors from the whole layer, including unsampled polygons. This preflight reads geometry only. It never creates aggregate cells.

The cutoffs are experimental. All decisions were the same with sample seeds 42, 17 and 91. Small datasets use the same features for all three seeds. The table shows seed 42. A dash means that an earlier decision ended the check.

| Layer | Features | Area variation | Pass edge-sharing check | Suggested selector | Intended result |
|---|---:|---:|---:|---|---|
| British National Grid, 1 km | 910,000 | 0.68% | 100% | Area-grid | Match |
| British National Grid, 10 km | 9,100 | 0.20% | 100% | Area-grid | Match |
| USGS 7.5-minute quadrangles, Colorado window | 289 | 0.85% | 100% | Area-grid | Match |
| ClimRR fire weather | 1,016 | 0.64% | 99.8% | Area-grid | Match |
| Observed KBDI drought days | 1,011 | 0.64% | 99.6% | Area-grid | Match |
| Johnston building footprints | 66,535 | 256% | — | Area | Match |
| County technical potential | 111 | 28% | — | Area | Match |
| Electric retail service territories | 64 | 192% | — | Area | Match |
| National Register polygons | 281 | 409% | — | Area | Match |
| Solar plant footprints | 12 | — | — | Area | Small-layer fallback |
| BLM survey sections, Kansas window | 393 | 2.70% | 99.0% | Area-grid | Intended area |

The two British National Grid resolutions are related. The climate extracts also cover a similar geography. This is a set of challenge cases, not an estimate of accuracy across future layers.

| Additional check | Features | Area variation | Pass edge-sharing check | Result |
|---|---:|---:|---:|---|
| Mississippi hazard hexagons, original control | 234,566 | 1.61% | 100% | Area-grid |
| British 10 km grid, randomly retain 25% | 2,275 | 0.17% | 26.8% | Area, missed known grid |
| Separate identical square footprints, constructed | 1,024 | 0.002% | 0% | Area, as intended |

The sparse subset used NumPy generator seed 7. The detached-footprint control contains 40 m squares spaced 100 m apart in a 32 × 32 arrangement in EPSG:27700. Both cases have low area variation. Neighbor evidence distinguishes detached footprints from a dense grid, and disappears when a grid is sufficiently sparse. The Kansas sections show the complementary limitation: a real cadastral dataset can satisfy both geometry checks.

## Writer validation

Both additional end-to-end runs used the default writer budgets, the same WGS84 input, five threads and a 4 GB DuckDB limit. The detector supplied the selector for the experimental build. The baseline used global area. Coverage counts occupied cells of a fixed 64 × 64 grid of source bounding-box centers in the source CRS.

| Input | Source rows | L0 size, either build | Baseline coverage | Detected coverage |
|---|---:|---:|---:|---:|
| British 1 km grid | 910,000 | 26,215 | 208 / 4,096 (5.1%) | 4,083 / 4,096 (99.7%) |
| Johnston buildings | 66,535 | 15,444 | 943 / 1,087 (86.8%) | 943 / 1,087 (86.8%) |

The building L0 selected exactly the same source indices and retained all 1,000 largest footprints. Across all levels, both detected builds returned every source index exactly once. Converting their output geometry back to WKB reproduced the writer input bytes for each index.

Mean detection time over three seeds after loading geometry was 2.30 s for the 910,000-cell grid and 0.008 s for the buildings. The standalone grid check reprojects the complete neighbor layer and builds a spatial index. Its cost exceeded the measured 1.64 s area-grid writer run. These are offline measurements, with input I/O for the detector excluded.

## Reproduction and source scope

Run in a GIS Python environment with GeoPandas, NumPy, Shapely 2.1, PyArrow and pyogrio. The spike used GeoPandas 1.1.4, Shapely 2.1.2, PyArrow 25.0.1 and pyproj 3.8.0.

```sh
python examples/polygon-lod/detect.py path/to/local-layer.parquet --seed 42
```

The British files are the 1 km and 10 km GeoParquets in the release checkout. [Ordnance Survey source files](https://github.com/OrdnanceSurvey/osbng-grids/tree/690fe0d4195b16421c4c4f4bc27bf40e8370a272/osbng-grids/data/geoparquet)

The ArcGIS extracts used intersecting features with geometry returned in EPSG:4326. Colorado used the WGS84 envelope (-105, 38, -103, 40) on layer 10. Kansas used (-100.3, 38.0, -100, 38.3) on layer 2. [USGS quadrangle index](https://carto.nationalmap.gov/arcgis/rest/services/map_indices/MapServer/10) · [BLM survey sections](https://gis.blm.gov/natlplss/rest/services/Cadastral/BLM_Natl_PLSS_CadNSDI/MapServer/2)

Local inputs were the Johnston predictions GeoPackage and the existing open-infrastructure GeoJSON extracts for fire weather, observed drought days, county technical potential, electric retail service territories, National Register polygons and solar PV facilities. The detector read only the geometry. The hazard control used the same Mississippi fixture as the earlier experiment.
