use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::Path;

use tempfile::{NamedTempFile, TempPath};

pub(in crate::native) const FAN_IN: usize = 16;
const RUN_ROWS: usize = 1 << 20;
const BUFFER_BYTES: usize = 256 << 10;

pub(in crate::native) struct Run<const N: usize>(TempPath);

impl<const N: usize> Run<N> {
    pub fn reader(&self) -> io::Result<Rows<N>> {
        Ok(Rows(BufReader::with_capacity(
            BUFFER_BYTES,
            File::open(&self.0)?,
        )))
    }
}

pub(in crate::native) struct RunWriter<const N: usize> {
    file: BufWriter<File>,
    path: TempPath,
}

impl<const N: usize> RunWriter<N> {
    pub fn new(dir: &Path) -> io::Result<Self> {
        let (file, path) = NamedTempFile::new_in(dir)?.into_parts();
        Ok(Self {
            file: BufWriter::with_capacity(BUFFER_BYTES, file),
            path,
        })
    }

    pub fn push(&mut self, row: [u64; N]) -> io::Result<()> {
        for value in row {
            self.file.write_all(&value.to_le_bytes())?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<Run<N>> {
        self.file.flush()?;
        Ok(Run(self.path))
    }
}

pub(in crate::native) struct Rows<const N: usize>(BufReader<File>);

impl<const N: usize> Rows<N> {
    pub fn next(&mut self) -> io::Result<Option<[u64; N]>> {
        if self.0.fill_buf()?.is_empty() {
            return Ok(None);
        }
        let mut row = [0; N];
        for value in &mut row {
            let mut bytes = [0; 8];
            self.0.read_exact(&mut bytes)?;
            *value = u64::from_le_bytes(bytes);
        }
        Ok(Some(row))
    }
}

pub(in crate::native) struct Sorter<'a, const N: usize> {
    dir: &'a Path,
    buffer: Vec<[u64; N]>,
    runs: Vec<Run<N>>,
}

impl<'a, const N: usize> Sorter<'a, N> {
    pub fn new(dir: &'a Path) -> Self {
        Self {
            dir,
            buffer: Vec::new(),
            runs: Vec::new(),
        }
    }

    pub fn push(&mut self, row: [u64; N]) -> io::Result<()> {
        self.buffer.push(row);
        if self.buffer.len() == RUN_ROWS {
            self.flush()?;
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<Run<N>> {
        self.flush()?;
        while self.runs.len() > 1 {
            let mut next = Vec::new();
            let mut runs = self.runs.into_iter();
            loop {
                let group = runs.by_ref().take(FAN_IN).collect::<Vec<_>>();
                if group.is_empty() {
                    break;
                }
                next.push(if group.len() == 1 {
                    group.into_iter().next().unwrap()
                } else {
                    merge(self.dir, &group)?
                });
            }
            self.runs = next;
        }
        self.runs
            .pop()
            .map_or_else(|| RunWriter::new(self.dir)?.finish(), Ok)
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        self.buffer.sort_unstable();
        let mut writer = RunWriter::new(self.dir)?;
        for row in self.buffer.drain(..) {
            writer.push(row)?;
        }
        self.runs.push(writer.finish()?);
        Ok(())
    }
}

fn merge<const N: usize>(dir: &Path, runs: &[Run<N>]) -> io::Result<Run<N>> {
    let mut readers = runs
        .iter()
        .map(Run::reader)
        .collect::<io::Result<Vec<_>>>()?;
    let mut heap = BinaryHeap::new();
    for (index, reader) in readers.iter_mut().enumerate() {
        if let Some(row) = reader.next()? {
            heap.push(Reverse((row, index)));
        }
    }
    let mut output = RunWriter::new(dir)?;
    while let Some(Reverse((row, index))) = heap.pop() {
        output.push(row)?;
        if let Some(next) = readers[index].next()? {
            heap.push(Reverse((next, index)));
        }
    }
    output.finish()
}
