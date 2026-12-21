//! One process owns a private directory. Only the atomically replaced file
//! is authoritative, even if a crash leaves a temporary file behind.
use piirto_core::Board;
use std::{
    fs::{self, File},
    io::{self, Write},
    path::PathBuf,
};
use tempfile::NamedTempFile;

const MAX_JOURNAL: usize = 8 * 1024 * 1024;

pub struct Journal {
    dir: PathBuf,
    _lock: File,
}

impl Journal {
    pub fn open(dir: PathBuf) -> io::Result<(Self, Board)> {
        fs::create_dir_all(&dir)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("board.lock"))?;
        lock.try_lock().map_err(io::Error::from)?;

        let path = dir.join("board.json");
        // Atomic replacement acts on the directory entry itself. Following
        // a link here would read one file and replace a different entry.
        let board = match fs::symlink_metadata(&path) {
            Ok(info) if !info.is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "board.json must be a regular file",
                ));
            }
            Ok(info) if info.len() > MAX_JOURNAL as u64 => {
                return Err(io::Error::new(
                    io::ErrorKind::FileTooLarge,
                    "journal exceeds 8 MiB",
                ));
            }
            Ok(_) => Board::restore(&fs::read(path)?)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Board::default(),
            Err(e) => return Err(e),
        };
        Ok((Self { dir, _lock: lock }, board))
    }

    pub fn store(&mut self, board: &Board) -> io::Result<()> {
        let bytes = board.save()?;
        if bytes.len() > MAX_JOURNAL {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "journal exceeds 8 MiB",
            ));
        }
        #[cfg(unix)]
        let directory = File::open(&self.dir)?;
        let mut temp = NamedTempFile::new_in(&self.dir)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(self.dir.join("board.json"))?;

        // After rename, a directory sync failure leaves durability ambiguous.
        // Stop before acknowledging or allowing another write based on stale data.
        #[cfg(unix)]
        if let Err(error) = directory.sync_all() {
            eprintln!("Cannot sync board directory after rename: {error}. Restart to recover.");
            std::process::exit(1);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_owner_and_no_fallback_on_corrupt_history() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Journal::open(dir.path().to_owned());
        let (journal, _) = open().unwrap();
        assert!(open().is_err());
        drop(journal);
        let path = dir.path().join("board.json");
        fs::write(&path, b"truncated").unwrap();
        assert!(open().is_err());
        assert_eq!(fs::read(path).unwrap(), b"truncated");
    }

    #[cfg(unix)]
    #[test]
    fn dangling_journal_link_is_not_a_new_board() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("board.json");
        std::os::unix::fs::symlink("missing.json", &path).unwrap();
        assert!(Journal::open(dir.path().to_owned()).is_err());
        assert!(path.is_symlink());
    }
}
