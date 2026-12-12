use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::fs::File;
use std::io::{BufReader, BufWriter};
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result};
use arrow_array::{Array, Int64Array, RecordBatch, UInt8Array, UInt32Array, UInt64Array};
use arrow_ipc::{reader::StreamReader, writer::StreamWriter};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use arrow_select::{interleave::interleave, take::take_record_batch};
use tempfile::{NamedTempFile, TempPath};

use crate::native::spill::FAN_IN;

const INTERMEDIATE_BATCH_ROWS: usize = 8192;
pub(super) const KEY_COLUMNS: usize = 3;
pub(super) const EXTENT_COLUMN: usize = KEY_COLUMNS;
const SIZE_COLUMN: usize = EXTENT_COLUMN + 1;
pub(super) const CAP_COLUMN: usize = SIZE_COLUMN + 1;

pub(super) struct GeometryKeys {
    pub extent: Vec<i64>,
    pub bytes: Vec<i64>,
    pub caps: Vec<u8>,
}
pub(super) type Key = (u8, i64, u64);

pub(super) struct BatchSorter<'a> {
    dir: &'a Path,
    schema: SchemaRef,
    runs: Vec<TempPath>,
}

impl<'a> BatchSorter<'a> {
    pub fn new(dir: &'a Path, schema: &Schema, geometry: bool) -> Self {
        let keys = [
            ("__cogp_level", DataType::UInt8),
            ("__cogp_hilbert", DataType::Int64),
            ("__cogp_row", DataType::UInt64),
        ];
        let geometry_keys = [
            ("__cogp_extent", DataType::Int64),
            ("__cogp_size", DataType::Int64),
            ("__cogp_cap", DataType::UInt8),
        ];
        let fields = keys
            .into_iter()
            .chain(geometry.then_some(geometry_keys).into_iter().flatten())
            .map(|(name, ty)| Arc::new(Field::new(name, ty, false)))
            .chain(schema.fields().iter().cloned())
            .collect::<Vec<_>>();
        Self {
            dir,
            schema: Arc::new(Schema::new(fields)),
            runs: Vec::new(),
        }
    }

    pub fn push(
        &mut self,
        batch: RecordBatch,
        keys: &[Key],
        geometry: Option<GeometryKeys>,
    ) -> Result<()> {
        let mut order = (0..keys.len())
            .map(u32::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        order.sort_unstable_by_key(|&i| keys[i as usize]);
        let sorted = order.iter().map(|&i| keys[i as usize]);
        let mut columns: Vec<Arc<dyn Array>> = vec![
            Arc::new(sorted.clone().map(|key| key.0).collect::<UInt8Array>()),
            Arc::new(sorted.clone().map(|key| key.1).collect::<Int64Array>()),
            Arc::new(sorted.map(|key| key.2).collect::<UInt64Array>()),
        ];
        if let Some(GeometryKeys {
            extent,
            bytes,
            caps,
        }) = geometry
        {
            columns.push(Arc::new(
                order
                    .iter()
                    .map(|&i| extent[i as usize])
                    .collect::<Int64Array>(),
            ));
            columns.push(Arc::new(
                order
                    .iter()
                    .map(|&i| bytes[i as usize])
                    .collect::<Int64Array>(),
            ));
            columns.push(Arc::new(
                order
                    .iter()
                    .map(|&i| caps[i as usize])
                    .collect::<UInt8Array>(),
            ));
        }
        let input = take_record_batch(&batch, &UInt32Array::from(order))?;
        columns.extend(input.columns().iter().cloned());
        let sorted = RecordBatch::try_new(self.schema.clone(), columns)?;
        let (mut writer, path) = open_writer(self.dir, &self.schema)?;
        for start in (0..sorted.num_rows()).step_by(INTERMEDIATE_BATCH_ROWS) {
            writer.write(&sorted.slice(
                start,
                INTERMEDIATE_BATCH_ROWS.min(sorted.num_rows() - start),
            ))?;
        }
        writer.finish()?;
        self.runs.push(path);
        Ok(())
    }

    pub fn finish(mut self) -> Result<SortedBatches> {
        while self.runs.len() > FAN_IN {
            let mut next = Vec::new();
            let mut previous = self.runs.into_iter();
            loop {
                let group = previous.by_ref().take(FAN_IN).collect::<Vec<_>>();
                if group.is_empty() {
                    break;
                }
                if group.len() == 1 {
                    next.extend(group);
                    continue;
                }
                let mut sorted = SortedBatches::open(self.schema.clone(), group)?;
                let (mut writer, path) = open_writer(self.dir, &self.schema)?;
                while let Some(batch) = sorted.gather(INTERMEDIATE_BATCH_ROWS, false, None)? {
                    writer.write(&batch)?;
                }
                writer.finish()?;
                next.push(path);
            }
            self.runs = next;
        }
        SortedBatches::open(self.schema, self.runs)
    }
}

fn open_writer(dir: &Path, schema: &Schema) -> Result<(StreamWriter<BufWriter<File>>, TempPath)> {
    let (file, path) = NamedTempFile::new_in(dir)?.into_parts();
    Ok((StreamWriter::try_new_buffered(file, schema)?, path))
}

pub(super) struct SortedBatches {
    schema: SchemaRef,
    readers: Vec<Cursor>,
    queue: BinaryHeap<Reverse<(Key, usize)>>,
    _runs: Vec<TempPath>,
}

impl SortedBatches {
    fn open(schema: SchemaRef, runs: Vec<TempPath>) -> Result<Self> {
        let mut readers = Vec::new();
        let mut queue = BinaryHeap::new();
        for (index, path) in runs.iter().enumerate() {
            let mut cursor = Cursor::open(path)?;
            if let Some(key) = cursor.advance()? {
                queue.push(Reverse((key, index)));
            }
            readers.push(cursor);
        }
        Ok(Self {
            schema,
            readers,
            queue,
            _runs: runs,
        })
    }

    pub fn gather(
        &mut self,
        limit: usize,
        split_levels: bool,
        target_bytes: Option<i64>,
    ) -> Result<Option<RecordBatch>> {
        let Some(Reverse(((level, _, _), _))) = self.queue.peek().copied() else {
            return Ok(None);
        };
        let mut batches = Vec::new();
        let mut bytes = 0i64;
        let mut refs = Vec::with_capacity(limit);
        let mut slots = vec![None; self.readers.len()];
        while refs.len() < limit
            && let Some(&Reverse((key, run))) = self.queue.peek()
        {
            if split_levels && key.0 != level {
                break;
            }
            let reader = &mut self.readers[run];
            let batch = reader
                .batch
                .as_ref()
                .context("sorted batch cursor has no data")?;
            let slot = match slots[run] {
                Some((id, index)) if id == reader.batch_id => index,
                _ => {
                    let index = batches.len();
                    batches.push(batch.clone());
                    slots[run] = Some((reader.batch_id, index));
                    index
                }
            };
            refs.push((slot, reader.row));
            if target_bytes.is_some() {
                let sizes = batch
                    .column(SIZE_COLUMN)
                    .as_any()
                    .downcast_ref::<Int64Array>()
                    .unwrap();
                bytes = bytes.saturating_add(sizes.value(reader.row));
            }
            // Updating the root only sifts once, and only when another run wins.
            let mut first = self.queue.peek_mut().unwrap();
            if let Some(next) = reader.advance()? {
                *first = Reverse((next, run));
            } else {
                std::collections::binary_heap::PeekMut::pop(first);
            }
            if target_bytes.is_some_and(|limit| bytes >= limit) {
                break;
            }
        }
        let columns = (0..self.schema.fields().len())
            .map(|column| {
                let chunks = batches
                    .iter()
                    .map(|batch| batch.column(column).as_ref())
                    .collect::<Vec<_>>();
                interleave(&chunks, &refs)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Some(RecordBatch::try_new(self.schema.clone(), columns)?))
    }
}

struct Cursor {
    reader: StreamReader<BufReader<File>>,
    batch: Option<RecordBatch>,
    batch_id: usize,
    row: usize,
}

impl Cursor {
    fn open(path: &Path) -> Result<Self> {
        Ok(Self {
            reader: StreamReader::try_new_buffered(File::open(path)?, None)?,
            batch: None,
            batch_id: 0,
            row: 0,
        })
    }

    fn advance(&mut self) -> Result<Option<Key>> {
        self.row += 1;
        if self
            .batch
            .as_ref()
            .is_none_or(|batch| self.row >= batch.num_rows())
        {
            self.batch = self.reader.next().transpose()?;
            self.row = 0;
            self.batch_id += 1;
        }
        Ok(self.batch.as_ref().map(|batch| key(batch, self.row)))
    }
}

pub(super) fn key(batch: &RecordBatch, row: usize) -> Key {
    let level = batch
        .column(0)
        .as_any()
        .downcast_ref::<UInt8Array>()
        .unwrap();
    let hilbert = batch
        .column(1)
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    let ordinal = batch
        .column(2)
        .as_any()
        .downcast_ref::<UInt64Array>()
        .unwrap();
    (level.value(row), hilbert.value(row), ordinal.value(row))
}
