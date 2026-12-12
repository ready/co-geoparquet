use std::{fs::File, path::Path};

use anyhow::{Context, Result, ensure};
use arrow_array::ArrayRef;
use geo_types::{Coord, Geometry};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

use super::{
    Job,
    batches::{BatchSorter, SortedBatches},
    output, point_selection,
};
use crate::native::{
    BuildOptions, BuildResult, Selector,
    artifact::Layout,
    geometry::Kind,
    input::Source,
    lod::LevelDetail,
    spatial::{Bounds, NULL_LEVEL, finite, hilbert, quantize},
    spill::{Run, RunWriter},
};

pub(super) fn build(
    job: Job<'_>,
    reader: ParquetRecordBatchReaderBuilder<File>,
) -> Result<BuildResult> {
    let Job {
        path,
        parquet,
        manifest,
        source,
        scratch,
        options,
    } = job;
    ensure!(
        options.selector == Selector::Auto && options.class_order.is_empty(),
        "streaming Points requires the default selector"
    );
    if options.vertex_err {
        eprintln!("vertex_err has no effect on point input");
    }
    let options = &BuildOptions {
        vertex_err: false,
        ..options.clone()
    };
    let attributes = source.attribute_indices(options.lod_column, false)?;
    let mut stats = Measurements::default();
    let mut coordinates = RunWriter::new(scratch.path())?;
    for batch in Source::project(reader, source.geometry, options.batch_size.get())? {
        let batch = batch?;
        let geometry = batch.column(0);
        for i in 0..batch.num_rows() {
            if let Some(point) = decode(&source, geometry, i, stats.rows)? {
                stats.has_point = true;
                if finite(point) {
                    let [x, y] = stats.add(point);
                    coordinates.push([stats.rows as u64, x as u64, y as u64])?;
                }
            }
            stats.rows += 1;
        }
    }
    ensure!(
        stats.rows > 0,
        "no rows to write: the input stream was empty"
    );
    ensure!(
        stats.has_point || source.native == Some(Kind::Point),
        "could not determine a geometry family from empty or null rows"
    );
    let coordinates = coordinates.finish()?;
    let selection = point_selection::select(
        scratch.path(),
        &coordinates,
        stats.grid,
        stats.renderable,
        options,
    )?;
    drop(coordinates);

    let rows = sort_payload(
        path,
        scratch.path(),
        &source,
        &stats,
        &selection.assignments,
        options,
    )?;
    output::write(
        rows,
        &source,
        Layout {
            source: &source.schema,
            geometry_column: source.schema.field(source.geometry).name(),
            source_geo: &source.geo,
            attributes: &attributes,
            rows: stats.rows,
            renderable: stats.renderable,
            bounds: stats.bounds.map_or([0.0; 4], |bounds| bounds.0),
            kind: Kind::Point,
            detail: LevelDetail::PointTargets(selection.targets),
            options,
        },
        parquet,
        manifest,
    )
}

#[derive(Default)]
struct Measurements {
    rows: usize,
    renderable: usize,
    has_point: bool,
    bounds: Option<Bounds>,
    grid: Option<[i64; 4]>,
}

impl Measurements {
    fn add(&mut self, point: Coord) -> [i64; 2] {
        let [x, y] = quantize(point);
        let bbox = Bounds([point.x, point.y, point.x, point.y]);
        self.bounds = Bounds::enclosing(self.bounds.into_iter().chain([bbox]));
        self.grid = Some(self.grid.map_or([x, y, x, y], |[x0, y0, x1, y1]| {
            [x0.min(x), y0.min(y), x1.max(x), y1.max(y)]
        }));
        self.renderable += 1;
        [x, y]
    }
}

fn decode(source: &Source, geometry: &ArrayRef, index: usize, row: usize) -> Result<Option<Coord>> {
    match source
        .decode(geometry, index)
        .with_context(|| format!("decode geometry at input row {row}"))?
    {
        Some(Geometry::Point(point)) => Ok(Some(point.0)),
        None => Ok(None),
        Some(_) => anyhow::bail!("input mixes Point with another geometry type (input row {row})"),
    }
}

fn sort_payload(
    path: &Path,
    scratch: &Path,
    source: &Source,
    stats: &Measurements,
    assignments: &Run<2>,
    options: &BuildOptions,
) -> Result<SortedBatches> {
    let reader = source.reopen(path)?;
    let mut sorter = BatchSorter::new(scratch, &source.schema, false);
    let mut assignments = assignments.reader()?;
    let mut current = assignments.next()?;
    let mut row = 0;
    let mut renderable = 0;
    for batch in reader.with_batch_size(options.batch_size.get()).build()? {
        let batch = batch?;
        let geometry = batch.column(source.geometry);
        let mut keys = Vec::with_capacity(batch.num_rows());
        for i in 0..batch.num_rows() {
            let point = decode(source, geometry, i, row)?.filter(|&point| finite(point));
            let key = match (point, current) {
                (Some(point), Some([ordinal, level])) if ordinal == row as u64 => {
                    current = assignments.next()?;
                    renderable += 1;
                    (level as u8, hilbert(quantize(point)), ordinal)
                }
                (None, _) => (NULL_LEVEL, -1, row as u64),
                _ => {
                    anyhow::bail!("input geometry changed between point writer passes at row {row}")
                }
            };
            keys.push(key);
            row += 1;
        }
        sorter.push(batch, &keys, None)?;
    }
    ensure!(
        row == stats.rows && renderable == stats.renderable && current.is_none(),
        "input rows changed between point writer passes"
    );
    sorter.finish()
}
