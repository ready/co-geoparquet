use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use arrow_array::{ArrayRef, RecordBatch, UInt8Array};
use arrow_schema::{DataType, Field, FieldRef, Schema, SchemaRef};
use arrow_select::interleave::interleave;
use geo_types::Geometry;
use serde_json::{Value, json};
use tempfile::TempDir;

use crate::{
    geo_metadata,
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
        let mut output = ArtifactWriter::new(
            parquet,
            manifest_path,
            Layout {
                source: &input.schema,
                geometry_column: input.schema.field(input.geometry).name(),
                attributes,
                rows: input.rows,
                renderable: features.iter().filter(|f| f.renderable).count(),
                bounds: artifact_bounds(features, kind),
                kind,
                detail: selection.detail,
                options,
            },
        )?;
        let hilbert = features.iter().map(Feature::hilbert).collect::<Vec<_>>();
        let mut order = (0..features.len()).collect::<Vec<_>>();
        order.sort_unstable_by_key(|&i| (selection.levels[i], hilbert[i], i));
        let levels = order
            .iter()
            .map(|&i| selection.levels[i])
            .collect::<Vec<_>>();
        let target_bytes = (kind != Kind::Point).then_some(options.target_bytes);
        let sizes = target_bytes.map(|_| {
            order
                .iter()
                .map(|&i| features[i].output_bytes())
                .collect::<Vec<_>>()
        });
        let mut boundaries = GroupBoundaries::new(options.row_group_size, target_bytes)
            .push(&levels, sizes.as_deref())?;
        if boundaries.last().copied() != Some(order.len()) {
            boundaries.push(order.len());
        }

        let chunks = attributes
            .iter()
            .map(|&index| {
                input
                    .batches
                    .iter()
                    .map(|b| b.column(index).as_ref())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        let mut start = 0;
        for end in boundaries {
            let rows = &order[start..end];
            let geometries = rows
                .iter()
                .map(|&i| input.geometry_at(i))
                .collect::<Result<Vec<_>>>()?;
            let indices = rows.iter().map(|&i| input.position(i)).collect::<Vec<_>>();
            let columns = chunks
                .iter()
                .map(|chunks| interleave(chunks, &indices))
                .collect::<Result<Vec<_>, _>>()?;
            let caps = if options.vertex_err {
                rows.iter().map(|&i| selection.caps[i]).collect()
            } else {
                Vec::new()
            };
            output.write_group(ArtifactGroup {
                level: levels[start],
                hilbert_start: hilbert[rows[0]],
                hilbert_end: hilbert[rows[rows.len() - 1]],
                extent: rows.iter().map(|&i| features[i].extent).max().unwrap_or(0),
                columns,
                geometries,
                caps,
            })?;
            start = end;
        }
        output.finish()
    }
}

pub(super) struct Layout<'a> {
    pub source: &'a Schema,
    /// The source's geometry column: its `geo` entry becomes the output's.
    pub geometry_column: &'a str,
    pub attributes: &'a [usize],
    pub rows: usize,
    pub renderable: usize,
    pub bounds: [f64; 4],
    pub kind: Kind,
    pub detail: LevelDetail,
    pub options: &'a BuildOptions,
}

pub(super) struct ArtifactGroup {
    pub level: u8,
    pub hilbert_start: i64,
    pub hilbert_end: i64,
    pub extent: i64,
    pub columns: Vec<ArrayRef>,
    pub geometries: Vec<Option<Geometry>>,
    pub caps: Vec<u8>,
}

pub(super) struct ArtifactWriter<'a> {
    parquet: &'a Path,
    manifest: &'a Path,
    _parquet_stage: TempDir,
    _manifest_stage: TempDir,
    staged_parquet: PathBuf,
    staged_manifest: PathBuf,
    layout: Layout<'a>,
    fields: Vec<FieldRef>,
    names: Vec<String>,
    geo: String,
    /// Source file metadata carried to the output (`geo_metadata::carried_metadata`).
    metadata: HashMap<String, String>,
    writer: Option<(SchemaRef, ParquetArtifactWriter)>,
    groups: Vec<Group>,
    rows_written: usize,
    line_grid: Option<LineVertexGrid>,
    level_codes: Option<BTreeMap<u8, [u8; 2]>>,
}

impl<'a> ArtifactWriter<'a> {
    pub fn new(parquet: &'a Path, manifest: &'a Path, layout: Layout<'a>) -> Result<Self> {
        let parquet_stage = tempfile::tempdir_in(parent(parquet))?;
        let manifest_stage = tempfile::tempdir_in(parent(manifest))?;
        let parquet_name = parquet.file_name().context("missing Parquet filename")?;
        let staged_parquet = parquet_stage.path().join(parquet_name);
        let staged_manifest = manifest_stage.path().join("manifest.gpqm");
        let Layout {
            source,
            geometry_column,
            attributes,
            kind,
            bounds,
            options,
            ..
        } = &layout;
        let geo_encoding = match options.encoding {
            Encoding::Geoarrow => kind.name().to_ascii_lowercase(),
            Encoding::Wkb => "WKB".into(),
        };
        let source_geo = source
            .metadata()
            .get("geo")
            .map(|geo| serde_json::from_str::<Value>(geo))
            .transpose()?
            .unwrap_or_default();
        let geo = serde_json::to_string(&geo_metadata::output_geo(
            &source_geo,
            geometry_column,
            &geo_encoding,
            &[kind.name()],
            Some(*bounds),
        ))?;
        let metadata = geo_metadata::carried_metadata(source.metadata());
        let names = attributes
            .iter()
            .filter_map(|&i| {
                let field = source.field(i);
                let name = field.name();
                (!field.data_type().is_nested()
                    && name != "lod_level"
                    && name != "vertex_err"
                    && options
                        .attribute_offsets
                        .as_ref()
                        .is_none_or(|selected| selected.contains(name)))
                .then(|| name.clone())
            })
            .collect();
        let mut fields = attributes
            .iter()
            .map(|&i| source.fields()[i].clone())
            .collect::<Vec<_>>();
        if options.lod_column {
            fields.push(Arc::new(Field::new("lod_level", DataType::UInt8, true)));
        }
        let line_grid = matches!(layout.detail, LevelDetail::AdaptiveLine { .. })
            .then(|| LineVertexGrid::new(Bounds(layout.bounds)));
        let level_codes = (options.vertex_err
            && (options.selector == Selector::Stroke
                || (options.selector == Selector::Auto
                    && matches!(kind, Kind::LineString | Kind::MultiLineString))))
        .then(BTreeMap::new);
        Ok(Self {
            parquet,
            manifest,
            _parquet_stage: parquet_stage,
            _manifest_stage: manifest_stage,
            staged_parquet,
            staged_manifest,
            layout,
            fields,
            names,
            geo,
            metadata,
            writer: None,
            groups: Vec::new(),
            rows_written: 0,
            line_grid,
            level_codes,
        })
    }

    pub fn write_group(&mut self, group: ArtifactGroup) -> Result<()> {
        let ArtifactGroup {
            level,
            hilbert_start,
            hilbert_end,
            extent,
            mut columns,
            geometries,
            caps,
        } = group;
        let options = self.layout.options;
        let rows = geometries.len();
        if level != NULL_LEVEL {
            if let Some(grid) = &mut self.line_grid {
                grid.add(level, geometries.iter().flatten());
            }
            if let Some(level_codes) = &mut self.level_codes {
                let range = level_codes.entry(level).or_insert([255, 0]);
                for &cap in &caps {
                    *range = [range[0].min(cap), range[1].max(cap)];
                }
            }
        }
        if options.lod_column {
            columns.push(Arc::new(UInt8Array::from_value(level, rows)));
        }
        if options.vertex_err {
            columns.push(geometry::vertex_errors(&geometries, &caps)?);
        }
        let encoding = options.encoding.writer_encoding();
        let geometry = geometry::encode(geometries, self.layout.kind, encoding)?;
        let (schema, writer) = match &mut self.writer {
            Some(writer) => writer,
            None => {
                let mut fields = self.fields.clone();
                if options.vertex_err {
                    let column = columns.last().context("missing vertex error column")?;
                    fields.push(Arc::new(Field::new(
                        "vertex_err",
                        column.data_type().clone(),
                        true,
                    )));
                }
                fields.push(Arc::new(Field::new(
                    "geometry",
                    geometry.data_type().clone(),
                    true,
                )));
                let mut metadata = self.metadata.clone();
                metadata.insert("geo".to_owned(), self.geo.clone());
                let schema = Arc::new(Schema::new_with_metadata(fields, metadata));
                let writer =
                    ParquetArtifactWriter::new(&self.staged_parquet, schema.clone(), encoding)?;
                self.writer.insert((schema, writer))
            }
        };
        columns.push(geometry);
        writer.write_group(&[RecordBatch::try_new(schema.clone(), columns)?])?;
        self.groups.push(Group {
            level,
            hilbert_start,
            hilbert_end,
            extent,
            rows,
            start: self.rows_written,
        });
        self.rows_written += rows;
        Ok(())
    }

    pub fn finish(self) -> Result<BuildResult> {
        let Layout {
            rows,
            renderable,
            kind,
            bounds,
            detail,
            options,
            ..
        } = self.layout;
        ensure!(
            self.rows_written == rows,
            "artifact row count disagrees with the input"
        );
        let (_, writer) = self.writer.context("no Parquet row groups generated")?;
        writer.finish()?;
        let parquet_name = self
            .parquet
            .file_name()
            .context("missing Parquet filename")?;
        let is_point = kind == Kind::Point;
        let mut header = json!({
            "version": "0.2", "order": 31, "rows": rows, "row_group_size": options.row_group_size.get(),
            "parquet": parquet_name.to_string_lossy(),
            "encoding": options.encoding.label(), "bbox": bounds, "geometry_types": [kind.name()], "codec": CODEC,
        });
        if is_point {
            header["alpha"] = json!(options.alpha);
            header["renderable_rows"] = json!(renderable);
        } else {
            header["kind"] = json!("geometry");
            header["features"] = json!(rows);
            header["renderable_features"] = json!(renderable);
            header["target_bytes"] = json!(options.target_bytes);
            header["level_bytes"] = json!(options.level_bytes);
            header["level_ratio"] = json!(options.level_ratio.unwrap_or(lod::DEFAULT_RATIO));
        }
        if options.lod_column {
            header["lod_column"] = json!(true);
        }
        if options.vertex_err {
            header["vertex_err"] = json!({"encoding":"log2x8", "units":"grid"});
            if let Some(ranges) = self.level_codes {
                header["vertex_err"]["feature_cap"] = json!(true);
                header["level_codes"] = json!(ranges.into_values().collect::<Vec<_>>());
            }
        }
        match detail {
            LevelDetail::None => {}
            LevelDetail::PointTargets(targets) => header["targets"] = json!(targets),
            LevelDetail::AdaptiveLine { overview } => {
                let grid = self
                    .line_grid
                    .context("adaptive line ladder has no vertex grid")?;
                header["line_lod"] = grid.policy(overview);
                header["level_ratio"] = Value::Null;
            }
        }
        let levels = manifest::write(
            &self.staged_manifest,
            &self.staged_parquet,
            header,
            &self.groups,
            &self.names,
            !is_point,
            options.vertex_err,
        )?;
        std::fs::rename(&self.staged_parquet, self.parquet)?;
        std::fs::rename(&self.staged_manifest, self.manifest)?;
        Ok(BuildResult {
            rows,
            row_groups: self.groups.len(),
            levels,
        })
    }
}

pub(super) fn artifact_bounds(features: &[Feature], kind: Kind) -> [f64; 4] {
    Bounds::enclosing(
        features
            .iter()
            .filter(|f| kind != Kind::Point || f.renderable)
            .filter_map(|f| f.bounds),
    )
    .map_or([0.0; 4], |bounds| bounds.0)
}

pub(super) fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}
