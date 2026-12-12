use std::fs::File;
use std::io;
use std::path::Path;

use arrow_array::RecordBatch;
use arrow_schema::SchemaRef;
use parquet::arrow::arrow_writer::ArrowWriterOptions;
use parquet::arrow::{ArrowSchemaConverter, ArrowWriter};
use parquet::basic::{Compression, Encoding, Type, ZstdLevel};
use parquet::errors::ParquetError;
use parquet::file::metadata::KeyValue;
use parquet::file::properties::{EnabledStatistics, WriterProperties, WriterVersion};
use thiserror::Error;

use crate::output_file::OutputFile;

pub const CODEC: &str = "zstd";

#[derive(Clone, Copy)]
pub enum GeometryEncoding {
    GeoArrow,
    Wkb,
}

#[derive(Debug, Error)]
pub enum WriteError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Parquet(#[from] ParquetError),
    #[error("BYTE_STREAM_SPLIT requires float64 x and y leaves under geometry")]
    Coordinates,
    #[error("row group is empty")]
    EmptyGroup,
    #[error("the Arrow schema changed between row groups")]
    SchemaChanged,
}

pub struct ParquetArtifactWriter {
    writer: ArrowWriter<File>,
    output: OutputFile,
    schema: SchemaRef,
}

impl ParquetArtifactWriter {
    pub fn new(
        target: &Path,
        schema: SchemaRef,
        encoding: GeometryEncoding,
    ) -> Result<Self, WriteError> {
        let options = writer_options(&schema, encoding)?;
        let output = OutputFile::new(target)?;
        let writer = ArrowWriter::try_new_with_options(output.reopen()?, schema.clone(), options)?;
        Ok(Self {
            writer,
            output,
            schema,
        })
    }

    pub fn write_group(&mut self, batches: &[RecordBatch]) -> Result<(), WriteError> {
        if batches
            .iter()
            .any(|batch| batch.schema_ref() != &self.schema)
        {
            return Err(WriteError::SchemaChanged);
        }
        if batches.iter().all(|batch| batch.num_rows() == 0) {
            return Err(WriteError::EmptyGroup);
        }

        for batch in batches {
            self.writer.write(batch)?;
        }
        self.writer.flush()?;
        Ok(())
    }

    pub fn finish(self) -> Result<(), WriteError> {
        self.writer.close()?;
        self.output.publish()?;
        Ok(())
    }
}

fn writer_options(
    schema: &SchemaRef,
    encoding: GeometryEncoding,
) -> Result<ArrowWriterOptions, WriteError> {
    let parquet_schema = ArrowSchemaConverter::new()
        .with_coerce_types(true)
        .schema_root("schema")
        .convert(schema)?;

    // Every key the caller put on the schema: the caller decides what the output carries
    // (`geo_metadata::carried_metadata`). Sorted, so the footer bytes do not depend on
    // HashMap order. `ARROW:schema` is the ArrowWriter's own.
    let mut metadata: Vec<_> = schema
        .metadata()
        .iter()
        .filter(|(key, _)| key.as_str() != "ARROW:schema")
        .map(|(key, value)| KeyValue::new(key.clone(), Some(value.clone())))
        .collect();
    metadata.sort_by(|a, b| a.key.cmp(&b.key));
    let metadata = (!metadata.is_empty()).then_some(metadata);
    let mut properties = WriterProperties::builder()
        .set_writer_version(WriterVersion::PARQUET_2_0)
        .set_compression(Compression::ZSTD(ZstdLevel::default()))
        .set_dictionary_enabled(false)
        .set_statistics_enabled(EnabledStatistics::Chunk)
        .set_offset_index_disabled(true)
        .set_encoding(Encoding::PLAIN)
        // The caller's group cutter sets all group boundaries, including across Arrow chunks.
        .set_max_row_group_row_count(None)
        .set_key_value_metadata(metadata);

    if matches!(encoding, GeometryEncoding::GeoArrow) {
        let coordinates: Vec<_> = parquet_schema
            .columns()
            .iter()
            .filter(|leaf| {
                leaf.path()
                    .parts()
                    .first()
                    .is_some_and(|name| name == "geometry")
            })
            .collect();
        let [x, y] = coordinates.as_slice() else {
            return Err(WriteError::Coordinates);
        };
        for (leaf, name) in [(x, "x"), (y, "y")] {
            if leaf.name() != name || leaf.physical_type() != Type::DOUBLE {
                return Err(WriteError::Coordinates);
            }
            properties =
                properties.set_column_encoding(leaf.path().clone(), Encoding::BYTE_STREAM_SPLIT);
        }
    }

    Ok(ArrowWriterOptions::new()
        .with_properties(properties.build())
        .with_parquet_schema(parquet_schema))
}
