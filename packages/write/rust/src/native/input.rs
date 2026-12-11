use std::fs::File;
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use arrow_array::{ArrayRef, RecordBatch};
use arrow_schema::SchemaRef;
use geo_types::Geometry;
use parquet::arrow::{
    ProjectionMask,
    arrow_reader::{ParquetRecordBatchReader, ParquetRecordBatchReaderBuilder},
};
use serde_json::Value;

use super::geometry::{self, Kind};

pub(super) struct Input {
    pub schema: SchemaRef,
    pub batches: Vec<RecordBatch>,
    pub geometry: usize,
    pub native: Option<Kind>,
    pub starts: Vec<usize>,
    pub rows: usize,
}

pub(super) struct Source {
    pub schema: SchemaRef,
    pub geometry: usize,
    pub native: Option<Kind>,
}

impl Source {
    pub fn open(path: &Path) -> Result<(Self, ParquetRecordBatchReaderBuilder<File>)> {
        let reader = ParquetRecordBatchReaderBuilder::try_new(
            File::open(path).with_context(|| format!("open input {}", path.display()))?,
        )?;
        let schema = reader.schema().clone();
        let metadata = reader.metadata().file_metadata().key_value_metadata();
        let geo = metadata
            .and_then(|m| m.iter().find(|m| m.key == "geo"))
            .and_then(|m| m.value.as_deref())
            .map(serde_json::from_str::<Value>)
            .transpose()?
            .unwrap_or_default();
        let primary = geo["primary_column"]
            .as_str()
            .and_then(|name| schema.index_of(name).ok())
            .or_else(|| schema.index_of("geometry").ok())
            .or_else(|| schema.index_of("wkb").ok())
            .context("no GeoParquet geometry column found")?;
        let name = schema.field(primary).name();
        let metadata = &geo["columns"][name];
        let crs = &metadata["crs"];
        if !crs.is_null() {
            ensure!(
                supported_crs(crs),
                "input CRS is not supported: expected OGC:CRS84 or EPSG:4326"
            );
        }
        let mut native = None;
        if let Some(encoding) = metadata["encoding"]
            .as_str()
            .filter(|s| !s.eq_ignore_ascii_case("wkb"))
        {
            native = Some(
                Kind::parse(encoding)
                    .with_context(|| format!("unsupported geometry encoding {encoding}"))?,
            );
        }
        Ok((
            Self {
                schema,
                geometry: primary,
                native,
            },
            reader,
        ))
    }

    pub fn reopen(&self, path: &Path) -> Result<ParquetRecordBatchReaderBuilder<File>> {
        let (source, reader) = Self::open(path)?;
        ensure!(
            source.schema == self.schema
                && source.geometry == self.geometry
                && source.native == self.native,
            "input schema changed between writer passes"
        );
        Ok(reader)
    }

    pub fn project(
        reader: ParquetRecordBatchReaderBuilder<File>,
        column: usize,
        rows: usize,
    ) -> Result<ParquetRecordBatchReader> {
        let projection = ProjectionMask::roots(reader.parquet_schema(), [column]);
        Ok(reader
            .with_projection(projection)
            .with_batch_size(rows)
            .build()?)
    }

    pub fn decode(&self, array: &ArrayRef, offset: usize) -> Result<Option<geo_types::Geometry>> {
        geometry::read(array.as_ref(), offset, self.native)
    }

    pub fn attribute_indices(&self, lod_column: bool, vertex_err: bool) -> Result<Vec<usize>> {
        attribute_indices(&self.schema, self.geometry, lod_column, vertex_err)
    }
}

impl Input {
    pub fn open(path: &Path, batch_size: usize) -> Result<Self> {
        let (
            Source {
                schema,
                geometry,
                native,
            },
            reader,
        ) = Source::open(path)?;
        let mut batches = Vec::new();
        let mut starts = Vec::new();
        let mut rows = 0;
        for batch in reader.with_batch_size(batch_size).build()? {
            let batch = batch?;
            if batch.num_rows() != 0 {
                starts.push(rows);
                rows += batch.num_rows();
                batches.push(batch);
            }
        }
        ensure!(rows > 0, "no rows to write: the input stream was empty");
        Ok(Self {
            schema,
            batches,
            geometry,
            native,
            starts,
            rows,
        })
    }

    pub fn position(&self, row: usize) -> (usize, usize) {
        let batch = self.starts.partition_point(|&start| start <= row) - 1;
        (batch, row - self.starts[batch])
    }

    pub fn geometry_at(&self, row: usize) -> Result<Option<geo_types::Geometry>> {
        let (batch, offset) = self.position(row);
        self.decode(self.batches[batch].column(self.geometry), offset)
    }

    pub fn decode(&self, array: &ArrayRef, offset: usize) -> Result<Option<geo_types::Geometry>> {
        geometry::read(array.as_ref(), offset, self.native)
    }

    pub fn attribute_indices(&self, lod_column: bool, vertex_err: bool) -> Result<Vec<usize>> {
        attribute_indices(&self.schema, self.geometry, lod_column, vertex_err)
    }
}

/// Supplies geometries in source row order for stroke coverage.
pub(super) trait GeometryScan {
    fn scan(&self, rows: &[usize], visit: &mut dyn FnMut(usize, Geometry)) -> Result<()>;
}

impl GeometryScan for Input {
    fn scan(&self, rows: &[usize], visit: &mut dyn FnMut(usize, Geometry)) -> Result<()> {
        for &row in rows {
            if let Some(geometry) = self.geometry_at(row)? {
                visit(row, geometry);
            }
        }
        Ok(())
    }
}

pub(super) struct BatchGeometryScan<'a> {
    pub source: &'a Source,
    pub path: &'a Path,
    pub batch_size: usize,
}

impl GeometryScan for BatchGeometryScan<'_> {
    fn scan(&self, rows: &[usize], visit: &mut dyn FnMut(usize, Geometry)) -> Result<()> {
        let reader = self.source.reopen(self.path)?;
        let mut start = 0;
        let mut rows = rows;
        for batch in Source::project(reader, self.source.geometry, self.batch_size)? {
            let batch = batch?;
            let end = start + batch.num_rows();
            let len = rows.partition_point(|&row| row < end);
            for &row in &rows[..len] {
                let geometry = self
                    .source
                    .decode(batch.column(0), row - start)?
                    .with_context(|| {
                        format!("input geometry changed at row {row} between writer passes")
                    })?;
                visit(row, geometry);
            }
            rows = &rows[len..];
            start = end;
            if rows.is_empty() {
                break;
            }
        }
        ensure!(rows.is_empty(), "input rows changed between writer passes");
        Ok(())
    }
}

fn attribute_indices(
    schema: &SchemaRef,
    geometry: usize,
    lod_column: bool,
    vertex_err: bool,
) -> Result<Vec<usize>> {
    let mut attributes = Vec::new();
    for (index, field) in schema.fields().iter().enumerate() {
        if index == geometry {
            continue;
        }
        let name = field.name();
        if name == "geometry"
            || (name == "lod_level" && lod_column)
            || (name == "vertex_err" && vertex_err)
            || name.starts_with("__cogp_")
        {
            bail!("input column {name:?} collides with a writer column");
        }
        attributes.push(index);
    }
    Ok(attributes)
}

fn supported_crs(crs: &Value) -> bool {
    if let Some(crs) = crs.as_str() {
        return ["CRS84", "4326"].iter().any(|marker| crs.contains(marker));
    }
    if crs["type"] == "ProjectedCRS" {
        return false;
    }
    if let Some(id) = crs["id"].as_object() {
        let authority = id.get("authority").and_then(Value::as_str);
        let code = id.get("code").unwrap_or(&Value::Null);
        return match authority {
            Some("OGC") => code == "CRS84",
            Some("EPSG") => code == "4326" || code == 4326,
            _ => false,
        };
    }
    crs["type"] == "GeographicCRS" && crs["name"].as_str().is_some_and(|s| s.contains("WGS 84"))
}
