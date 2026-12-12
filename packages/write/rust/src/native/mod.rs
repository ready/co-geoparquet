mod artifact;
mod coverage;
mod geometry;
mod input;
mod line_grid;
mod lod;
mod manifest;
mod spatial;
mod spill;
mod stream;
mod strokes;

pub use manifest::embed_footer;

use std::num::NonZeroUsize;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use arrow_array::StringArray;
use arrow_schema::DataType;
use clap::{Args, ValueEnum};

use crate::parquet_file::GeometryEncoding;

use artifact::PreparedArtifact;
use geometry::Kind;
use input::Input;
use spatial::Feature;

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum Encoding {
    Geoarrow,
    Wkb,
}

impl Encoding {
    fn label(self) -> &'static str {
        match self {
            Self::Geoarrow => "geoarrow",
            Self::Wkb => "wkb",
        }
    }

    fn writer_encoding(self) -> GeometryEncoding {
        match self {
            Self::Geoarrow => GeometryEncoding::GeoArrow,
            Self::Wkb => GeometryEncoding::Wkb,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum Selector {
    Auto,
    Area,
    Class,
    Stroke,
    AreaGrid,
    AreaDensity,
}

#[derive(Args, Clone, Debug)]
pub struct BuildOptions {
    #[arg(long, default_value = "geoarrow")]
    pub encoding: Encoding,
    #[arg(long, default_value = "10000")]
    pub row_group_size: NonZeroUsize,
    #[arg(long, default_value_t = 262144)]
    pub target_bytes: i64,
    #[arg(long, default_value_t = 33_554_432)]
    pub oversize_span: i64,
    #[arg(long)]
    pub lod_column: bool,
    #[arg(long)]
    pub vertex_err: bool,
    #[arg(long, value_delimiter = ',')]
    pub attribute_offsets: Option<Vec<String>>,
    #[arg(long, default_value = "auto")]
    pub selector: Selector,
    #[arg(long, value_delimiter = ',')]
    pub class_order: Vec<String>,
    #[arg(long, default_value = "2097152", value_parser = parse_level_bytes)]
    pub level_bytes: Option<usize>,
    #[arg(long)]
    pub level_ratio: Option<usize>,
    #[arg(long)]
    pub feature_levels: Option<usize>,
    #[arg(long, value_delimiter = ',')]
    pub targets: Option<Vec<usize>>,
    #[arg(long, default_value_t = 0.6)]
    pub alpha: f64,
    #[arg(long, default_value = "100000", visible_alias = "batch-rows")]
    pub batch_size: NonZeroUsize,
    /// Read geometry in batches and sort the output on disk.
    #[arg(long, visible_alias = "stream-points")]
    pub stream: bool,
}

fn parse_level_bytes(value: &str) -> Result<usize, String> {
    if value.eq_ignore_ascii_case("none") {
        return Ok(0);
    }
    value
        .parse()
        .map_err(|_| "expected a non-negative byte budget or 'none'".into())
}

pub struct BuildResult {
    pub rows: usize,
    pub row_groups: usize,
    pub levels: usize,
}

pub fn build(
    source: &Path,
    parquet: &Path,
    manifest_path: &Path,
    options: &BuildOptions,
) -> Result<BuildResult> {
    let source_path = source
        .canonicalize()
        .with_context(|| format!("open input {}", source.display()))?;
    let parquet_path = destination(parquet)?;
    let sidecar_path = destination(manifest_path)?;
    ensure!(
        source_path != parquet_path && source_path != sidecar_path && parquet_path != sidecar_path,
        "input and output paths must differ"
    );
    ensure!(
        options.level_ratio.is_none_or(|r| r >= 2),
        "level-ratio must be at least 2"
    );
    ensure!(
        options.feature_levels.is_none_or(|r| r < 255),
        "feature-levels must be below 255"
    );
    ensure!(
        (0.0..=1.0).contains(&options.alpha),
        "alpha must be between 0 and 1"
    );
    if options.stream {
        return stream::build(source, parquet, manifest_path, options);
    }
    let input = Input::open(source, options.batch_size.get())?;
    let (kind, features) = measure(&input)?;
    let is_point = kind == Kind::Point;
    let vertex_err = options.vertex_err && !is_point;
    if options.vertex_err && is_point {
        eprintln!("vertex_err has no effect on point input");
    }
    ensure!(
        !vertex_err || kind != Kind::MultiPoint,
        "vertex_err is unavailable for MultiPoint"
    );
    let attributes = input.attribute_indices(options.lod_column, vertex_err)?;
    let classes = if needs_classes(options) {
        Some(read_classes(&input)?)
    } else {
        None
    };
    let native_options = BuildOptions {
        level_bytes: options.level_bytes.filter(|&n| n != 0),
        vertex_err,
        ..options.clone()
    };
    let options = &native_options;
    let selection = lod::select(
        lod::SelectionSource {
            scan: &input,
            scratch: None,
        },
        &features,
        kind,
        classes.as_deref(),
        options,
    )?;

    PreparedArtifact {
        input: &input,
        features: &features,
        selection,
        attributes: &attributes,
        kind,
        options,
    }
    .write(parquet, manifest_path)
}

fn destination(path: &Path) -> Result<std::path::PathBuf> {
    ensure!(
        !path.is_dir(),
        "output path {} is a directory",
        path.display()
    );
    if path.exists() {
        return Ok(path.canonicalize()?);
    }
    let name = path.file_name().context("missing output filename")?;
    Ok(artifact::parent(path).canonicalize()?.join(name))
}

fn measure(input: &Input) -> Result<(Kind, Vec<Feature>)> {
    let mut family: Option<Kind> = input.native;
    let mut features = Vec::with_capacity(input.rows);
    for batch in &input.batches {
        let column = batch.column(input.geometry);
        for i in 0..batch.num_rows() {
            let geometry = input
                .decode(column, i)
                .with_context(|| format!("decode geometry at input row {}", features.len()))?;
            let feature = measure_feature(&mut family, geometry)?;
            features.push(feature);
        }
    }
    Ok((
        family.context("could not determine a geometry family from empty or null rows")?,
        features,
    ))
}

fn measure_feature(
    family: &mut Option<Kind>,
    geometry: Option<geo_types::Geometry>,
) -> Result<Feature> {
    let Some(geometry) = geometry else {
        return Ok(Feature::default());
    };
    let kind = Kind::of(&geometry)?;
    *family = Some(match *family {
        Some(family) => family.merge(kind)?,
        None => kind,
    });
    Ok(Feature::measure(&geometry, kind))
}

fn needs_classes(options: &BuildOptions) -> bool {
    options.selector == Selector::Class || !options.class_order.is_empty()
}

fn append_classes(column: &arrow_array::ArrayRef, classes: &mut Vec<String>) -> Result<()> {
    let values = arrow_cast::cast(column, &DataType::Utf8)?;
    let values = values
        .as_any()
        .downcast_ref::<StringArray>()
        .context("invalid class column")?;
    classes.extend(values.iter().map(|v| v.unwrap_or("None").to_owned()));
    Ok(())
}

fn read_classes(input: &Input) -> Result<Vec<String>> {
    let index = input
        .schema
        .index_of("class")
        .context("input requires a class column")?;
    let mut classes = Vec::with_capacity(input.rows);
    for batch in &input.batches {
        append_classes(batch.column(index), &mut classes)?;
    }
    Ok(classes)
}
