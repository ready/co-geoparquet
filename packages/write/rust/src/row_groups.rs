use std::num::NonZeroUsize;

use thiserror::Error;

#[derive(Debug, Error)]
#[error("a byte budget requires one byte size per level entry")]
pub struct InvalidByteSizes;

pub struct GroupBoundaries {
    max_rows: NonZeroUsize,
    target_bytes: Option<i64>,
    rows: usize,
    bytes: i64,
    level: u8,
}

impl GroupBoundaries {
    pub fn new(max_rows: NonZeroUsize, target_bytes: Option<i64>) -> Self {
        Self {
            max_rows,
            target_bytes,
            rows: 0,
            bytes: 0,
            level: 0,
        }
    }

    /// Offsets within this batch that close a group, including zero when a new
    /// level begins before the buffered rows have reached either size limit.
    pub fn push(
        &mut self,
        levels: &[u8],
        byte_sizes: Option<&[i64]>,
    ) -> Result<Vec<usize>, InvalidByteSizes> {
        if self.target_bytes.is_some() != byte_sizes.is_some()
            || byte_sizes.is_some_and(|sizes| sizes.len() != levels.len())
        {
            return Err(InvalidByteSizes);
        }
        let mut boundaries = Vec::new();
        for (index, &level) in levels.iter().enumerate() {
            if self.rows != 0 && level != self.level {
                boundaries.push(index);
                self.reset();
            }
            self.level = level;
            self.rows += 1;
            if let Some(byte_sizes) = byte_sizes {
                self.bytes = self.bytes.saturating_add(byte_sizes[index]);
            }
            if self.rows == self.max_rows.get()
                || self.target_bytes.is_some_and(|limit| self.bytes >= limit)
            {
                boundaries.push(index + 1);
                self.reset();
            }
        }
        Ok(boundaries)
    }

    pub fn reset(&mut self) {
        self.rows = 0;
        self.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::GroupBoundaries;

    #[test]
    fn retains_budgets_across_batches_and_cuts_at_level_changes() {
        let mut boundaries = GroupBoundaries::new(3.try_into().unwrap(), Some(50));
        assert!(
            boundaries
                .push(&[0, 0], Some(&[16, 16]))
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            boundaries
                .push(&[1, 1, 1, 1, 2], Some(&[16, 40, 16, 16, 16]))
                .unwrap(),
            [0, 2, 4]
        );
        assert_eq!(boundaries.push(&[2, 2], Some(&[16, 16])).unwrap(), [2]);
    }
}
