use std::cmp::Reverse;
use std::collections::HashMap;
use std::ops::RangeInclusive;

use anyhow::Result;

use super::{
    geometry::paths,
    input::Input,
    spatial::{Bounds, Feature, quantize},
};

const WIDTH: usize = 550;
const HEIGHT: usize = 410;

struct View {
    left: f64,
    top: f64,
    step: f64,
    grid: Vec<usize>,
}

impl View {
    fn new(x: f64, y: f64, step: f64) -> Self {
        Self {
            left: x - WIDTH as f64 * step / 2.0,
            top: y - HEIGHT as f64 * step / 2.0,
            step,
            grid: vec![usize::MAX; WIDTH * HEIGHT],
        }
    }

    fn paint(&mut self, [x0, y0]: [i64; 2], [x1, y1]: [i64; 2], rank: usize) {
        let ax = (x0 as f64 - self.left) / self.step;
        let bx = (x1 as f64 - self.left) / self.step;
        let ay = (y0 as f64 - self.top) / self.step;
        let by = (y1 as f64 - self.top) / self.step;
        if ax.min(bx) >= WIDTH as f64
            || ax.max(bx) < 0.0
            || ay.min(by) >= HEIGHT as f64
            || ay.max(by) < 0.0
        {
            return;
        }
        let (dx, dy) = (bx - ax, by - ay);
        let (mut lo, mut hi): (f64, f64) = (0.0, 1.0);
        for (a, d, size) in [(ax, dx, WIDTH), (ay, dy, HEIGHT)] {
            if d != 0.0 {
                let (enter, leave) = (-a / d, (size as f64 - a) / d);
                lo = lo.max(enter.min(leave));
                hi = hi.min(enter.max(leave));
            }
        }
        if hi < lo {
            return;
        }
        let (x, y) = (ax + dx * lo, ay + dy * lo);
        let (dx, dy) = (dx * (hi - lo), dy * (hi - lo));
        let steps = (dx.abs().max(dy.abs()).ceil() as usize).max(1);
        for i in 0..=steps {
            let t = i as f64 / steps as f64;
            let x = ((x + dx * t) as usize).min(WIDTH - 1);
            let y = ((y + dy * t) as usize).min(HEIGHT - 1);
            let cell = &mut self.grid[y * WIDTH + x];
            *cell = (*cell).min(rank);
        }
    }

    fn hits(mut self) -> Vec<usize> {
        self.grid.retain(|&rank| rank != usize::MAX);
        self.grid.sort_unstable();
        self.grid
    }
}

pub(super) fn cuts(
    input: &Input,
    features: &[Feature],
    valid: &[usize],
    parents: &[usize],
    ordinal: &[usize],
    range: RangeInclusive<usize>,
    oversize: i64,
) -> Result<(Vec<usize>, usize)> {
    let mut views = views(features, valid);
    for &i in valid {
        if let Some(geometry) = input.geometry_at(i)? {
            let rank = if features[i].extent > oversize {
                0
            } else {
                ordinal[parents[i]]
            };
            for path in paths(&geometry) {
                let mut points = path.iter().copied().map(quantize);
                if let Some(mut a) = points.next() {
                    for b in points {
                        for view in &mut views {
                            view.paint(a, b, rank);
                        }
                        a = b;
                    }
                }
            }
        }
    }
    let hits = views.into_iter().map(View::hits).collect::<Vec<_>>();
    Ok(boundaries(&hits, *range.start(), *range.end()))
}

fn views(features: &[Feature], valid: &[usize]) -> Vec<View> {
    let bounds = Bounds::enclosing(valid.iter().filter_map(|&i| features[i].bounds))
        .expect("the stroke ladder has at least one renderable geometry");
    let [x0, y0, x1, y1] = bounds.grid();
    let sx = (x1 - x0 + 1) as f64 / WIDTH as f64;
    let sy = (y1 - y0 + 1) as f64 / HEIGHT as f64;
    let scale = sx.max(sy);
    let mut buckets: HashMap<_, (i64, i64, u64)> = HashMap::new();
    for &i in valid {
        let [cx, cy] = features[i].center;
        let bucket = ((cx - x0) * 8 / (x1 - x0 + 1), (cy - y0) * 8 / (y1 - y0 + 1));
        let sum = buckets.entry(bucket).or_default();
        sum.0 += cx;
        sum.1 += cy;
        sum.2 += 1;
    }
    let mut ranked: Vec<_> = buckets.into_iter().collect();
    ranked.sort_unstable_by_key(|&(bucket, (_, _, count))| (Reverse(count), bucket));
    let ((gx, gy), (cx, cy, count)) = ranked[0];
    let (cx, cy) = (cx as f64 / count as f64, cy as f64 / count as f64);
    let mut views = vec![
        View::new((x0 + x1) as f64 / 2.0, (y0 + y1) as f64 / 2.0, scale),
        View::new(cx, cy, scale / 4.0),
        View::new(cx, cy, scale / 16.0),
    ];
    if let Some((_, (dx, dy, count))) = ranked
        .into_iter()
        .find(|((x, y), _)| (x - gx).abs().max((y - gy).abs()) > 1)
    {
        views.push(View::new(
            dx as f64 / count as f64,
            dy as f64 / count as f64,
            scale / 16.0,
        ));
    }
    views
}

fn boundaries(views: &[Vec<usize>], first: usize, last: usize) -> (Vec<usize>, usize) {
    let end = |hits: &[usize], i: usize| hits.get(i).map_or(last, |rank| rank.saturating_sub(1));
    let overview = first.max(end(&views[0], views[0].len() * 60 / 100));
    let mut cuts = vec![first];
    let mut previous = first;
    while previous < last {
        let mut next = if previous < overview { overview } else { last };
        for hits in views {
            let covered = hits.partition_point(|&rank| rank <= previous);
            next = next.min(end(hits, covered + hits.len() * 15 / 100));
        }
        previous = next.max(previous + 1);
        cuts.push(previous);
    }
    let level = cuts.partition_point(|&i| i < overview);
    (cuts, level)
}
