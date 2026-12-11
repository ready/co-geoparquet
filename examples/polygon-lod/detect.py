"""Offline polygon LOD experiment. Inspect a local layer and suggest a selector."""
import argparse
import json
from pathlib import Path

import geopandas as gpd
import numpy as np
import shapely


def read_polygons(path):
    if path.suffix == ".parquet":
        import pyarrow.parquet as pq

        metadata = pq.read_schema(path).metadata or {}
        primary = json.loads(metadata[b"geo"])["primary_column"]
        return gpd.read_parquet(path, columns=[primary]).geometry
    return gpd.read_file(path, columns=[]).geometry


def directed_edges(geom):
    parts = shapely.get_parts(shapely.orient_polygons(geom))
    edges = set()
    for ring in shapely.get_rings(parts):
        vertices = [tuple(point) for point in shapely.get_coordinates(ring)]
        edges.update((a, b) for a, b in zip(vertices, vertices[1:]) if a != b)
    return edges


def suggest(polygons, seed=42):
    if polygons.crs is None:
        raise ValueError("A known input CRS is required")
    if not polygons.dropna().geom_type.isin(["Polygon", "MultiPolygon"]).all():
        raise ValueError("Expected a polygon layer")
    polygons = polygons[polygons.notna() & ~polygons.is_empty]
    size = len(polygons)
    sample = np.random.default_rng(seed).choice(size, size=min(512, size), replace=False)
    result = dict(features=size, sample=len(sample), area_cv=None, shared=None,
                  selector="area", reason="insufficient sample")
    if size < 32:
        return result
    areas = polygons.iloc[sample].to_crs(6933).area.to_numpy()
    if not np.all(np.isfinite(areas) & (areas > 0)):
        result["reason"] = "unusable sampled area"
        return result
    cv = float(areas.std() / areas.mean())
    result["area_cv"] = cv
    if cv > 0.10:
        result["reason"] = "variable area"
        return result

    # Sample focal features, but keep their actual neighbors. Sampling both
    # independently would make every sufficiently large tiling appear sparse.
    shapes = polygons.to_crs(4326).to_numpy()
    tree = shapely.STRtree(shapes)
    edges = {}

    def edges_at(index):
        if index not in edges:
            snapped = shapely.set_precision(shapes[index], 1e-6, mode="pointwise")
            edges[index] = directed_edges(snapped)
        return edges[index]

    connected = 0
    for i in sample:
        own = edges_at(i)
        neighbors = set()
        xmin, ymin, xmax, ymax = shapes[i].bounds
        window = shapely.box(xmin - 1e-6, ymin - 1e-6, xmax + 1e-6, ymax + 1e-6)
        for j in tree.query(window):
            if j != i:
                neighbors.update(edges_at(j))
        shared = sum((b, a) in neighbors for a, b in own)
        connected += bool(own) and 2 * shared >= len(own)
    result["shared"] = float(connected / len(sample))
    if result["shared"] >= 0.80:
        result.update(selector="area-grid", reason="regular tiling")
    else:
        result["reason"] = "weak edge sharing"
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("layer", type=Path)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    print(json.dumps(suggest(read_polygons(args.layer), args.seed), indent=2))
