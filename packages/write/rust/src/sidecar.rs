use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::{Compression, GzBuilder};

use crate::output_file::OutputFile;

pub const MAGIC: &[u8; 8] = b"GPQM3\0\0\0";

/// A `.gpqm` manifest as stored: its JSON header bytes and the layer stream after them,
/// still encoded. `layers()` decodes the stream; `write` puts the two back verbatim.
pub struct RawManifest {
    pub header: Vec<u8>,
    pub layers: Vec<u8>,
}

/// One layer: `hilbert_start` (row groups + 1, the last a sentinel), then one array per
/// header `fields` name, in that order.
pub struct Layer {
    pub hilbert_start: Vec<i64>,
    pub fields: Vec<Vec<i64>>,
}

impl RawManifest {
    pub fn read(path: &Path) -> io::Result<Self> {
        let mut raw = Vec::new();
        GzDecoder::new(File::open(path)?).read_to_end(&mut raw)?;
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if raw.len() < 12 || &raw[..8] != MAGIC {
            return Err(invalid_data(&format!("{name} is not a gpqm manifest")));
        }
        let length = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
        let layers = raw
            .get(12 + length..)
            .ok_or_else(|| invalid_data(&format!("{name}: header runs past the end")))?
            .to_vec();
        raw.truncate(12 + length);
        Ok(Self {
            header: raw.split_off(12),
            layers,
        })
    }

    /// Writes the manifest gzipped the way `ManifestWriter` does (best compression, no
    /// MTIME, no FNAME), through a temporary file, so the same content gives the same
    /// bytes and a reader never sees half a file.
    pub fn write(&self, path: &Path) -> io::Result<()> {
        let output = OutputFile::new(path)?;
        let mut writer = ManifestWriter::new(output.reopen()?, &self.header, 0)?;
        writer.gzip.write_all(&self.layers)?;
        writer.finish()?;
        output.publish().map(drop)
    }

    /// Decodes the layer stream, given how many field arrays each layer carries (the
    /// length of the header's `fields`).
    pub fn layers(&self, field_count: usize) -> io::Result<Vec<Layer>> {
        let mut input = &self.layers[..];
        let mut layers = Vec::new();
        while !input.is_empty() {
            let rows = read_size(&mut input)?;
            let mut arrays = Vec::with_capacity(field_count + 1);
            for count in std::iter::once(rows + 1).chain(std::iter::repeat_n(rows, field_count)) {
                let length = read_size(&mut input)?;
                let block = input
                    .get(..length)
                    .ok_or_else(|| invalid_data("manifest layer runs past the end"))?;
                arrays.push(decode_deltas(block, count)?);
                input = &input[length..];
            }
            let hilbert_start = arrays.remove(0);
            layers.push(Layer {
                hilbert_start,
                fields: arrays,
            });
        }
        Ok(layers)
    }
}

pub struct ManifestWriter<W: Write> {
    gzip: GzEncoder<W>,
    field_count: usize,
    encoded: Vec<u8>,
}

impl<W: Write> ManifestWriter<W> {
    pub fn new(output: W, header: &[u8], field_count: usize) -> io::Result<Self> {
        let mut gzip = GzBuilder::new().mtime(0).write(output, Compression::best());
        gzip.write_all(MAGIC)?;
        write_size(&mut gzip, header.len())?;
        gzip.write_all(header)?;
        Ok(Self {
            gzip,
            field_count,
            encoded: Vec::new(),
        })
    }

    pub fn write_layer(&mut self, arrays: &[&[i64]]) -> io::Result<()> {
        let [hilbert, fields @ ..] = arrays else {
            return Err(invalid_data("manifest layer has no Hilbert array"));
        };
        let rows = hilbert
            .len()
            .checked_sub(1)
            .ok_or_else(|| invalid_data("manifest layer lacks a Hilbert sentinel"))?;
        if fields.len() != self.field_count || fields.iter().any(|field| field.len() != rows) {
            return Err(invalid_data(
                "manifest layer fields have inconsistent lengths",
            ));
        }

        write_size(&mut self.gzip, rows)?;
        for values in arrays {
            self.encoded.clear();
            encode_deltas(values, &mut self.encoded);
            write_size(&mut self.gzip, self.encoded.len())?;
            self.gzip.write_all(&self.encoded)?;
        }
        Ok(())
    }

    pub fn finish(self) -> io::Result<W> {
        self.gzip.finish()
    }
}

fn encode_deltas(values: &[i64], encoded: &mut Vec<u8>) {
    let mut previous = 0;
    for value in values.iter().copied() {
        let delta = value.wrapping_sub(previous);
        previous = value;
        let mut zigzag = ((delta << 1) ^ (delta >> 63)) as u64;
        while zigzag >= 0x80 {
            encoded.push((zigzag as u8) | 0x80);
            zigzag >>= 7;
        }
        encoded.push(zigzag as u8);
    }
}

fn decode_deltas(mut block: &[u8], count: usize) -> io::Result<Vec<i64>> {
    let mut values = Vec::with_capacity(count);
    let mut previous = 0i64;
    for _ in 0..count {
        let mut zigzag = 0u64;
        let mut shift = 0;
        loop {
            let (&byte, rest) = block
                .split_first()
                .ok_or_else(|| invalid_data("manifest varint runs past its block"))?;
            block = rest;
            if shift < 64 {
                zigzag |= u64::from(byte & 0x7f) << shift;
            }
            if byte & 0x80 == 0 {
                break;
            }
            shift += 7;
        }
        let delta = (zigzag >> 1) as i64 ^ -((zigzag & 1) as i64);
        previous = previous.wrapping_add(delta);
        values.push(previous);
    }
    Ok(values)
}

fn read_size(input: &mut &[u8]) -> io::Result<usize> {
    let (size, rest) = input
        .split_first_chunk::<4>()
        .ok_or_else(|| invalid_data("manifest ends inside a block length"))?;
    *input = rest;
    Ok(u32::from_le_bytes(*size) as usize)
}

fn write_size(output: &mut impl Write, size: usize) -> io::Result<()> {
    let size = u32::try_from(size).map_err(|_| invalid_data("manifest block exceeds uint32"))?;
    output.write_all(&size.to_le_bytes())
}

fn invalid_data(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::{ManifestWriter, RawManifest, decode_deltas, encode_deltas};

    #[test]
    fn encodes_signed_deltas_and_multibyte_varints() {
        let mut bytes = Vec::new();
        encode_deltas(&[0, 1, 0, 64, -1], &mut bytes);
        assert_eq!(bytes, [0, 2, 1, 0x80, 1, 0x81, 1]);
        assert_eq!(decode_deltas(&bytes, 5).unwrap(), [0, 1, 0, 64, -1]);
    }

    #[test]
    fn decodes_extreme_values() {
        let values = [i64::MIN, i64::MAX, 0, -1, i64::MAX];
        let mut bytes = Vec::new();
        encode_deltas(&values, &mut bytes);
        assert_eq!(decode_deltas(&bytes, values.len()).unwrap(), values);
    }

    #[test]
    fn reads_back_what_it_writes_and_rewrites_identical_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.gpqm");
        let file = std::fs::File::create(&path).unwrap();
        let mut writer = ManifestWriter::new(file, br#"{"fields":["a"]}"#, 1).unwrap();
        writer.write_layer(&[&[5, 9, 12], &[3, -4]]).unwrap();
        writer.write_layer(&[&[100, 101], &[7]]).unwrap();
        writer.finish().unwrap();
        let written = std::fs::read(&path).unwrap();

        let manifest = RawManifest::read(&path).unwrap();
        assert_eq!(manifest.header, br#"{"fields":["a"]}"#);
        let layers = manifest.layers(1).unwrap();
        assert_eq!(layers.len(), 2);
        assert_eq!(layers[0].hilbert_start, [5, 9, 12]);
        assert_eq!(layers[0].fields, [vec![3, -4]]);
        assert_eq!(layers[1].hilbert_start, [100, 101]);
        assert_eq!(layers[1].fields, [vec![7]]);

        manifest.write(&path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), written);
    }
}
