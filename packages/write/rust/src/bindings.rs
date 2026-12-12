use std::collections::HashMap;
use std::io;
use std::num::NonZeroUsize;
use std::path::PathBuf;

use arrow_array::types::{ArrowPrimitiveType, Int64Type, UInt8Type};
use arrow_array::{Array, PrimitiveArray};
use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyAnyMethods;
use pyo3_arrow::{PyArray, PyTable};

use clap::Parser;

use crate::native::{self, BuildOptions};
use crate::output_file::OutputFile;
use crate::parquet_file::{CODEC, GeometryEncoding, ParquetArtifactWriter, WriteError};
use crate::row_groups::GroupBoundaries;
use crate::sidecar::ManifestWriter;
use crate::{geo_metadata, inspect};

#[pyclass(module = "co_geoparquet._writer")]
struct RowGroupBoundaries(GroupBoundaries);

#[pymethods]
impl RowGroupBoundaries {
    #[new]
    fn new(max_rows: NonZeroUsize, target_bytes: Option<i64>) -> Self {
        Self(GroupBoundaries::new(max_rows, target_bytes))
    }

    fn push(
        &mut self,
        py: Python<'_>,
        levels: PyArray,
        byte_sizes: Option<PyArray>,
    ) -> PyResult<Vec<usize>> {
        let levels = primitive_values::<UInt8Type>(&levels)?;
        let byte_sizes = byte_sizes
            .as_ref()
            .map(primitive_values::<Int64Type>)
            .transpose()?;
        py.detach(|| self.0.push(levels, byte_sizes))
            .map_err(|error| PyValueError::new_err(error.to_string()))
    }

    fn reset(&mut self) {
        self.0.reset();
    }
}

fn primitive_values<T: ArrowPrimitiveType>(array: &PyArray) -> PyResult<&[T::Native]> {
    array
        .array()
        .as_any()
        .downcast_ref::<PrimitiveArray<T>>()
        .filter(|array| array.null_count() == 0)
        .map(|array| array.values().as_ref())
        .ok_or_else(|| PyValueError::new_err(format!("expected a non-null {} array", T::DATA_TYPE)))
}

#[pyfunction]
fn write_parquet(
    py: Python<'_>,
    path: PathBuf,
    encoding: &str,
    groups: &Bound<'_, PyAny>,
) -> PyResult<()> {
    let encoding = match encoding {
        "geoarrow" => GeometryEncoding::GeoArrow,
        "wkb" => GeometryEncoding::Wkb,
        _ => return Err(PyValueError::new_err("expected geoarrow or wkb encoding")),
    };
    let mut writer = None;
    for group in groups.try_iter()? {
        let (batches, schema) = group?.extract::<PyTable>()?.into_inner();
        py.detach(|| {
            let writer = match &mut writer {
                Some(writer) => writer,
                None => writer.insert(ParquetArtifactWriter::new(&path, schema.clone(), encoding)?),
            };
            writer.write_group(&batches)
        })
        .map_err(parquet_error)?;
    }

    let writer = writer
        .ok_or_else(|| PyValueError::new_err("no rows to write: the input stream was empty"))?;
    py.detach(|| writer.finish()).map_err(parquet_error)
}

#[pyfunction]
fn write_manifest(
    py: Python<'_>,
    path: PathBuf,
    header: &[u8],
    field_count: usize,
    layers: &Bound<'_, PyAny>,
) -> PyResult<u64> {
    let (output, mut writer) = py.detach(|| -> io::Result<_> {
        let output = OutputFile::new(&path)?;
        let writer = ManifestWriter::new(output.reopen()?, header, field_count)?;
        Ok((output, writer))
    })?;

    for layer in layers.try_iter()? {
        let arrays = layer?.extract::<Vec<PyArray>>()?;
        let values = arrays
            .iter()
            .map(primitive_values::<Int64Type>)
            .collect::<PyResult<Vec<_>>>()?;
        py.detach(|| writer.write_layer(&values))?;
    }

    py.detach(|| {
        writer.finish()?;
        output.publish()
    })
    .map_err(Into::into)
}

/// Parses `--flag value` options exactly as the Rust CLI's `build` does, so the Python
/// wrapper and the binary accept the same options with the same defaults.
#[derive(Parser)]
#[command(no_binary_name = true)]
struct NativeBuildArgs {
    #[command(flatten)]
    options: BuildOptions,
}

/// Runs the native Rust build. Returns `(rows, row_groups, levels)`.
#[pyfunction]
#[pyo3(signature = (source, parquet, manifest, args = Vec::new()))]
fn native_build(
    py: Python<'_>,
    source: PathBuf,
    parquet: PathBuf,
    manifest: PathBuf,
    args: Vec<String>,
) -> PyResult<(usize, usize, usize)> {
    let NativeBuildArgs { options } = NativeBuildArgs::try_parse_from(args)
        .map_err(|error| PyValueError::new_err(error.render().to_string()))?;
    let result = py
        .detach(|| native::build(&source, &parquet, &manifest, &options))
        .map_err(|error| PyRuntimeError::new_err(format!("{error:#}")))?;
    Ok((result.rows, result.row_groups, result.levels))
}

/// `co-geoparquet inspect`'s summary of the manifest at `path`.
#[pyfunction]
#[pyo3(signature = (path, rows = 8))]
fn inspect_manifest(py: Python<'_>, path: PathBuf, rows: usize) -> PyResult<String> {
    py.detach(|| inspect::inspect(&path, rows))
        .map_err(|error| PyValueError::new_err(format!("{error:#}")))
}

/// Adds (or replaces) the supplied-footer keys in the manifest beside `parquet`. Returns
/// the new header as JSON. See `native::embed_footer`.
#[pyfunction]
fn embed_footer(py: Python<'_>, parquet: PathBuf, manifest: PathBuf) -> PyResult<String> {
    let header = py
        .detach(|| native::embed_footer(&parquet, &manifest))
        .map_err(|error| PyValueError::new_err(format!("{error:#}")))?;
    Ok(header.to_string())
}

/// The output's `geo` metadata as JSON: the source's (`source_geo`, JSON or `None`) with
/// only the writer-owned fields replaced. See `geo_metadata::output_geo`.
#[pyfunction]
#[pyo3(signature = (source_geo, source_column, encoding, geometry_types, bbox = None))]
fn output_geo_metadata(
    source_geo: Option<&str>,
    source_column: &str,
    encoding: &str,
    geometry_types: Vec<String>,
    bbox: Option<[f64; 4]>,
) -> PyResult<String> {
    let source = source_geo
        .map(serde_json::from_str)
        .transpose()
        .map_err(|error| PyValueError::new_err(format!("source geo metadata: {error}")))?
        .unwrap_or_default();
    let types: Vec<&str> = geometry_types.iter().map(String::as_str).collect();
    let geo = geo_metadata::output_geo(&source, source_column, encoding, &types, bbox);
    Ok(geo.to_string())
}

/// The source file metadata the output keeps, as `{key: value}` strings.
#[pyfunction]
fn carried_metadata(source: HashMap<String, String>) -> HashMap<String, String> {
    geo_metadata::carried_metadata(&source)
}

fn parquet_error(error: WriteError) -> PyErr {
    match error {
        WriteError::Io(error) => error.into(),
        WriteError::Parquet(error) => PyRuntimeError::new_err(error.to_string()),
        error => PyValueError::new_err(error.to_string()),
    }
}

#[pymodule]
fn _writer(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add("PARQUET_CODEC", CODEC)?;
    module.add_class::<RowGroupBoundaries>()?;
    module.add_function(wrap_pyfunction!(write_parquet, module)?)?;
    module.add_function(wrap_pyfunction!(write_manifest, module)?)?;
    module.add_function(wrap_pyfunction!(native_build, module)?)?;
    module.add_function(wrap_pyfunction!(output_geo_metadata, module)?)?;
    module.add_function(wrap_pyfunction!(carried_metadata, module)?)?;
    module.add_function(wrap_pyfunction!(inspect_manifest, module)?)?;
    module.add_function(wrap_pyfunction!(embed_footer, module)?)?;
    Ok(())
}
