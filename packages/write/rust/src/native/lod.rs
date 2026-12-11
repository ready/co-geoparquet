use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{Result, ensure};

use super::{
    BuildOptions, Selector,
    geometry::Kind,
    input::GeometryScan,
    spatial::{Bounds, Feature, NULL_LEVEL},
    strokes,
};

pub(super) const LEVEL_BYTES: usize = 2 * 1024 * 1024;
pub(super) const BYTES_PER_VERTEX: usize = 16;
pub(super) const DEFAULT_RATIO: usize = 4;

pub(super) struct Levels {
    pub levels: Vec<u8>,
    pub caps: Vec<u8>,
    pub detail: LevelDetail,
}

pub(super) enum LevelDetail {
    None,
    PointTargets(Vec<usize>),
    AdaptiveLine { overview: usize },
}

pub(super) struct SelectionSource<'a> {
    pub scan: &'a dyn GeometryScan,
    pub scratch: Option<&'a Path>,
}

pub(super) fn select(
    input: SelectionSource<'_>,
    features: &[Feature],
    kind: Kind,
    classes: Option<&[String]>,
    options: &BuildOptions,
) -> Result<Levels> {
    if kind == Kind::Point {
        return points(features, options);
    }
    let selector = match (kind, options.selector) {
        (Kind::LineString | Kind::MultiLineString, Selector::Auto) => Selector::Stroke,
        (Kind::MultiPoint, Selector::Auto) => Selector::Area,
        (_, selector) => selector,
    };
    let mut valid = features
        .iter()
        .enumerate()
        .filter_map(|(i, f)| f.renderable.then_some(i))
        .collect::<Vec<_>>();
    let (mut assigned, caps, detail) = if selector == Selector::Stroke {
        let (assigned, caps, overview) = strokes::select(
            input,
            features,
            &valid,
            classes,
            options,
            matches!(kind, Kind::LineString | Kind::MultiLineString),
        )?;
        let detail = overview.map_or(LevelDetail::None, |overview| LevelDetail::AdaptiveLine {
            overview,
        });
        (assigned, caps, detail)
    } else {
        let budgets = budgets(
            features.len(),
            valid.iter().map(|&i| cost(&features[i], options)).sum(),
            options,
        );
        let ranks = class_ranks(classes, options);
        if selector == Selector::Class {
            ensure!(
                classes.is_some() && !options.class_order.is_empty(),
                "selector=class requires a class column and --class-order"
            );
            valid.retain(|&i| ranks[i].is_some());
            valid.sort_unstable_by(|&a, &b| {
                ranks[a]
                    .cmp(&ranks[b])
                    .then_with(|| features[b].length.total_cmp(&features[a].length))
                    .then(a.cmp(&b))
            });
            let selected = if options.level_bytes.is_some() {
                prefix(&valid, &budgets, features.len(), |i| {
                    cost(&features[i], options)
                })
            } else {
                let levels = budgets.len();
                let per = options.class_order.len().div_ceil(levels.max(1)).max(1);
                ranks
                    .iter()
                    .map(|r| r.map_or(levels, |r| (r / per).min(levels)))
                    .collect()
            };
            (selected, vec![255; features.len()], LevelDetail::None)
        } else {
            if options.level_bytes.is_none() && matches!(selector, Selector::Auto | Selector::Area)
            {
                valid = (0..features.len()).collect();
            }
            valid.sort_unstable_by(|&a, &b| {
                area_priority(&features[b])
                    .total_cmp(&area_priority(&features[a]))
                    .then(a.cmp(&b))
            });
            let area = prefix(&valid, &budgets, features.len(), |i| {
                cost(&features[i], options)
            });
            let levels = match selector {
                Selector::AreaGrid | Selector::AreaDensity => grid(
                    features,
                    &budgets,
                    options,
                    selector == Selector::AreaDensity,
                ),
                Selector::Auto if !budgets.is_empty() => {
                    let grid = grid(features, &budgets, options, false);
                    if prefer_grid(features, &area, &grid, options.oversize_span) {
                        grid
                    } else {
                        area
                    }
                }
                _ => area,
            };
            (levels, vec![255; features.len()], LevelDetail::None)
        }
    };

    let mut levels = Vec::with_capacity(assigned.len());
    for (i, f) in features.iter().enumerate() {
        if !f.renderable {
            levels.push(NULL_LEVEL);
        } else {
            if f.extent > options.oversize_span {
                assigned[i] = 0;
            }
            ensure!(
                assigned[i] < NULL_LEVEL as usize,
                "LOD level count exceeds the GPQM limit"
            );
            levels.push(assigned[i] as u8);
        }
    }
    Ok(Levels {
        levels,
        caps,
        detail,
    })
}

pub(super) fn class_ranks(
    classes: Option<&[String]>,
    options: &BuildOptions,
) -> Vec<Option<usize>> {
    let order = options
        .class_order
        .iter()
        .enumerate()
        .map(|(i, s)| (s, i))
        .collect::<HashMap<_, _>>();
    classes
        .map(|classes| {
            classes
                .iter()
                .map(|class| order.get(class).copied())
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn cost(feature: &Feature, options: &BuildOptions) -> usize {
    options
        .level_bytes
        .map_or(1, |_| feature.vertices * BYTES_PER_VERTEX)
}

pub(super) fn budgets(rows: usize, bytes: usize, options: &BuildOptions) -> Vec<usize> {
    let ratio = options.level_ratio.unwrap_or(DEFAULT_RATIO);
    if let Some(first) = options.level_bytes {
        let mut budget = first;
        let mut budgets = Vec::new();
        let limit = options.feature_levels.unwrap_or(254);
        while budgets.len() < limit {
            budgets.push(budget);
            if options.feature_levels.is_none() && budget >= bytes {
                break;
            }
            budget = budget.saturating_mul(ratio);
        }
        budgets
    } else {
        let n = options.feature_levels.unwrap_or(4);
        (1..=n)
            .rev()
            .map(|exp| (rows / ratio.saturating_pow(exp as u32)).max(1))
            .collect()
    }
}

pub(super) fn prefix(
    ranked: &[usize],
    budgets: &[usize],
    n: usize,
    cost: impl Fn(usize) -> usize,
) -> Vec<usize> {
    let mut levels = vec![budgets.len(); n];
    let mut spent = 0usize;
    for &index in ranked {
        levels[index] = budgets.partition_point(|&budget| budget <= spent);
        spent = spent.saturating_add(cost(index));
    }
    levels
}

fn area_priority(feature: &Feature) -> f64 {
    if feature.area.is_nan() {
        f64::NEG_INFINITY
    } else {
        feature.area
    }
}

fn grid(
    features: &[Feature],
    budgets: &[usize],
    options: &BuildOptions,
    density: bool,
) -> Vec<usize> {
    let mut key = features
        .iter()
        .enumerate()
        .filter_map(|(i, f)| f.renderable.then_some(i))
        .collect::<Vec<_>>();
    let mut selected = vec![budgets.len(); features.len()];
    let total: usize = key.iter().map(|&i| cost(&features[i], options)).sum();
    let population = key.len();
    let Some([x0, y0, x1, y1]) = grid_bounds(features) else {
        return selected;
    };
    let mut spent = 0;
    for (level, &budget) in budgets.iter().enumerate() {
        if budget >= total {
            for i in key {
                selected[i] = level;
            }
            break;
        }
        if spent >= budget {
            continue;
        }
        let side = ((budget as f64 * population as f64 / total as f64 / 4.0).sqrt() as i64).max(1);
        let width = ((x1 - x0).max(y1 - y0) + side) / side;
        let mut cells: HashMap<_, Vec<usize>> = HashMap::new();
        for i in key {
            let [x, y] = features[i].center;
            cells
                .entry(((x - x0) / width, (y - y0) / width))
                .or_default()
                .push(i);
        }
        let hash = |i: usize| {
            let [x, y] = features[i].center;
            hash_half(hash_grid(x as u64)) ^ hash_grid(y as u64)
        };
        let band = |i: usize| {
            let a = area_priority(&features[i]);
            if a > 0.0 {
                (a.ln() / 1.05_f64.ln()).floor()
            } else {
                f64::NEG_INFINITY
            }
        };
        let mut ranked = Vec::new();
        for mut members in cells.into_values() {
            members.sort_unstable_by(|&a, &b| {
                band(b)
                    .total_cmp(&band(a))
                    .then_with(|| (hash(a), a).cmp(&(hash(b), b)))
            });
            let factor = if density {
                (members.len() as f64).powf(0.6)
            } else {
                1.0
            };
            ranked.extend(
                members
                    .into_iter()
                    .enumerate()
                    .map(|(rank, i)| (rank as f64 / factor, hash(i), i)),
            );
        }
        ranked.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then((a.1, a.2).cmp(&(b.1, b.2))));
        key = Vec::new();
        for (_, _, i) in ranked {
            if spent < budget {
                selected[i] = level;
                spent += cost(&features[i], options);
            } else {
                key.push(i);
            }
        }
    }
    selected
}

fn prefer_grid(features: &[Feature], area: &[usize], grid: &[usize], oversize: i64) -> bool {
    let Some(Bounds([w, s, e, n])) = Bounds::enclosing(
        features
            .iter()
            .filter(|f| f.renderable)
            .filter_map(|f| f.bounds),
    ) else {
        return false;
    };
    let axis = |p: f64, lo: f64, hi: f64| {
        if hi > lo {
            (((p - lo) / (hi - lo) * 64.0).floor() as i64).clamp(0, 63)
        } else {
            0
        }
    };
    let cell = |Bounds([a, b, c, d])| (axis((a + c) / 2.0, w, e), axis((b + d) / 2.0, s, n));
    let occupied = features
        .iter()
        .filter(|f| f.renderable)
        .filter_map(|f| f.bounds)
        .map(cell)
        .collect::<HashSet<_>>()
        .len();
    let measure = |levels: &[usize]| {
        let picked = features
            .iter()
            .zip(levels)
            .filter(|(f, level)| f.renderable && (**level == 0 || f.extent > oversize));
        let bounds = Bounds::enclosing(picked.clone().filter_map(|(f, _)| f.bounds));
        let Some(Bounds([a, b, c, d])) = bounds else {
            return (0.0, 0.0, 0.0);
        };
        let x = if e > w { (c - a) / (e - w) } else { 1.0 };
        let y = if n > s { (d - b) / (n - s) } else { 1.0 };
        let cells = picked
            .clone()
            .filter_map(|(f, _)| f.bounds)
            .map(cell)
            .collect::<HashSet<_>>()
            .len();
        let footprint = picked
            .filter_map(|(f, _)| {
                f.bounds
                    .map(|b| f.area * ((b.0[1] + b.0[3]) / 2.0).to_radians().cos())
            })
            .sum::<f64>();
        (x * y, cells as f64 / occupied as f64, footprint)
    };
    let (ae, ac, af) = measure(area);
    let (ge, gc, gf) = measure(grid);
    ((ae < 0.90 && ge >= ae + 0.10) || gc >= ac + 0.20)
        && ge >= ae - 0.02
        && gc >= ac - 0.02
        && af > 0.0
        && gf >= 0.95 * af
}

fn grid_bounds(features: &[Feature]) -> Option<[i64; 4]> {
    features
        .iter()
        .filter(|f| f.renderable)
        .map(|f| [f.center[0], f.center[1], f.center[0], f.center[1]])
        .reduce(|a, b| {
            [
                a[0].min(b[0]),
                a[1].min(b[1]),
                a[2].max(b[2]),
                a[3].max(b[3]),
            ]
        })
}

fn points(features: &[Feature], options: &BuildOptions) -> Result<Levels> {
    let mut levels = vec![NULL_LEVEL; features.len()];
    let mut remaining: Vec<_> = features
        .iter()
        .enumerate()
        .filter_map(|(i, f)| f.renderable.then_some(i))
        .collect();
    let Some([x0, y0, x1, y1]) = grid_bounds(features) else {
        return Ok(Levels {
            levels,
            caps: vec![],
            detail: LevelDetail::PointTargets(options.targets.clone().unwrap_or_default()),
        });
    };
    let total = remaining.len();
    let hashes = features
        .iter()
        .map(|f| coordinate_hash(f.center))
        .collect::<Vec<_>>();
    let mut start = 0;
    let targets = if let Some(targets) = &options.targets {
        targets.clone()
    } else {
        let cols = 1100 / 4;
        let rows = 820 / 4;
        let width = ((x1 - x0 + cols) / cols).max((y1 - y0 + rows) / rows);
        let mut picks = HashMap::new();
        for &i in &remaining {
            let [x, y] = features[i].center;
            let cell = (((x - x0) / width) * rows + (y - y0) / width) as u64;
            let key = (hashes[i], i);
            let pick = picks.entry(cell).or_insert(key);
            *pick = (*pick).min(key);
        }
        let mut picks = picks
            .into_iter()
            .map(|(cell, (_, i))| (hash_grid(cell), cell, i))
            .collect::<Vec<_>>();
        picks.sort_unstable();
        let first = (picks.len() * 9)
            .div_ceil(10)
            .min(LEVEL_BYTES / BYTES_PER_VERTEX);
        for (_, _, i) in picks.into_iter().take(first) {
            levels[i] = 0;
        }
        remaining.retain(|&i| levels[i] == NULL_LEVEL);
        start = 1;
        std::iter::successors(Some(first), |n| Some(n.saturating_mul(DEFAULT_RATIO)))
            .take_while(|t| *t < total)
            .collect()
    };
    ensure!(
        targets.len() < NULL_LEVEL as usize,
        "too many point LOD targets"
    );
    for (level, &target) in targets.iter().enumerate().skip(start) {
        let need = target.saturating_sub(total - remaining.len());
        if need == 0 {
            continue;
        }
        if need >= remaining.len() {
            for i in remaining.drain(..) {
                levels[i] = level as u8;
            }
            break;
        }
        let fill = |side: i128| {
            let mut cells: HashMap<_, Vec<usize>> = HashMap::new();
            for &i in &remaining {
                let [x, y] = features[i].center;
                let key = (
                    i128::from(x - x0) * side / i128::from(x1 - x0 + 1),
                    i128::from(y - y0) * side / i128::from(y1 - y0 + 1),
                );
                cells.entry(key).or_default().push(i);
            }
            cells
        };
        let mut side = 1i128 << (7 + level).min(61);
        let cells = loop {
            let cells = fill(side);
            if cells.len() <= need || side == 1 {
                break cells;
            }
            side /= 2;
        };
        let mut ranked = Vec::new();
        for mut members in cells.into_values() {
            let quota = (members.len() as f64).powf(options.alpha);
            members.sort_unstable_by_key(|&i| (hashes[i], i));
            ranked.extend(
                members
                    .into_iter()
                    .enumerate()
                    .map(|(rank, i)| (rank + 1, quota, i)),
            );
        }
        let (mut lo, mut hi) = (0.0, remaining.len() as f64);
        for _ in 0..60 {
            let mid = (lo + hi) / 2.0;
            if ranked
                .iter()
                .filter(|(r, q, _)| *r as f64 <= (q * mid).ceil())
                .count()
                < need
            {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        ranked.retain(|(r, q, _)| *r as f64 <= (q * hi).ceil());
        ranked.sort_unstable_by_key(|(r, _, i)| (*r, hashes[*i], *i));
        for (_, _, i) in ranked.into_iter().take(need) {
            levels[i] = level as u8;
        }
        remaining.retain(|&i| levels[i] == NULL_LEVEL);
    }
    for i in remaining {
        levels[i] = targets.len() as u8;
    }
    Ok(Levels {
        levels,
        caps: vec![],
        detail: LevelDetail::PointTargets(targets),
    })
}

pub(super) fn coordinate_hash([x, y]: [i64; 2]) -> u64 {
    let mut z = (((x as u64) << 32) ^ y as u64).wrapping_add(11400714819323198485);
    z = (z ^ (z >> 30)).wrapping_mul(13787848793156543929);
    z = (z ^ (z >> 27)).wrapping_mul(10723151780598845931);
    (z ^ (z >> 31)) >> 11
}

// Match the integer tie breakers of the baseline's DuckDB hash expressions.
fn hash_half(value: u64) -> u64 {
    (value ^ (value >> 32)).wrapping_mul(0xd6e8feb86659fd93)
}

pub(super) fn hash_grid(value: u64) -> u64 {
    let value = hash_half(hash_half(value));
    value ^ (value >> 32)
}
