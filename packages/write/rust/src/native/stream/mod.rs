mod batches;
mod geometric;
mod output;
mod point_selection;
mod points;

use std::path::Path;

use anyhow::{Context, Result, ensure};
use tempfile::TempDir;

use super::{BuildOptions, BuildResult, geometry::Kind, input::Source};

pub(super) fn build(
    path: &Path,
    parquet: &Path,
    manifest: &Path,
    options: &BuildOptions,
) -> Result<BuildResult> {
    let (source, reader) = Source::open(path)?;
    ensure!(
        reader.metadata().file_metadata().num_rows() > 0,
        "no rows to write: the input stream was empty"
    );
    let kind = match source.native {
        Some(kind) => kind,
        None => detect_wkb_kind(&source, path, options.batch_size.get())?,
    };
    let job = Job {
        path,
        parquet,
        manifest,
        options,
        source,
        scratch: tempfile::tempdir().context("create writer scratch directory")?,
    };
    match kind {
        Kind::Point => points::build(job, reader),
        _ => geometric::build(job, reader, kind),
    }
}

struct Job<'a> {
    path: &'a Path,
    parquet: &'a Path,
    manifest: &'a Path,
    options: &'a BuildOptions,
    source: Source,
    scratch: TempDir,
}

fn detect_wkb_kind(source: &Source, path: &Path, batch_size: usize) -> Result<Kind> {
    let reader = source.reopen(path)?;
    let mut row = 0;
    for batch in Source::project(reader, source.geometry, batch_size)? {
        let batch = batch?;
        for i in 0..batch.num_rows() {
            if let Some(geometry) = source
                .decode(batch.column(0), i)
                .with_context(|| format!("decode geometry at input row {row}"))?
            {
                return Kind::of(&geometry);
            }
            row += 1;
        }
    }
    anyhow::bail!("could not determine a geometry family from empty or null rows");
}
