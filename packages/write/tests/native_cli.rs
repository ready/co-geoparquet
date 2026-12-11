use std::fs::File;
use std::io::Read;
use std::process::Command;
use std::sync::Arc;

use anyhow::Result;
use arrow_array::{ArrayRef, Int64Array, RecordBatch, builder::BinaryBuilder};
use arrow_schema::{DataType, Field, Schema};
use base64::Engine;
use flate2::read::GzDecoder;
use geo_types::{Geometry, LineString, Point, Polygon};
use parquet::arrow::ArrowWriter;
use parquet::basic::Compression;
use parquet::file::metadata::ParquetMetaDataReader;
use parquet::file::properties::WriterProperties;
use parquet::file::reader::{FileReader, SerializedFileReader};
use serde_json::Value;

#[test]
fn cli_builds_points_lines_and_polygons_without_a_runtime_on_path() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let a = (-118.2, 33.8);
    let b = (-118.1, 33.9);
    let line = LineString::from(vec![a, (-118.15, 33.96), b]);
    let polygon = Polygon::new(LineString::from(vec![a, (-118.3, 33.91), b, a]), vec![]);
    let samples: [(Geometry, &str); 3] = [
        (Point::new(a.0, a.1).into(), "Point"),
        (line.into(), "LineString"),
        (polygon.into(), "Polygon"),
    ];
    for (shape, kind) in samples {
        let input = directory.path().join(format!("{kind}-in.parquet"));
        let parquet = directory.path().join(format!("{kind}.parquet"));
        let manifest = parquet.with_extension("gpqm");
        let mut geometry = BinaryBuilder::new();
        let mut bytes = Vec::new();
        wkb::writer::write_geometry(&mut bytes, &shape, &Default::default())?;
        geometry.append_value(&bytes);
        geometry.append_value(&bytes);
        let columns: Vec<ArrayRef> = vec![
            Arc::new(Int64Array::from(vec![10, 20])),
            Arc::new(geometry.finish()),
        ];
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("geometry", DataType::Binary, true),
        ]));
        let props = WriterProperties::builder()
            .set_compression(Compression::SNAPPY)
            .build();
        let mut writer = ArrowWriter::try_new(File::create(&input)?, schema.clone(), Some(props))?;
        writer.write(&RecordBatch::try_new(schema, columns)?)?;
        writer.close()?;

        let mut command = Command::new(env!("CARGO_BIN_EXE_co-geoparquet"));
        command
            .env_clear()
            .env("PATH", "")
            .arg("build")
            .arg(&input)
            .arg(&parquet)
            .args(["--row-group-size", "1", "--lod-column"]);
        if kind != "Point" {
            command.arg("--vertex-err");
        }
        let built = command.output()?;
        assert!(
            built.status.success(),
            "{}",
            String::from_utf8_lossy(&built.stderr)
        );

        let file = SerializedFileReader::new(File::open(&parquet)?)?;
        assert_eq!(file.metadata().num_row_groups(), 2);
        assert_eq!(file.metadata().file_metadata().num_rows(), 2);
        let mut sidecar = GzDecoder::new(File::open(manifest)?);
        let mut prefix = [0; 12];
        sidecar.read_exact(&mut prefix)?;
        assert_eq!(&prefix[..8], b"GPQM3\0\0\0");
        let size = u32::from_le_bytes(prefix[8..].try_into()?);
        let mut header = vec![0; size as usize];
        sidecar.read_exact(&mut header)?;
        let header: Value = serde_json::from_slice(&header)?;
        assert_eq!(header["geometry_types"][0], kind);
        assert_eq!(header["attributes"][0]["name"], "id");
        let footer =
            base64::engine::general_purpose::STANDARD.decode(header["footer"].as_str().unwrap())?;
        let footer = ParquetMetaDataReader::decode_metadata(&footer)?;
        assert_eq!(footer.num_row_groups(), 2);
        let columns = footer
            .file_metadata()
            .schema()
            .get_fields()
            .iter()
            .map(|f| f.name())
            .collect::<Vec<_>>();
        if kind == "Point" {
            assert_eq!(columns, ["id", "geometry"]);
        } else {
            assert_eq!(columns, ["id", "vertex_err", "geometry"]);
        }
    }
    Ok(())
}
