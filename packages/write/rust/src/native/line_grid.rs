//! Per-level line vertex histograms for the reader's viewport budget.

use std::cmp::Reverse;
use std::collections::BTreeMap;

use geo_types::Geometry;
use serde_json::{Value, json};

use super::{
    geometry::paths,
    spatial::{Bounds, quantize},
};

const FINE: usize = 64;
type Sample = [usize; 4];

pub(super) struct LineVertexGrid {
    left: i64,
    top: i64,
    width: i64,
    height: i64,
    levels: BTreeMap<u8, Vec<u64>>,
}

impl LineVertexGrid {
    pub fn new(bounds: Bounds) -> Self {
        let [left, top, right, bottom] = bounds.grid();
        Self {
            left,
            top,
            width: right - left + 1,
            height: bottom - top + 1,
            levels: BTreeMap::new(),
        }
    }

    pub fn add<'a>(&mut self, level: u8, geometries: impl IntoIterator<Item = &'a Geometry>) {
        let cells = self
            .levels
            .entry(level)
            .or_insert_with(|| vec![0; FINE * FINE]);
        for geometry in geometries {
            for &vertex in paths(geometry).into_iter().flatten() {
                let [x, y] = quantize(vertex);
                let x =
                    ((x - self.left) * FINE as i64 / self.width).clamp(0, FINE as i64 - 1) as usize;
                let y =
                    ((y - self.top) * FINE as i64 / self.height).clamp(0, FINE as i64 - 1) as usize;
                cells[y * FINE + x] += 1;
            }
        }
    }

    /// The stroke ladder uses original level numbers. Empty levels are omitted
    /// from the manifest, so translate its overview to the emitted layer index.
    pub fn policy(self, overview: usize) -> Value {
        let overview_level = self
            .levels
            .keys()
            .take_while(|&&level| usize::from(level) <= overview)
            .count()
            - 1;
        let fine = self.levels.into_values().collect::<Vec<_>>();
        let cumulative_vertices = fine
            .iter()
            .scan(0, |total, cells| {
                *total += cells.iter().sum::<u64>();
                Some(*total)
            })
            .collect::<Vec<_>>();
        let budget = cumulative_vertices[overview_level];
        let samples = sample_boxes(&fine, self.width, self.height);
        let (size, counts) = select_grid(fine, &samples, budget);
        json!({
            "overview_level": overview_level,
            "cumulative_vertices": cumulative_vertices,
            "vertex_grid": {"size": size, "counts": counts},
        })
    }
}

fn sample_boxes(levels: &[Vec<u64>], width: i64, height: i64) -> Vec<Sample> {
    let mut centers = Vec::new();
    for x in (8..FINE).step_by(16) {
        for y in (8..FINE).step_by(16) {
            centers.push((x as f64, y as f64));
        }
    }
    // Also sample each quadrant's densest cell, with ties in row-major order.
    let half = FINE / 2;
    for y in [0, half] {
        for x in [0, half] {
            let mut densest = (0, Reverse(0));
            for row in y..y + half {
                for col in x..x + half {
                    let index = row * FINE + col;
                    let total: u64 = levels.iter().map(|level| level[index]).sum();
                    densest = densest.max((total, Reverse(index)));
                }
            }
            if densest.0 > 0 {
                let Reverse(index) = densest.1;
                centers.push(((index % FINE) as f64 + 0.5, (index / FINE) as f64 + 0.5));
            }
        }
    }

    let (width, height) = (width as f64, height as f64);
    let scale = (width / 1100.0).max(height / 820.0);
    let mut samples = Vec::new();
    for zoom in [1.5, 2.5, 4.5, 9.0] {
        let rx = (0.5 * FINE as f64 * 1100.0 * scale / (width * zoom)).max(1.0);
        let ry = (0.5 * FINE as f64 * 820.0 * scale / (height * zoom)).max(1.0);
        for &(x, y) in &centers {
            samples.push(
                [x - rx, y - ry, x + rx, y + ry]
                    .map(|edge| edge.round_ties_even().clamp(0.0, FINE as f64) as usize),
            );
        }
    }
    samples.sort_unstable();
    samples.dedup();
    samples
}

fn select_grid(fine: Vec<Vec<u64>>, samples: &[Sample], budget: u64) -> (usize, Vec<Vec<u64>>) {
    let exact = limits(&fine, FINE, samples, budget);
    for size in [16, 32] {
        let stride = FINE / size;
        let counts = fine
            .iter()
            .map(|level| {
                let mut cells = vec![0; size * size];
                for (index, &count) in level.iter().enumerate() {
                    let (x, y) = (index % FINE, index / FINE);
                    cells[(y / stride) * size + x / stride] += count;
                }
                cells
            })
            .collect::<Vec<_>>();
        if limits(&counts, size, samples, budget) == exact {
            return (size, counts);
        }
    }
    (FINE, fine)
}

fn limits(levels: &[Vec<u64>], size: usize, samples: &[Sample], budget: u64) -> Vec<usize> {
    let prefixes = levels
        .iter()
        .map(|level| {
            let pitch = size + 1;
            let mut prefix = vec![0; pitch * pitch];
            for (y, cells) in level.chunks_exact(size).enumerate() {
                let mut row = 0;
                for (x, count) in cells.iter().enumerate() {
                    row += count;
                    prefix[(y + 1) * pitch + x + 1] = prefix[y * pitch + x + 1] + row;
                }
            }
            prefix
        })
        .collect::<Vec<_>>();

    let stride = FINE / size;
    let budget = u128::from(budget) * (stride * stride) as u128;
    samples
        .iter()
        .map(|&[x0, y0, x1, y1]| {
            let mut visible = 0;
            for (level, prefix) in prefixes.iter().enumerate() {
                let corner = |x, y| integral(prefix, size, stride, x, y);
                visible += corner(x1, y1) + corner(x0, y0) - corner(x0, y1) - corner(x1, y0);
                if visible > budget {
                    return level.saturating_sub(1);
                }
            }
            levels.len() - 1
        })
        .collect()
}

// Interpolate the summed-area table in fine-cell units so that comparison
// against the inclusive vertex budget uses exact integer arithmetic.
fn integral(prefix: &[u64], size: usize, stride: usize, x: usize, y: usize) -> u128 {
    let ix = (x / stride).min(size - 1);
    let iy = (y / stride).min(size - 1);
    let dx = (x - ix * stride) as u128;
    let dy = (y - iy * stride) as u128;
    let weight = stride as u128;
    let pitch = size + 1;
    let i = iy * pitch + ix;
    let at = |i: usize| u128::from(prefix[i]);
    let top = at(i) * (weight - dx) + at(i + 1) * dx;
    let bottom = at(i + pitch) * (weight - dx) + at(i + pitch + 1) * dx;
    top * (weight - dy) + bottom * dy
}

#[cfg(test)]
mod tests {
    use super::{FINE, LineVertexGrid};
    use crate::native::spatial::Bounds;

    #[test]
    fn chooses_the_coarsest_grid_that_preserves_viewport_choices() {
        for (stripe, expected) in [(4, 16), (2, 32), (1, 64)] {
            let mut grid = LineVertexGrid::new(Bounds([0.0, 0.0, 1.0, 1.0]));
            for (index, count) in [1, 2, 4, 8, 16].into_iter().enumerate() {
                grid.levels.insert(
                    index as u8,
                    (0..FINE * FINE)
                        .map(|i| ((i % FINE / stripe) % 2) as u64 * count)
                        .collect(),
                );
            }
            let policy = grid.policy(0);
            let grid = &policy["vertex_grid"];
            assert_eq!(grid["size"], expected);
            let coarse = FINE / expected;
            let cells = grid["counts"][2].as_array().unwrap();
            for (i, n) in cells.iter().enumerate() {
                let x = i % expected * coarse;
                let expected =
                    (x..x + coarse).map(|x| (x / stripe) % 2).sum::<usize>() * coarse * 4;
                assert_eq!(n, expected);
            }
        }
    }
}
