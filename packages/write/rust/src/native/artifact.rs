use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result};
use arrow_array::{ArrayRef, RecordBatch, UInt8Array};
use arrow_schema::{DataType, Field, Schema};
use arrow_select::interleave::interleave;
use serde_json::{Value, json};

use crate::{
    parquet_file::{CODEC, ParquetArtifactWriter},
    row_groups::GroupBoundaries,
};

use super::{
    BuildOptions, BuildResult, Encoding, Selector,
    geometry::{self, Kind},
    input::Input,
    line_grid::LineVertexGrid,
    lod::{self, LevelDetail, Levels},
    manifest::{self, Group},
    spatial::{Bounds, Feature, NULL_LEVEL},
};

pub(super) struct PreparedArtifact<'a> {
    pub input: &'a Input,
    pub features: &'a [Feature],
    pub selection: Levels,
    pub attributes: &'a [usize],
    pub kind: Kind,
    pub options: &'a BuildOptions,
}

impl PreparedArtifact<'_> {
    pub fn write(self, parquet: &Path, manifest_path: &Path) -> Result<BuildResult> {
        let Self {
            input,
            features,
            selection,
            attributes,
            kind,
            options,
        } = self;
        let parquet_stage = tempfile::tempdir_in(parent(parquet))?;
        let manifest_stage = tempfile::tempdir_in(parent(manifest_path))?;
        let parquet_name = parquet.file_name().context("missing Parquet filename")?;
        let staged_parquet = parquet_stage.path().join(parquet_name);
        let staged_manifest = manifest_stage.path().join("manifest.gpqm");

        let is_point = kind == Kind::Point;
        let vertex_err = options.vertex_err;
        let bounds = Bounds::enclosing(
            features
                .iter()
                .filter(|f| !is_point || f.renderable)
                .filter_map(|f| f.bounds),
        )
        .map_or([0.0; 4], |b| b.0);
        let mut line_grid = matches!(selection.detail, LevelDetail::AdaptiveLine { .. })
            .then(|| LineVertexGrid::new(Bounds(bounds)));
        let hilbert = features.iter().map(Feature::hilbert).collect::<Vec<_>>();
        let mut order = (0..features.len()).collect::<Vec<_>>();
        order.sort_unstable_by_key(|&i| (selection.levels[i], hilbert[i], i));
        let levels = order
            .iter()
            .map(|&i| selection.levels[i])
            .collect::<Vec<_>>();
        let sizes = (!is_point).then(|| {
            order
                .iter()
                .map(|&i| (features[i].vertices * lod::BYTES_PER_VERTEX) as i64)
                .collect::<Vec<_>>()
        });
        let mut boundaries = GroupBoundaries::new(
            options.row_group_size,
            (!is_point).then_some(options.target_bytes),
        )
        .push(&levels, sizes.as_deref())?;
        if boundaries.last().copied() != Some(order.len()) {
            boundaries.push(order.len());
        }

        let geo_encoding = match options.encoding {
            Encoding::Geoarrow => kind.name().to_ascii_lowercase(),
            Encoding::Wkb => "WKB".into(),
        };
        let geo = json!({"version":"1.1.0", "primary_column":"geometry", "columns":{"geometry":{
            "encoding": geo_encoding, "geometry_types": [kind.name()], "bbox": bounds,
        }}});
        let mut groups = Vec::with_capacity(boundaries.len());
        let mut writer = None;
        let mut start = 0;
        for end in boundaries {
            let rows = &order[start..end];
            let geometries = rows
                .iter()
                .map(|&i| input.geometry_at(i))
                .collect::<Result<Vec<_>>>()?;
            let level = levels[start];
            if let Some(grid) = &mut line_grid
                && level != NULL_LEVEL
            {
                grid.add(level, geometries.iter().flatten());
            }
            let mut columns: Vec<ArrayRef> = Vec::new();
            let mut fields = attributes
                .iter()
                .map(|&i| input.schema.fields()[i].clone())
                .collect::<Vec<_>>();
            let indices = rows.iter().map(|&i| input.position(i)).collect::<Vec<_>>();
            for &index in attributes {
                let chunks = input
                    .batches
                    .iter()
                    .map(|b| b.column(index).as_ref())
                    .collect::<Vec<_>>();
                columns.push(interleave(&chunks, &indices)?);
            }
            if options.lod_column {
                columns.push(Arc::new(UInt8Array::from(levels[start..end].to_vec())));
                fields.push(Arc::new(Field::new("lod_level", DataType::UInt8, true)));
            }
            if vertex_err {
                let caps = rows.iter().map(|&i| selection.caps[i]).collect::<Vec<_>>();
                let column = geometry::vertex_errors(&geometries, &caps)?;
                fields.push(Arc::new(Field::new(
                    "vertex_err",
                    column.data_type().clone(),
                    true,
                )));
                columns.push(column);
            }
            let encoding = options.encoding.writer_encoding();
            let geometry = geometry::encode(geometries, kind, encoding)?;
            fields.push(Arc::new(Field::new(
                "geometry",
                geometry.data_type().clone(),
                true,
            )));
            columns.push(geometry);
            let schema = Arc::new(Schema::new_with_metadata(
                fields,
                HashMap::from([("geo".to_owned(), serde_json::to_string(&geo)?)]),
            ));
            let writer = match &mut writer {
                Some(writer) => writer,
                None => writer.insert(ParquetArtifactWriter::new(
                    &staged_parquet,
                    schema.clone(),
                    encoding,
                )?),
            };
            writer.write_group(&[RecordBatch::try_new(schema, columns)?])?;
            groups.push(Group {
                level,
                hilbert_start: hilbert[rows[0]],
                hilbert_end: hilbert[rows[rows.len() - 1]],
                start,
                rows: rows.len(),
                extent: rows.iter().map(|&i| features[i].extent).max().unwrap_or(0),
            });
            start = end;
        }
        writer
            .context("no Parquet row groups generated")?
            .finish()?;
        let names = attributes
            .iter()
            .filter_map(|&i| {
                let field = input.schema.field(i);
                let name = field.name();
                if field.data_type().is_nested() || name == "lod_level" || name == "vertex_err" {
                    return None;
                }
                options
                    .attribute_offsets
                    .as_ref()
                    .is_none_or(|selected| selected.contains(name))
                    .then(|| name.clone())
            })
            .collect::<Vec<_>>();

        let mut header = json!({
            "version": "0.2", "order": 31, "rows": input.rows, "row_group_size": options.row_group_size.get(),
            "parquet": parquet_name.to_string_lossy(),
            "encoding": options.encoding.label(), "bbox": bounds, "geometry_types": [kind.name()], "codec": CODEC,
        });
        let renderable = features.iter().filter(|f| f.renderable).count();
        if is_point {
            header["alpha"] = json!(options.alpha);
            header["renderable_rows"] = json!(renderable);
        } else {
            header["kind"] = json!("geometry");
            header["features"] = json!(input.rows);
            header["renderable_features"] = json!(renderable);
            header["target_bytes"] = json!(options.target_bytes);
            header["level_bytes"] = json!(options.level_bytes);
            header["level_ratio"] = json!(options.level_ratio.unwrap_or(lod::DEFAULT_RATIO));
        }
        if options.lod_column {
            header["lod_column"] = json!(true);
        }
        if vertex_err {
            header["vertex_err"] = json!({"encoding":"log2x8", "units":"grid"});
            if options.selector == Selector::Stroke
                || (options.selector == Selector::Auto
                    && matches!(kind, Kind::LineString | Kind::MultiLineString))
            {
                let mut ranges = BTreeMap::<u8, [u8; 2]>::new();
                for (&level, &code) in selection.levels.iter().zip(&selection.caps) {
                    if level == NULL_LEVEL {
                        continue;
                    }
                    let range = ranges.entry(level).or_insert([code, code]);
                    *range = [range[0].min(code), range[1].max(code)];
                }
                header["vertex_err"]["feature_cap"] = json!(true);
                header["level_codes"] = json!(ranges.into_values().collect::<Vec<_>>());
            }
        }
        match selection.detail {
            LevelDetail::None => {}
            LevelDetail::PointTargets(targets) => header["targets"] = json!(targets),
            LevelDetail::AdaptiveLine { overview } => {
                let grid = line_grid.context("adaptive line ladder has no vertex grid")?;
                header["line_lod"] = grid.policy(overview);
                header["level_ratio"] = Value::Null;
            }
        }
        let levels = manifest::write(
            &staged_manifest,
            &staged_parquet,
            header,
            &groups,
            &names,
            !is_point,
            vertex_err,
        )?;
        std::fs::rename(&staged_parquet, parquet)?;
        std::fs::rename(&staged_manifest, manifest_path)?;
        Ok(BuildResult {
            rows: input.rows,
            row_groups: groups.len(),
            levels,
        })
    }
}

pub(super) fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}
