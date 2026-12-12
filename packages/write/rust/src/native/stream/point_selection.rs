use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use anyhow::{Result, ensure};

use crate::native::{
    BuildOptions,
    lod::{BYTES_PER_VERTEX, DEFAULT_RATIO, LEVEL_BYTES, coordinate_hash, hash_grid},
    spatial::NULL_LEVEL,
    spill::{Run, RunWriter, Sorter},
};

pub(super) struct Selection {
    pub targets: Vec<usize>,
    pub assignments: Run<2>,
}

pub(super) fn select(
    dir: &Path,
    coordinates: &Run<3>,
    grid: Option<[i64; 4]>,
    total: usize,
    options: &BuildOptions,
) -> Result<Selection> {
    let mut assignments = Sorter::new(dir);
    let Some([x0, y0, x1, y1]) = grid else {
        return Ok(Selection {
            targets: options.targets.clone().unwrap_or_default(),
            assignments: assignments.finish()?,
        });
    };
    let cols = 1100 / 4;
    let rows = 820 / 4;
    let width = ((x1 - x0 + cols) / cols).max((y1 - y0 + rows) / rows);
    let mut picks = HashMap::<u64, (u64, u64)>::new();
    let mut sorted = Sorter::new(dir);
    let mut points = coordinates.reader()?;
    while let Some([row, x, y]) = points.next()? {
        let [x, y] = [x as i64, y as i64];
        let hash = coordinate_hash([x, y]);
        // A prefix of the Morton key identifies the same dyadic cell at each depth.
        let morton = morton_key(
            (((x - x0) << 31) / (x1 - x0 + 1)) as u64,
            (((y - y0) << 31) / (y1 - y0 + 1)) as u64,
        );
        sorted.push([morton, hash, row])?;
        if options.targets.is_none() {
            let cell = (((x - x0) / width) * rows + (y - y0) / width) as u64;
            let candidate = (hash, row);
            let pick = picks.entry(cell).or_insert(candidate);
            *pick = (*pick).min(candidate);
        }
    }
    let (targets, first) = match &options.targets {
        Some(targets) => (targets.clone(), HashSet::new()),
        None => {
            let mut order = picks
                .into_iter()
                .map(|(cell, (_, row))| (hash_grid(cell), cell, row))
                .collect::<Vec<_>>();
            order.sort_unstable();
            let count = (order.len() * 9)
                .div_ceil(10)
                .min(LEVEL_BYTES / BYTES_PER_VERTEX);
            let first = order
                .into_iter()
                .take(count)
                .map(|(_, _, row)| row)
                .collect();
            let targets =
                std::iter::successors(Some(count), |n| Some(n.saturating_mul(DEFAULT_RATIO)))
                    .take_while(|target| *target < total)
                    .collect();
            (targets, first)
        }
    };
    ensure!(
        targets.len() < NULL_LEVEL as usize,
        "too many point LOD targets"
    );

    let spatial = sorted.finish()?;
    let mut points = spatial.reader()?;
    let mut remaining = SpatialWriter::new(dir)?;
    while let Some(record @ [_, _, row]) = points.next()? {
        if first.contains(&row) {
            assignments.push([row, 0])?;
        } else {
            remaining.push(record)?;
        }
    }
    let mut remaining = remaining.finish()?;
    drop(spatial);

    for (level, &target) in targets
        .iter()
        .enumerate()
        .skip(usize::from(options.targets.is_none()))
    {
        let need = target.saturating_sub(total - remaining.count);
        if need == 0 {
            continue;
        }
        if need >= remaining.count {
            add_remaining(&remaining, level, &mut assignments)?;
            return Ok(Selection {
                targets,
                assignments: assignments.finish()?,
            });
        }
        let shift = remaining.shift(level, need);
        let chosen = choose(dir, &remaining, shift, need, options.alpha)?;

        let mut next_remaining = SpatialWriter::new(dir)?;
        let mut chosen = chosen.reader()?;
        let mut selected = chosen.next()?;
        let mut points = remaining.run.reader()?;
        while let Some(record @ [_, _, row]) = points.next()? {
            if Some(record) == selected {
                assignments.push([row, level as u64])?;
                selected = chosen.next()?;
            } else {
                next_remaining.push(record)?;
            }
        }
        ensure!(
            selected.is_none(),
            "point LOD selection contained an unknown row"
        );
        remaining = next_remaining.finish()?;
    }
    add_remaining(&remaining, targets.len(), &mut assignments)?;
    Ok(Selection {
        targets,
        assignments: assignments.finish()?,
    })
}

fn add_remaining(spatial: &Spatial, level: usize, assignments: &mut Sorter<'_, 2>) -> Result<()> {
    let mut points = spatial.run.reader()?;
    while let Some([_, _, row]) = points.next()? {
        assignments.push([row, level as u64])?;
    }
    Ok(())
}

fn morton_key(x: u64, y: u64) -> u64 {
    fn spread(mut x: u64) -> u64 {
        x = (x | (x << 16)) & 0x0000_ffff_0000_ffff;
        x = (x | (x << 8)) & 0x00ff_00ff_00ff_00ff;
        x = (x | (x << 4)) & 0x0f0f_0f0f_0f0f_0f0f;
        x = (x | (x << 2)) & 0x3333_3333_3333_3333;
        (x | (x << 1)) & 0x5555_5555_5555_5555
    }
    spread(x) | (spread(y) << 1)
}

struct Spatial {
    run: Run<3>,
    count: usize,
    changes: [usize; 32],
}

impl Spatial {
    fn shift(&self, level: usize, need: usize) -> usize {
        // Quantized coordinates have 31 bits. Subdividing beyond those bits can
        // only split empty cells, so depth 31 also covers larger requested depths.
        // Each adjacent-key difference contributes one new cell at its depth
        // and at every finer depth.
        let mut distinct = 1;
        let mut counts = [0; 32];
        for shift in (0..32).rev() {
            distinct += self.changes[shift];
            counts[shift] = distinct;
        }
        let start = 31 - (7 + level).min(31);
        let shift = (start..32)
            .find(|&shift| counts[shift] <= need)
            .unwrap_or(31);
        shift * 2
    }
}

struct SpatialWriter {
    writer: RunWriter<3>,
    count: usize,
    previous: u64,
    changes: [usize; 32],
}

impl SpatialWriter {
    fn new(dir: &Path) -> Result<Self> {
        Ok(Self {
            writer: RunWriter::new(dir)?,
            count: 0,
            previous: 0,
            changes: [0; 32],
        })
    }

    fn push(&mut self, row: [u64; 3]) -> Result<()> {
        let key = row[0];
        let difference = key ^ self.previous;
        if self.count > 0 && difference != 0 {
            let highest_bit = (u64::BITS - 1 - difference.leading_zeros()) as usize;
            self.changes[highest_bit / 2] += 1;
        }
        self.count += 1;
        self.previous = key;
        self.writer.push(row)?;
        Ok(())
    }

    fn finish(self) -> Result<Spatial> {
        Ok(Spatial {
            run: self.writer.finish()?,
            count: self.count,
            changes: self.changes,
        })
    }
}

fn choose(dir: &Path, spatial: &Spatial, shift: usize, need: usize, alpha: f64) -> Result<Run<3>> {
    let mut points = spatial.run.reader()?;
    let mut sizes = RunWriter::new(dir)?;
    let mut size = 0;
    let mut previous = 0;
    let mut histogram = BTreeMap::new();
    let mut ranked = Sorter::new(dir);
    while let Some([morton, hash, row]) = points.next()? {
        let cell = morton >> shift;
        if size > 0 && cell != previous {
            sizes.push([size as u64])?;
            *histogram.entry(size).or_insert(0) += 1;
            size = 0;
        }
        size += 1;
        previous = cell;
        ranked.push([cell, hash, row, morton])?;
    }
    sizes.push([size as u64])?;
    *histogram.entry(size).or_insert(0) += 1;
    let sizes = sizes.finish()?;
    let ranked = ranked.finish()?;

    // Every cell of the same size has the same quota. The histogram lets us
    // find the quota factor and cutoff rank without keeping ranks in memory.
    let quotas = histogram
        .into_iter()
        .map(|(size, count)| (size, ((size as f64).powf(alpha), count)))
        .collect::<BTreeMap<_, _>>();
    let capacity = |factor: f64, rank: usize| -> usize {
        quotas
            .iter()
            .map(|(&size, &(quota, cells))| cells * eligible(size, quota, factor).min(rank))
            .sum()
    };
    let (mut lo, mut hi) = (0.0, spatial.count as f64);
    for _ in 0..60 {
        let mid = (lo + hi) / 2.0;
        if capacity(mid, usize::MAX) < need {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let mut lower = 0;
    let mut upper = spatial.count;
    while upper - lower > 1 {
        let middle = (lower + upper) / 2;
        if capacity(hi, middle) < need {
            lower = middle;
        } else {
            upper = middle;
        }
    }
    let cutoff = upper;
    let below = capacity(hi, cutoff - 1);
    let use_all_ties = capacity(hi, cutoff) == need;

    let mut sorted = ranked.reader()?;
    let mut sizes = sizes.reader()?;
    let mut selected = Sorter::new(dir);
    let mut tied = Sorter::new(dir);
    let mut rank = 0;
    let mut previous = 0;
    let mut limit = 0;
    while let Some([cell, hash, row, morton]) = sorted.next()? {
        if rank == 0 || cell != previous {
            let [size] = sizes
                .next()?
                .ok_or_else(|| anyhow::anyhow!("missing point cell size"))?;
            let size = size as usize;
            limit = eligible(size, quotas[&size].0, hi);
            rank = 0;
        }
        rank += 1;
        previous = cell;
        if rank <= limit {
            if rank < cutoff || (rank == cutoff && use_all_ties) {
                selected.push([morton, hash, row])?;
            } else if rank == cutoff {
                tied.push([hash, row, morton])?;
            }
        }
    }
    if !use_all_ties {
        let tied = tied.finish()?;
        let mut tied = tied.reader()?;
        for _ in below..need {
            let [hash, row, morton] = tied
                .next()?
                .ok_or_else(|| anyhow::anyhow!("missing tied point"))?;
            selected.push([morton, hash, row])?;
        }
    }
    Ok(selected.finish()?)
}

fn eligible(size: usize, quota: f64, factor: f64) -> usize {
    size.min((quota * factor).ceil() as usize)
}
