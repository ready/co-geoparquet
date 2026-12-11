use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use anyhow::Result;
use arrow_array::{ArrayRef, Int64Array, RecordBatch, builder::BinaryBuilder};
use arrow_schema::{DataType, Field, Schema};
use base64::Engine;
use flate2::read::GzDecoder;
use geo_types::{Geometry, LineString, MultiPolygon, Point, Polygon};
use parquet::arrow::{ArrowWriter, arrow_reader::ParquetRecordBatchReaderBuilder};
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
        write_source(&input, [Some(shape.clone()), Some(shape)])?;

        let mut command = build_command(&input, &parquet);
        command.args(["--row-group-size", "1", "--lod-column"]);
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
        let header = manifest_header(&manifest)?;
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

#[test]
fn streaming_points_preserve_rows_and_manifest_across_spill_runs() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let input = directory.path().join("points.parquet");
    let points = (0..156).map(|index| {
        let x = f64::from(index % 13) / 15.0;
        let y = f64::from(index % 9) / 17.0;
        (index % 11 != 0).then(|| Point::new(x, y).into())
    });
    write_source(&input, points)?;

    assert_stream_parity(&input, &directory, &["--encoding", "geoarrow"])?;
    assert_stream_parity(
        &input,
        &directory,
        &["--encoding", "wkb", "--targets", "12,56,101"],
    )?;
    Ok(())
}

#[test]
fn streaming_geometry_preserves_strokes_polygons_and_vertex_errors() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let lines = directory.path().join("lines.parquet");
    let paths = (0..160).map(|row| {
        let x = f64::from(row % 10) / 10.0;
        let y = f64::from(row / 10) / 10.0;
        let end = f64::from(row % 10 + 1) / 10.0;
        Some(LineString::from(vec![(x, y), ((x + end) / 2.0, y + 0.001), (end, y)]).into())
    });
    write_source(&lines, paths.chain([None]))?;
    assert_stream_parity(
        &lines,
        &directory,
        &[
            "--level-bytes",
            "640",
            "--target-bytes",
            "100",
            "--vertex-err",
        ],
    )?;

    let polygons = directory.path().join("polygons.parquet");
    let shapes = (0..160).map(|row| {
        let x = f64::from(row % 20) / 21.0;
        let y = f64::from(row / 20) / 10.0;
        let a = (x, y);
        let b = (x + 0.005, y);
        let c = (x + 0.005, y + f64::from(row + 1) / 3000.0);
        let polygon = Polygon::new(LineString::from(vec![a, b, c, a]), vec![]);
        Some(if row % 3 == 0 {
            MultiPolygon(vec![polygon]).into()
        } else {
            polygon.into()
        })
    });
    write_source(&polygons, shapes.chain([None]))?;
    assert_stream_parity(
        &polygons,
        &directory,
        &[
            "--encoding",
            "wkb",
            "--selector",
            "area-density",
            "--level-bytes",
            "640",
            "--target-bytes",
            "100",
            "--vertex-err",
        ],
    )?;
    Ok(())
}

fn assert_stream_parity(input: &Path, directory: &tempfile::TempDir, flags: &[&str]) -> Result<()> {
    let mut outputs = Vec::new();
    let mut headers = Vec::new();
    for streaming in [false, true] {
        let out = tempfile::tempdir_in(directory.path())?;
        let parquet = out.path().join("output.parquet");
        let mut command = build_command(input, &parquet);
        command.args(["--row-group-size", "5", "--batch-rows", "7", "--lod-column"]);
        command.args(flags);
        if streaming {
            command.arg("--stream");
        }
        let built = command.output()?;
        assert!(
            built.status.success(),
            "{}",
            String::from_utf8_lossy(&built.stderr)
        );
        headers.push(manifest_header(&parquet.with_extension("gpqm"))?);
        let reader = ParquetRecordBatchReaderBuilder::try_new(File::open(&parquet)?)?;
        outputs.push(
            reader
                .with_batch_size(7)
                .build()?
                .collect::<Result<Vec<_>, _>>()?,
        );
    }
    assert_eq!(outputs[0], outputs[1]);
    assert_eq!(headers[0], headers[1]);
    Ok(())
}

#[test]
fn adaptive_line_grid_counts_emitted_vertices_for_both_encodings() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let input = directory.path().join("network.parquet");
    let lines = (0..100).flat_map(|row| {
        let y = f64::from(row) / 100.0;
        [0.0, 0.5].map(move |x| Some(LineString::from(vec![(x, y), (x + 0.5, y)]).into()))
    });
    write_source(&input, lines.chain([None]))?;
    let mut headers = Vec::new();
    for encoding in ["geoarrow", "wkb"] {
        let parquet = directory.path().join(format!("{encoding}.parquet"));
        let output = build_command(&input, &parquet)
            .args([
                "--level-bytes",
                "640",
                "--oversize-span",
                "2147483647",
                "--row-group-size",
                "17",
                "--encoding",
                encoding,
            ])
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        headers.push(manifest_header(&parquet.with_extension("gpqm"))?);
    }
    let policy = &headers[0]["line_lod"];
    assert_eq!(policy, &headers[1]["line_lod"]);
    let cumulative = policy["cumulative_vertices"].as_array().unwrap();
    assert!(cumulative.len() > 2);
    let size = policy["vertex_grid"]["size"].as_u64().unwrap();
    assert!([16, 32, 64].contains(&size));
    let counts = policy["vertex_grid"]["counts"].as_array().unwrap();
    assert_eq!(counts.len(), cumulative.len());
    let mut total = 0;
    for (level, expected) in counts.iter().zip(cumulative) {
        let cells = level.as_array().unwrap();
        assert_eq!(cells.len(), (size * size) as usize);
        total += cells.iter().map(|cell| cell.as_u64().unwrap()).sum::<u64>();
        assert_eq!(Some(total), expected.as_u64());
    }
    assert_eq!(total, 400);

    let fixed = directory.path().join("fixed.parquet");
    let output = build_command(&input, &fixed)
        .args(["--level-bytes", "640", "--level-ratio", "4"])
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        manifest_header(&fixed.with_extension("gpqm"))?
            .get("line_lod")
            .is_none()
    );
    Ok(())
}

fn write_source(path: &Path, shapes: impl IntoIterator<Item = Option<Geometry>>) -> Result<()> {
    let mut geometry = BinaryBuilder::new();
    let mut bytes = Vec::new();
    let mut ids = Vec::new();
    for (i, shape) in shapes.into_iter().enumerate() {
        ids.push(i as i64);
        if let Some(shape) = shape {
            bytes.clear();
            wkb::writer::write_geometry(&mut bytes, &shape, &Default::default())?;
            geometry.append_value(&bytes);
        } else {
            geometry.append_null();
        }
    }
    let columns: Vec<ArrayRef> = vec![Arc::new(Int64Array::from(ids)), Arc::new(geometry.finish())];
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, true),
        Field::new("geometry", DataType::Binary, true),
    ]));
    let props = WriterProperties::builder()
        .set_compression(Compression::SNAPPY)
        .build();
    let mut writer = ArrowWriter::try_new(File::create(path)?, schema.clone(), Some(props))?;
    writer.write(&RecordBatch::try_new(schema, columns)?)?;
    writer.close()?;
    Ok(())
}

fn build_command(input: &Path, parquet: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_co-geoparquet"));
    command
        .env_clear()
        .env("PATH", "")
        .arg("build")
        .arg(input)
        .arg(parquet);
    command
}

fn manifest_header(path: &Path) -> Result<Value> {
    let mut sidecar = GzDecoder::new(File::open(path)?);
    let mut prefix = [0; 12];
    sidecar.read_exact(&mut prefix)?;
    assert_eq!(&prefix[..8], b"GPQM3\0\0\0");
    let size = u32::from_le_bytes(prefix[8..].try_into()?);
    let mut header = vec![0; size as usize];
    sidecar.read_exact(&mut header)?;
    Ok(serde_json::from_slice(&header)?)
}
