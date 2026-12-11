use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

use tempfile::{Builder, NamedTempFile};

/// Stage one complete file beside its destination so publishing is a rename.
pub(crate) struct OutputFile {
    target: PathBuf,
    temporary: NamedTempFile,
}

impl OutputFile {
    pub fn new(target: &Path) -> io::Result<Self> {
        let directory = target
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut builder = Builder::new();
        builder.prefix(".cogp-");
        #[cfg(unix)]
        {
            use std::fs::Permissions;
            use std::os::unix::fs::PermissionsExt;
            // Match regular file creation under the caller's umask.
            builder.permissions(Permissions::from_mode(0o666));
        }
        Ok(Self {
            target: target.to_owned(),
            temporary: builder.tempfile_in(directory)?,
        })
    }

    pub fn reopen(&self) -> io::Result<File> {
        self.temporary.reopen()
    }

    pub fn publish(self) -> io::Result<u64> {
        let bytes = self.temporary.as_file().metadata()?.len();
        self.temporary
            .persist(self.target)
            .map_err(|error| error.error)?;
        Ok(bytes)
    }
}
