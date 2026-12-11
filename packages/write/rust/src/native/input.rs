use std::fs::File;
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use arrow_array::{ArrayRef, RecordBatch};
use arrow_schema::SchemaRef;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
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

impl Input {
    pub fn open(path: &Path, batch_size: usize) -> Result<Self> {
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
            geometry: primary,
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
        let mut attributes = Vec::new();
        for (index, field) in self.schema.fields().iter().enumerate() {
            if index == self.geometry {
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
