use std::path::Path;

use anyhow::Result;
use arrow_array::{Int64Array, UInt8Array};

use crate::native::{
    BuildResult,
    artifact::{ArtifactGroup, ArtifactWriter, Layout},
    geometry::Kind,
    input::Source,
};

use super::batches::{CAP_COLUMN, EXTENT_COLUMN, KEY_COLUMNS, SortedBatches, key};

pub(super) fn write(
    mut rows: SortedBatches,
    source: &Source,
    layout: Layout<'_>,
    parquet: &Path,
    manifest: &Path,
) -> Result<BuildResult> {
    let attributes = layout.attributes;
    let options = layout.options;
    let is_point = layout.kind == Kind::Point;
    let payload_start = if is_point {
        KEY_COLUMNS
    } else {
        CAP_COLUMN + 1
    };
    let mut output = ArtifactWriter::new(parquet, manifest, layout)?;
    let target_bytes = (!is_point).then_some(options.target_bytes);
    while let Some(batch) = rows.gather(options.row_group_size.get(), true, target_bytes)? {
        let columns = attributes
            .iter()
            .map(|&index| batch.column(payload_start + index).clone())
            .collect();
        let geometry = batch.column(payload_start + source.geometry);
        let geometries = (0..batch.num_rows())
            .map(|i| source.decode(geometry, i))
            .collect::<Result<Vec<_>>>()?;
        let caps = if options.vertex_err {
            batch
                .column(CAP_COLUMN)
                .as_any()
                .downcast_ref::<UInt8Array>()
                .unwrap()
                .values()
                .to_vec()
        } else {
            Vec::new()
        };
        let extent = if is_point {
            0
        } else {
            batch
                .column(EXTENT_COLUMN)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap()
                .values()
                .iter()
                .copied()
                .max()
                .unwrap_or_default()
        };
        let (level, hilbert_start, _) = key(&batch, 0);
        let (_, hilbert_end, _) = key(&batch, batch.num_rows() - 1);
        output.write_group(ArtifactGroup {
            level,
            hilbert_start,
            hilbert_end,
            extent,
            columns,
            geometries,
            caps,
        })?;
    }
    output.finish()
}
