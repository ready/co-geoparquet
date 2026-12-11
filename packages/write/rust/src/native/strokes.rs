use std::cmp::Reverse;
use std::collections::HashMap;

use anyhow::Result;
use serde_json::{Value, json};

use super::{
    BuildOptions, coverage,
    input::Input,
    lod::{budgets, class_ranks, cost},
    spatial::{Feature, error_code},
};

pub(super) fn select(
    input: &Input,
    features: &[Feature],
    renderable: &[usize],
    classes: Option<&[String]>,
    options: &BuildOptions,
) -> Result<(Vec<usize>, Vec<u8>, Value)> {
    let mut components = Components::new(features.len());
    join_ends(features, classes, &mut components);
    let parents = (0..features.len())
        .map(|i| components.root(i))
        .collect::<Vec<_>>();
    let class = class_ranks(classes, options);
    let mut lengths = vec![0.0; features.len()];
    let mut costs = vec![0; features.len()];
    let mut priority = vec![options.class_order.len(); features.len()];
    for &i in renderable {
        let parent = parents[i];
        let f = &features[i];
        lengths[parent] += if f.stroke_length.is_finite() {
            f.stroke_length
        } else {
            0.0
        };
        costs[parent] += cost(f, options);
        if let Some(rank) = class.get(i).copied().flatten() {
            priority[parent] = priority[parent].min(rank);
        }
    }
    let code = |i: usize| error_code(lengths[i] / 8.0);
    let mut ranked: Vec<_> = (0..features.len()).filter(|&i| costs[i] != 0).collect();
    ranked.sort_unstable_by(|&a, &b| {
        (priority[a], Reverse(code(a)))
            .cmp(&(priority[b], Reverse(code(b))))
            .then_with(|| lengths[b].total_cmp(&lengths[a]))
            .then(a.cmp(&b))
    });

    let spend = |i: usize| {
        if options.level_bytes.is_some() {
            costs[i]
        } else {
            1
        }
    };
    let total = ranked.iter().map(|&i| spend(i)).sum();
    let mut detail = json!({});
    let budget = match options.level_bytes {
        Some(bytes)
            if total > bytes
                && options.feature_levels.is_none()
                && options.level_ratio.is_none() =>
        {
            Some(bytes)
        }
        _ => None,
    };
    let mut stroke_level = vec![0; features.len()];
    if let Some(budget) = budget {
        let mut ordinal = vec![0; features.len()];
        let mut spent = 0;
        let mut first = 0;
        for (i, &stroke) in ranked.iter().enumerate() {
            ordinal[stroke] = i + 1;
            if spent < budget {
                first = i + 1;
            }
            spent += spend(stroke);
        }
        let (cuts, overview) = coverage::cuts(
            input,
            features,
            renderable,
            &parents,
            &ordinal,
            first..=ranked.len(),
            options.oversize_span,
        )?;
        for &i in &ranked {
            stroke_level[i] = cuts.partition_point(|end| *end < ordinal[i]);
        }
        let mut counts = vec![0; cuts.len()];
        for &i in renderable {
            let l = if features[i].extent > options.oversize_span {
                0
            } else {
                stroke_level[parents[i]]
            };
            counts[l] += features[i].vertices;
        }
        let overview_level = counts[..=overview]
            .iter()
            .filter(|&&count| count > 0)
            .count()
            .saturating_sub(1);
        let mut total = 0;
        let cumulative = counts
            .into_iter()
            .filter(|&n| n > 0)
            .map(|n| {
                total += n;
                total
            })
            .collect::<Vec<_>>();
        detail["level_ratio"] = Value::Null;
        detail["line_lod"] =
            json!({"overview_level": overview_level, "cumulative_vertices": cumulative});
    } else {
        let budgets = budgets(ranked.len(), total, options);
        let mut spent = 0;
        for i in ranked {
            stroke_level[i] = budgets.partition_point(|&budget| budget <= spent);
            spent += spend(i);
        }
    }
    let levels = parents.iter().map(|&i| stroke_level[i]).collect();
    let caps = parents.iter().map(|&i| code(i)).collect();
    Ok((levels, caps, detail))
}

#[derive(Clone, Copy)]
struct End {
    row: usize,
    side: usize,
    ux: f64,
    uy: f64,
}

fn join_ends(features: &[Feature], classes: Option<&[String]>, components: &mut Components) {
    let mut nodes: HashMap<_, Vec<_>> = HashMap::new();
    for (row, feature) in features.iter().enumerate() {
        let Some([a, near_a, near_b, b]) = feature.ends else {
            continue;
        };
        for (side, (node, to)) in [(a, near_a), (b, near_b)].into_iter().enumerate() {
            let dx = (to[0] - node[0]) as f64;
            let dy = (to[1] - node[1]) as f64;
            let norm = (dx * dx + dy * dy).sqrt();
            if norm > 0.0 {
                nodes.entry(node).or_default().push(End {
                    row,
                    side,
                    ux: dx / norm,
                    uy: dy / norm,
                });
            }
        }
    }
    for mut ends in nodes.into_values() {
        ends.sort_unstable_by_key(|e| (e.side, e.row));
        let mut pairs = Vec::new();
        for (i, a) in ends.iter().enumerate() {
            for (j, b) in ends.iter().enumerate().skip(i + 1) {
                if a.row == b.row || classes.is_some_and(|c| c[a.row] != c[b.row]) {
                    continue;
                }
                let dot = (a.ux * b.ux + a.uy * b.uy).clamp(-1.0, 1.0);
                let angle = 180.0 - dot.acos().to_degrees();
                if angle <= 45.0 {
                    pairs.push((angle, i, j));
                }
            }
        }
        pairs.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then((a.1, a.2).cmp(&(b.1, b.2))));
        let mut used = vec![false; ends.len()];
        for (_, i, j) in pairs {
            if !used[i] && !used[j] {
                used[i] = true;
                used[j] = true;
                components.join(ends[i].row, ends[j].row);
            }
        }
    }
}

struct Components(Vec<usize>);

impl Components {
    fn new(size: usize) -> Self {
        Self((0..size).collect())
    }

    fn root(&mut self, mut i: usize) -> usize {
        while self.0[i] != i {
            let parent = self.0[i];
            self.0[i] = self.0[parent];
            i = self.0[i];
        }
        i
    }

    fn join(&mut self, a: usize, b: usize) {
        let (a, b) = (self.root(a), self.root(b));
        self.0[a.max(b)] = a.min(b);
    }
}
