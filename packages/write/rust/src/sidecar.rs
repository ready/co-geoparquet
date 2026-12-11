use std::io::{self, Write};

use flate2::write::GzEncoder;
use flate2::{Compression, GzBuilder};

const MAGIC: &[u8; 8] = b"GPQM3\0\0\0";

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

fn write_size(output: &mut impl Write, size: usize) -> io::Result<()> {
    let size = u32::try_from(size).map_err(|_| invalid_data("manifest block exceeds uint32"))?;
    output.write_all(&size.to_le_bytes())
}

fn invalid_data(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::encode_deltas;

    #[test]
    fn encodes_signed_deltas_and_multibyte_varints() {
        let mut bytes = Vec::new();
        encode_deltas(&[0, 1, 0, 64, -1], &mut bytes);
        assert_eq!(bytes, [0, 2, 1, 0x80, 1, 0x81, 1]);
    }
}
