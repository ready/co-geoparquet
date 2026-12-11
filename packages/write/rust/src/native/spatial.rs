use std::f64::consts::PI;

use geo_types::{Coord, Geometry};

use super::geometry::{Kind, paths};

pub const SCALE: i64 = (1 << 31) - 1;
pub const NULL_LEVEL: u8 = 255;

#[derive(Clone, Copy, Debug)]
pub(super) struct Bounds(pub [f64; 4]);

impl Bounds {
    pub fn enclosing(bounds: impl IntoIterator<Item = Bounds>) -> Option<Self> {
        bounds.into_iter().reduce(|a, b| {
            Self([
                a.0[0].min(b.0[0]),
                a.0[1].min(b.0[1]),
                a.0[2].max(b.0[2]),
                a.0[3].max(b.0[3]),
            ])
        })
    }

    pub fn grid(self) -> [i64; 4] {
        let [w, s, e, n] = self.0;
        let [x0, y0] = quantize(Coord { x: w, y: n });
        let [x1, y1] = quantize(Coord { x: e, y: s });
        [x0, y0, x1, y1]
    }
}

#[derive(Default)]
pub(super) struct Feature {
    pub bounds: Option<Bounds>,
    pub center: [i64; 2],
    pub extent: i64,
    pub vertices: usize,
    pub area: f64,
    pub length: f64,
    pub stroke_length: f64,
    pub ends: Option<[[u32; 2]; 4]>,
    pub renderable: bool,
}

impl Feature {
    pub fn measure(geometry: &Geometry, kind: Kind) -> Self {
        let paths = paths(geometry);
        let coords = paths.iter().flat_map(|path| path.iter().copied());
        let bounds = Bounds::enclosing(
            coords
                .clone()
                .filter(|p| finite(*p))
                .map(|p| Bounds([p.x, p.y, p.x, p.y])),
        );
        let vertices = coords.clone().count();
        let minimum_vertices = if kind == Kind::Point { 1 } else { 2 };
        let renderable = vertices >= minimum_vertices && coords.clone().all(finite);
        let [x0, y0, x1, y1] = bounds.map(Bounds::grid).unwrap_or_default();
        let length = match kind {
            Kind::LineString | Kind::MultiLineString => {
                paths.iter().map(|p| path_length(p, false)).sum()
            }
            _ => 0.0,
        };
        let stroke_length = if length > 0.0 {
            paths.iter().map(|p| path_length(p, true)).sum()
        } else {
            0.0
        };
        let ends = match geometry {
            Geometry::LineString(s) if renderable && s.0.len() >= 2 => {
                let last = s.0.len() - 1;
                Some(
                    [s.0[0], s.0[1], s.0[last - 1], s.0[last]]
                        .map(|point| quantize(point).map(|axis| axis as u32)),
                )
            }
            _ => None,
        };
        Self {
            bounds,
            vertices,
            renderable,
            length,
            stroke_length,
            ends,
            center: [(x0 + x1) / 2, (y0 + y1) / 2],
            extent: (x1 - x0).max(y1 - y0),
            area: area(geometry),
        }
    }

    pub fn output_bytes(&self) -> i64 {
        (self.vertices * super::lod::BYTES_PER_VERTEX) as i64
    }

    pub fn hilbert(&self) -> i64 {
        if !self.renderable {
            return -1;
        }
        hilbert(self.center)
    }
}

pub(super) fn hilbert([mut x, mut y]: [i64; 2]) -> i64 {
    let mut distance = 0;
    for bit in (0..31).rev() {
        let rx = (x >> bit) & 1;
        let ry = (y >> bit) & 1;
        distance += ((3 * rx) ^ ry) << (2 * bit);
        if ry == 0 {
            (x, y) = if rx == 0 {
                (y, x)
            } else {
                (SCALE - y, SCALE - x)
            };
        }
    }
    distance
}

pub(super) fn finite(Coord { x, y }: Coord) -> bool {
    x.is_finite() && y.is_finite()
}

fn mercator_y(latitude: f64) -> f64 {
    0.5 - (PI / 4.0 + latitude.to_radians() / 2.0).tan().ln() / (2.0 * PI)
}

pub(super) fn quantize(Coord { x, y }: Coord) -> [i64; 2] {
    let y = mercator_y(y.clamp(-85.051129, 85.051129));
    [x / 360.0 + 0.5, y].map(|v| (v.clamp(0.0, 1.0) * SCALE as f64).round_ties_even() as i64)
}

fn path_length(path: &[Coord], mercator: bool) -> f64 {
    path.windows(2)
        .map(|p| {
            if mercator {
                let a = p[0];
                let b = p[1];
                ((b.x - a.x) / 360.0).hypot(mercator_y(b.y) - mercator_y(a.y)) * SCALE as f64
            } else {
                (p[1].x - p[0].x).hypot(p[1].y - p[0].y)
            }
        })
        .sum()
}

fn area(geometry: &Geometry) -> f64 {
    fn ring_area(points: &[Coord]) -> f64 {
        let Some(&origin) = points.first() else {
            return 0.0;
        };
        (points
            .windows(2)
            .map(|p| {
                (p[0].x - origin.x) * (p[1].y - origin.y)
                    - (p[1].x - origin.x) * (p[0].y - origin.y)
            })
            .sum::<f64>()
            / 2.0)
            .abs()
    }
    fn polygon_area(p: &geo_types::Polygon) -> f64 {
        ring_area(&p.exterior().0) - p.interiors().iter().map(|r| ring_area(&r.0)).sum::<f64>()
    }
    match geometry {
        Geometry::Polygon(p) => polygon_area(p),
        Geometry::MultiPolygon(p) => p.0.iter().map(polygon_area).sum(),
        _ => 0.0,
    }
}

pub(super) fn error_code(error: f64) -> u8 {
    if error.is_finite() {
        (8.0 * (1.0 + error).log2())
            .round_ties_even()
            .clamp(0.0, 254.0) as u8
    } else {
        255
    }
}

pub(super) fn append_vertex_errors(path: &[Coord], cap: u8, codes: &mut Vec<u8>) {
    if path.is_empty() {
        return;
    }
    let start = codes.len();
    if path.iter().any(|&p| !finite(p)) {
        codes.resize(start + path.len(), cap);
        return;
    }
    let xy = path
        .iter()
        .map(|&p| quantize(p).map(|v| v as f64))
        .collect::<Vec<_>>();
    codes.resize(start + path.len(), 0);
    let last = xy.len() - 1;
    codes[start] = cap;
    codes[start + last] = cap;
    let mut stack = vec![(0, last, f64::INFINITY)];
    while let Some((first, last, limit)) = stack.pop() {
        let [x0, y0] = xy[first];
        let [x1, y1] = xy[last];
        let (dx, dy) = (x1 - x0, y1 - y0);
        let length = dx.hypot(dy);
        let mut best = 0.0;
        let mut index = first;
        for (i, &[x, y]) in xy.iter().enumerate().take(last).skip(first + 1) {
            let (x, y) = (x - x0, y - y0);
            let distance = if length == 0.0 {
                x.hypot(y)
            } else {
                (dy * x - dx * y).abs() / length
            };
            if distance > best {
                best = distance;
                index = i;
            }
        }
        if index != first {
            let deviation = best.min(limit);
            codes[start + index] = error_code(deviation).min(cap);
            stack.push((first, index, deviation));
            stack.push((index, last, deviation));
        }
    }
}
