use std::fs::File;

use anyhow::{Context, Result, ensure};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

use crate::native::{
    BuildOptions, BuildResult, append_classes,
    artifact::{Layout, artifact_bounds},
    geometry::Kind,
    input::{BatchGeometryScan, Source},
    lod::{self, Levels, SelectionSource},
    measure_feature, needs_classes,
    spatial::Feature,
};

use super::{
    Job,
    batches::{BatchSorter, GeometryKeys},
    output,
};

pub(super) fn build(
    job: Job<'_>,
    reader: ParquetRecordBatchReaderBuilder<File>,
    kind: Kind,
) -> Result<BuildResult> {
    let Job {
        path,
        parquet,
        manifest,
        source,
        scratch,
        options,
    } = job;
    let options = &BuildOptions {
        level_bytes: options.level_bytes.filter(|&n| n != 0),
        ..options.clone()
    };
    let attributes = source.attribute_indices(options.lod_column, options.vertex_err)?;
    let batch_size = options.batch_size.get();
    let mut features = Vec::with_capacity(usize::try_from(
        reader.metadata().file_metadata().num_rows(),
    )?);
    let mut family = Some(kind);
    for batch in Source::project(reader, source.geometry, batch_size)? {
        let batch = batch?;
        for i in 0..batch.num_rows() {
            let geometry = source
                .decode(batch.column(0), i)
                .with_context(|| format!("decode geometry at input row {}", features.len()))?;
            features.push(measure_feature(&mut family, geometry)?);
        }
    }
    let kind = family.context("could not determine a geometry family from empty or null rows")?;
    ensure!(
        !options.vertex_err || kind != Kind::MultiPoint,
        "vertex_err is unavailable for MultiPoint"
    );
    let classes = if needs_classes(options) {
        let class = source
            .schema
            .index_of("class")
            .context("input requires a class column")?;
        let mut classes = Vec::with_capacity(features.len());
        for batch in Source::project(source.reopen(path)?, class, batch_size)? {
            append_classes(batch?.column(0), &mut classes)?;
        }
        ensure!(
            classes.len() == features.len(),
            "input rows changed between writer passes"
        );
        Some(classes)
    } else {
        None
    };
    let scan = BatchGeometryScan {
        source: &source,
        path,
        batch_size,
    };
    let Levels {
        levels,
        caps,
        detail,
    } = lod::select(
        SelectionSource {
            scan: &scan,
            scratch: Some(scratch.path()),
        },
        &features,
        kind,
        classes.as_deref(),
        options,
    )?;
    drop(classes);

    let layout = Layout {
        source: &source.schema,
        geometry_column: source.schema.field(source.geometry).name(),
        source_geo: &source.geo,
        attributes: &attributes,
        rows: features.len(),
        renderable: features.iter().filter(|feature| feature.renderable).count(),
        bounds: artifact_bounds(&features, kind),
        kind,
        detail,
        options,
    };
    let mut sorter = BatchSorter::new(scratch.path(), &source.schema, true);
    let mut start = 0;
    for batch in source.reopen(path)?.with_batch_size(batch_size).build()? {
        let batch = batch?;
        let end = start + batch.num_rows();
        ensure!(
            end <= features.len(),
            "input rows changed between writer passes"
        );
        let (keys, geometry) = batch_keys(start, &features[start..end], &levels, &caps);
        sorter.push(batch, &keys, Some(geometry))?;
        start = end;
    }
    ensure!(
        start == features.len(),
        "input rows changed between writer passes"
    );
    drop((features, levels, caps));

    output::write(sorter.finish()?, &source, layout, parquet, manifest)
}

fn batch_keys(
    start: usize,
    features: &[Feature],
    levels: &[u8],
    caps: &[u8],
) -> (Vec<super::batches::Key>, GeometryKeys) {
    let mut keys = Vec::with_capacity(features.len());
    let mut geometry = GeometryKeys {
        extent: Vec::with_capacity(features.len()),
        bytes: Vec::with_capacity(features.len()),
        caps: Vec::with_capacity(features.len()),
    };
    for (i, feature) in features.iter().enumerate() {
        let row = start + i;
        keys.push((levels[row], feature.hilbert(), row as u64));
        geometry.extent.push(feature.extent);
        geometry.bytes.push(feature.output_bytes());
        geometry.caps.push(caps[row]);
    }
    (keys, geometry)
}
