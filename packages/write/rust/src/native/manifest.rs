use std::collections::HashSet;
use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, ensure};
use base64::Engine;
use parquet::basic::{ConvertedType, LogicalType};
use parquet::file::metadata::{
    FileMetaData, ParquetMetaData, ParquetMetaDataWriter, RowGroupMetaData,
};
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::schema::types::{SchemaDescriptor, Type};
use serde_json::{Value, json};

use crate::{output_file::OutputFile, sidecar::ManifestWriter};

use super::spatial::NULL_LEVEL;

pub(super) struct Group {
    pub level: u8,
    pub hilbert_start: i64,
    pub hilbert_end: i64,
    pub start: usize,
    pub rows: usize,
    pub extent: i64,
}

pub(super) fn write(
    path: &Path,
    parquet: &Path,
    mut header: Value,
    groups: &[Group],
    attributes: &[String],
    extent: bool,
    vertex_err: bool,
) -> Result<usize> {
    let file = File::open(parquet)?;
    let length = file.metadata()?.len();
    let reader = SerializedFileReader::new(file)?;
    let metadata = reader.metadata();
    ensure!(
        groups.len() == metadata.num_row_groups(),
        "Parquet row groups disagree with the manifest"
    );

    let schema = metadata.file_metadata().schema_descr();
    let positions = |name: &str| -> Vec<usize> {
        schema
            .columns()
            .iter()
            .enumerate()
            .filter_map(|(i, c)| (c.path().parts()[0] == name).then_some(i))
            .collect()
    };
    let geometry = positions("geometry");
    ensure!(
        (1..=2).contains(&geometry.len()),
        "missing or inconsistent geometry leaves"
    );
    let verr = if vertex_err {
        positions("vertex_err")
    } else {
        Vec::new()
    };
    ensure!(
        !vertex_err || verr.len() == 1,
        "vertex_err must have one leaf"
    );
    let attributes = attributes
        .iter()
        .map(|name| {
            let positions = positions(name);
            ensure!(
                positions.len() == 1,
                "attribute {name:?} does not have exactly one physical leaf"
            );
            Ok((name, positions[0]))
        })
        .collect::<Result<Vec<_>>>()?;
    let mut keep = HashSet::from(["geometry"]);
    keep.extend(attributes.iter().map(|(name, _)| name.as_str()));
    if vertex_err {
        keep.insert("vertex_err");
    }

    let mut fields: Vec<String> = [
        "row_start",
        "row_count",
        "byte_offset_geom",
        "byte_length_geom",
        "num_values",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    if extent {
        fields.push("max_extent".into());
    }
    if vertex_err {
        fields.push("byte_length_verr".into());
    }
    for i in 0..attributes.len() {
        fields.push(format!("byte_offset_attr{i}"));
        fields.push(format!("byte_length_attr{i}"));
    }
    header["fields"] = json!(fields);
    header["parquet_bytes"] = json!(length);
    header["footer"] =
        json!(base64::engine::general_purpose::STANDARD.encode(trimmed_footer(metadata, &keep)?));
    header["parquet_schema"] = json!(subtree(schema, "geometry")?);
    if !attributes.is_empty() {
        header["attributes"] = Value::Array(
            attributes
                .iter()
                .map(|(name, _)| {
                    Ok(json!({"name": name, "parquet_schema": subtree(schema, name)?}))
                })
                .collect::<Result<Vec<_>>>()?,
        );
    }

    let output = OutputFile::new(path)?;
    let encoded = serde_json::to_vec(&header)?;
    let mut writer = ManifestWriter::new(output.reopen()?, &encoded, fields.len())?;
    let mut offset = 0;
    let mut levels = 0;
    for layer in groups.chunk_by(|a, b| a.level == b.level) {
        if layer[0].level == NULL_LEVEL {
            break;
        }
        let mut arrays = vec![Vec::with_capacity(layer.len() + 1); fields.len() + 1];
        for (i, g) in layer.iter().enumerate() {
            let rg = metadata.row_group(offset + i);
            ensure!(
                rg.num_rows() == g.rows as i64,
                "Parquet row count disagrees with the manifest"
            );
            let (geom_offset, geom_length, num_values) = geometry_span(rg, &geometry)?;
            arrays[0].push(g.hilbert_start);
            arrays[1].push(i64::try_from(g.start)?);
            arrays[2].push(i64::from(i32::try_from(g.rows)?));
            arrays[3].push(i64::try_from(geom_offset)?);
            arrays[4].push(i64::from(i32::try_from(geom_length)?));
            arrays[5].push(i64::from(i32::try_from(num_values)?));
            let mut field = 6;
            if extent {
                arrays[field].push(g.extent);
                field += 1;
            }
            if vertex_err {
                let (start, length) = rg.column(verr[0]).byte_range();
                ensure!(
                    start + length == geom_offset,
                    "vertex_err is not adjacent to the geometry"
                );
                arrays[field].push(i64::from(i32::try_from(length)?));
                field += 1;
            }
            for &(_, column) in &attributes {
                let (start, length) = rg.column(column).byte_range();
                arrays[field].push(i64::try_from(start)?);
                arrays[field + 1].push(i64::from(i32::try_from(length)?));
                field += 2;
            }
        }
        arrays[0].push(layer.last().unwrap().hilbert_end + 1);
        writer.write_layer(&arrays.iter().map(Vec::as_slice).collect::<Vec<_>>())?;
        offset += layer.len();
        levels += 1;
    }
    writer.finish()?;
    output.publish()?;
    Ok(levels)
}

fn geometry_span(rg: &RowGroupMetaData, leaves: &[usize]) -> Result<(u64, u64, i64)> {
    let first = rg.column(leaves[0]);
    let (offset, mut length) = first.byte_range();
    let count = first.num_values();
    for &index in &leaves[1..] {
        let column = rg.column(index);
        let (start, size) = column.byte_range();
        ensure!(
            offset + length == start && column.num_values() == count,
            "coordinate chunks must be adjacent and have the same value count"
        );
        length += size;
    }
    Ok((offset, length, count))
}

fn trimmed_footer(metadata: &ParquetMetaData, keep: &HashSet<&str>) -> Result<Vec<u8>> {
    let file = metadata.file_metadata();
    let root = file.schema();
    let fields = root
        .get_fields()
        .iter()
        .filter(|f| keep.contains(f.name()))
        .cloned()
        .collect();
    let root = Type::group_type_builder(root.name())
        .with_fields(fields)
        .build()?;
    let projected = Arc::new(SchemaDescriptor::new(Arc::new(root)));

    let leaves = file
        .schema_descr()
        .columns()
        .iter()
        .enumerate()
        .filter_map(|(i, c)| keep.contains(c.path().parts()[0].as_str()).then_some(i))
        .collect::<Vec<_>>();
    let key_values = file
        .key_value_metadata()
        .map(|entries| entries.iter().filter(|e| e.key == "geo").cloned().collect());
    let orders = file
        .column_orders()
        .map(|orders| leaves.iter().map(|&i| orders[i]).collect());
    let rows = metadata
        .row_groups()
        .iter()
        .map(|group| {
            let columns = leaves
                .iter()
                .map(|&i| {
                    group
                        .column(i)
                        .clone()
                        .into_builder()
                        .clear_statistics()
                        .clear_page_encoding_stats()
                        .set_bloom_filter_offset(None)
                        .set_bloom_filter_length(None)
                        .set_column_index_offset(None)
                        .set_column_index_length(None)
                        .set_offset_index_offset(None)
                        .set_offset_index_length(None)
                        .set_repetition_level_histogram(None)
                        .set_definition_level_histogram(None)
                        .set_unencoded_byte_array_data_bytes(None)
                        .build()
                })
                .collect::<std::result::Result<Vec<_>, _>>()?;
            RowGroupMetaData::builder(projected.clone())
                .set_column_metadata(columns)
                .set_num_rows(group.num_rows())
                .set_total_byte_size(group.total_byte_size())
                .build()
        })
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let file = FileMetaData::new(
        file.version(),
        file.num_rows(),
        file.created_by().map(str::to_owned),
        key_values,
        projected,
        orders,
    );
    let metadata = ParquetMetaData::new(file, rows);
    let mut output = Vec::new();
    ParquetMetaDataWriter::new(&mut output, &metadata).finish()?;
    output.truncate(output.len() - 8);
    Ok(output)
}

fn subtree(schema: &SchemaDescriptor, column: &str) -> Result<Vec<Value>> {
    let root = schema.root_schema();
    let child = root
        .get_fields()
        .iter()
        .find(|f| f.name() == column)
        .with_context(|| format!("no Parquet column {column:?}"))?;
    let mut elements = vec![json!({"name": root.name(), "num_children": 1})];
    node(child, &mut elements);
    Ok(elements)
}

fn node(column: &Type, elements: &mut Vec<Value>) {
    let info = column.get_basic_info();
    let mut data = json!({"name": column.name()});
    if info.has_repetition() {
        data["repetition_type"] = json!(format!("{:?}", info.repetition()));
    }
    if column.is_group() {
        data["num_children"] = json!(column.get_fields().len());
    } else {
        data["type"] = json!(format!("{:?}", column.get_physical_type()));
    }
    if info.converted_type() != ConvertedType::NONE {
        data["converted_type"] = json!(format!("{:?}", info.converted_type()));
    }
    if let Some(logical) = info.logical_type_ref() {
        data["logical_type"] = match logical {
            LogicalType::Integer(x) => {
                json!({"type": "INTEGER", "bitWidth": x.bit_width, "isSigned": x.is_signed})
            }
            LogicalType::Decimal(x) => {
                json!({"type": "DECIMAL", "scale": x.scale, "precision": x.precision})
            }
            LogicalType::Time(x) | LogicalType::Timestamp(x) => json!({
                "type": if matches!(logical, LogicalType::Time(_)) {"TIME"} else {"TIMESTAMP"},
                "unit": format!("{:?}", x.unit),
                "isAdjustedToUTC": x.is_adjusted_to_u_t_c,
            }),
            _ => json!({"type": format!("{logical:?}").to_ascii_uppercase()}),
        };
    }
    elements.push(data);
    if column.is_group() {
        for child in column.get_fields() {
            node(child, elements);
        }
    }
}
