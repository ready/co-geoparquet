//! `inspect`: a readable summary of a `.gpqm` manifest. The text is for people; nothing
//! parses it.

use std::fmt::Write as _;
use std::path::Path;

use anyhow::{Context, Result};
use base64::Engine;
use serde_json::Value;

use crate::sidecar::{Layer, RawManifest};

/// The summary of the manifest at `path`, showing at most `rows` row groups per layer
/// (plus the last one).
pub fn inspect(path: &Path, rows: usize) -> Result<String> {
    let disk = std::fs::metadata(path)
        .with_context(|| format!("manifest file not found: {}", path.display()))?
        .len();
    let raw = RawManifest::read(path)?;
    let header: serde_json::Map<String, Value> =
        serde_json::from_slice(&raw.header).context("manifest header is not a JSON object")?;
    let fields: Vec<&str> = header
        .get("fields")
        .and_then(Value::as_array)
        .context("manifest header has no `fields`")?
        .iter()
        .map(|f| f.as_str().context("`fields` holds a non-string"))
        .collect::<Result<_>>()?;
    let layers = raw.layers(fields.len())?;
    let field = |layer: &'_ Layer, name: &str| -> Option<Vec<i64>> {
        let i = fields.iter().position(|f| *f == name)?;
        Some(layer.fields[i].clone())
    };
    let encoding = header
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("geoarrow");

    let mut row_counts = Vec::new();
    for layer in &layers {
        row_counts.push(field(layer, "row_count").context("manifest has no `row_count`")?);
    }
    let total_rows: i64 = row_counts.iter().flatten().sum();
    let total_groups: usize = row_counts.iter().map(Vec::len).sum();

    let mut out = String::new();
    writeln!(out, "file          {}", path.display())?;
    writeln!(out, "format        GPQM3 (delta+varint)")?;
    writeln!(out, "on disk       {} B gzipped", thousands(disk as i64))?;
    writeln!(out, "layers        {}", layers.len())?;
    writeln!(out, "row groups    {}", thousands(total_groups as i64))?;
    writeln!(out, "total rows    {}", thousands(total_rows))?;
    writeln!(out, "encoding      {encoding}")?;
    writeln!(out)?;

    writeln!(out, "header:")?;
    for (key, value) in &header {
        writeln!(out, "  {key:<18} {}", header_value(key, value))?;
    }
    writeln!(out)?;

    for (li, (layer, counts)) in layers.iter().zip(&row_counts).enumerate() {
        let n = counts.len();
        let starts = field(layer, "row_start").context("manifest has no `row_start`")?;
        let offsets = field(layer, "byte_offset_geom").context("no `byte_offset_geom`")?;
        let lengths = field(layer, "byte_length_geom").context("no `byte_length_geom`")?;
        let values = field(layer, "num_values");
        let verr = field(layer, "byte_length_verr");
        let mut extras = Vec::new();
        if values.is_some() {
            extras.push("num_values");
        }
        if fields.contains(&"max_extent") {
            extras.push("dilated-extent");
        }
        if verr.is_some() {
            extras.push("vertex-err");
        }
        let extras = if extras.is_empty() {
            String::new()
        } else {
            format!(", {}", extras.join("/"))
        };
        let (first, end) = match (starts.first(), starts.last(), counts.last()) {
            (Some(&first), Some(&last), Some(&count)) => (first, last + count),
            _ => (0, 0),
        };
        writeln!(
            out,
            "-- layer L{li}: {n} row groups, {} rows (rows {}..{}, {encoding}{extras})",
            thousands(counts.iter().sum()),
            thousands(first),
            thousands(end)
        )?;
        let mut show: Vec<usize> = (0..rows.min(n)).collect();
        if n > rows {
            show.push(n - 1);
        }
        let mut previous: Option<usize> = None;
        for i in show {
            if let Some(p) = previous.filter(|&p| i != p + 1) {
                writeln!(out, "   ...  ({} row groups omitted)", i - p - 1)?;
            }
            let (offset, length) = (offsets[i], lengths[i]);
            let values = values
                .as_ref()
                .map(|v| format!("  values {:>8}", thousands(v[i])))
                .unwrap_or_default();
            // The range it addresses: the vertex_err chunk ends where the geometry begins.
            let verr = verr
                .as_ref()
                .map(|v| format!("  verr {}+{}", thousands(offset - v[i]), thousands(v[i])))
                .unwrap_or_default();
            writeln!(
                out,
                "   rg {i:>5}  hilbert_start {:>20}  row_start {:>10}  rows {:>8}  geom {}+{}{values}{verr}",
                thousands(layer.hilbert_start[i]),
                thousands(starts[i]),
                thousands(counts[i]),
                thousands(offset),
                thousands(length),
            )?;
            previous = Some(i);
        }
        writeln!(
            out,
            "   end        hilbert_start {:>20}  <- sentinel",
            thousands(*layer.hilbert_start.last().unwrap_or(&0))
        )?;
        writeln!(out)?;
    }
    Ok(out)
}

/// A header value on one line. Two are summarised: `parquet_schema`, a list of thrift
/// schema elements, to its leaf columns; and `footer`, kilobytes of base64, to its size.
fn header_value(key: &str, value: &Value) -> String {
    match (key, value) {
        ("parquet_schema", Value::Array(elements)) => {
            let leaves: Vec<String> = elements
                .iter()
                .filter_map(|e| {
                    let kind = e.get("type")?.as_str()?;
                    let name = e.get("name").and_then(Value::as_str).unwrap_or("");
                    Some(format!("{name} {kind}"))
                })
                .collect();
            format!("{} elements, leaves: {}", elements.len(), leaves.join(", "))
        }
        ("footer", Value::String(text)) => {
            match base64::engine::general_purpose::STANDARD.decode(text) {
                Ok(bytes) => format!(
                    "{} B trimmed Parquet footer (base64)",
                    thousands(bytes.len() as i64)
                ),
                Err(_) => "invalid base64".to_owned(),
            }
        }
        (_, Value::String(text)) => text.clone(),
        _ => value.to_string(),
    }
}

/// `n` with `,` between each group of three digits, like Python's `{:,}`.
pub fn thousands(n: i64) -> String {
    let digits = n.unsigned_abs().to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3 + 1);
    if n < 0 {
        out.push('-');
    }
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::thousands;

    #[test]
    fn groups_digits_by_three() {
        assert_eq!(thousands(0), "0");
        assert_eq!(thousands(999), "999");
        assert_eq!(thousands(1000), "1,000");
        assert_eq!(thousands(-1234567), "-1,234,567");
        assert_eq!(thousands(i64::MIN), "-9,223,372,036,854,775,808");
    }
}
