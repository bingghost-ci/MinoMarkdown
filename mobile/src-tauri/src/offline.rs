//! Offline copies (T146): the text of the documents read lately and the images they show, kept in the app's own
//! data folder so a document can be read again while its Mac is away. A copy is named by hashes of the Mac's id
//! and of the file's place in the shared folder, so no name or path from the Mac becomes a file name here. The
//! copies together stay under a size limit; the ones read longest ago go first.

use mino_remote_protocol::{hex, sha256};
use std::{path::{Path, PathBuf}, time::SystemTime};

/// What all copies may take together.
pub const LIMIT_BYTES: u64 = 200 * 1024 * 1024;

pub struct Offline { directory: PathBuf, limit: u64 }

/// What a copy holds: a document, or an image a document shows.
#[derive(Clone, Copy)]
pub enum Kind { Document, Image }

impl Offline {
    pub fn new(directory: PathBuf, limit: u64) -> Self { Self { directory, limit } }

    fn prefix(id: &str) -> String { format!("{}-", &hex(&sha256(id.as_bytes()))[..16]) }

    fn file(&self, id: &str, kind: Kind, parts: &[&str]) -> PathBuf {
        let extension = match kind { Kind::Document => "doc", Kind::Image => "img" };
        self.directory.join(format!("{}{}.{extension}", Self::prefix(id), &hex(&sha256(parts.join("\0").as_bytes()))[..40]))
    }

    /// Keeps `bytes` as the copy of a document or image, then makes room. A copy that cannot be written is simply not
    /// there later: reading online never depends on it.
    pub fn keep(&self, id: &str, kind: Kind, parts: &[&str], bytes: &[u8]) {
        if bytes.len() as u64 > self.limit { return; }
        let file = self.file(id, kind, parts);
        let partial = file.with_extension("partial");
        if std::fs::create_dir_all(&self.directory).and_then(|_| std::fs::write(&partial, bytes)).and_then(|_| std::fs::rename(&partial, &file)).is_err() {
            let _ = std::fs::remove_file(&partial);
            return;
        }
        self.make_room(&file);
    }

    /// The copy, if there is one; reading it counts as using it, so it is kept longer.
    pub fn read(&self, id: &str, kind: Kind, parts: &[&str]) -> Option<Vec<u8>> {
        let file = self.file(id, kind, parts);
        let bytes = std::fs::read(&file).ok()?;
        touch(&file);
        Some(bytes)
    }

    /// Drops every copy from the Mac `id`, when the phone forgets it.
    pub fn forget(&self, id: &str) {
        let prefix = Self::prefix(id);
        for (path, ..) in self.copies() {
            if path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with(&prefix)) { let _ = std::fs::remove_file(path); }
        }
    }

    /// The copies with their sizes and when each was last used.
    fn copies(&self) -> Vec<(PathBuf, u64, SystemTime)> {
        let Ok(entries) = std::fs::read_dir(&self.directory) else { return Vec::new() };
        entries.flatten().filter_map(|entry| {
            let metadata = entry.metadata().ok().filter(|metadata| metadata.is_file())?;
            Some((entry.path(), metadata.len(), metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
        }).collect()
    }

    /// Deletes the copies used longest ago until all fit the limit; `keep` is the one just written and goes last.
    fn make_room(&self, keep: &Path) {
        let mut copies = self.copies();
        let mut total: u64 = copies.iter().map(|(_, size, _)| size).sum();
        copies.sort_by_key(|(path, _, used)| (path == keep, *used));
        for (path, size, _) in copies {
            if total <= self.limit || path == keep { break; }
            if std::fs::remove_file(&path).is_ok() { total -= size; }
        }
    }
}

fn touch(file: &Path) {
    if let Ok(handle) = std::fs::File::options().append(true).open(file) { let _ = handle.set_modified(SystemTime::now()); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn offline(name: &str, limit: u64) -> (Offline, PathBuf) {
        let directory = std::env::temp_dir().join(format!("mino-offline-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        (Offline::new(directory.clone(), limit), directory)
    }

    fn used_at(offline: &Offline, id: &str, parts: &[&str], seconds_ago: u64) {
        let handle = std::fs::File::options().append(true).open(offline.file(id, Kind::Document, parts)).unwrap();
        handle.set_modified(SystemTime::now() - Duration::from_secs(seconds_ago)).unwrap();
    }

    #[test]
    fn copies_are_found_by_mac_and_place_and_the_oldest_go_first() {
        let (offline, directory) = offline("evict", 25);
        offline.keep("mac-1", Kind::Document, &["r", "a.md"], b"0123456789");
        offline.keep("mac-1", Kind::Document, &["r", "b.md"], b"0123456789");
        assert_eq!(offline.read("mac-1", Kind::Document, &["r", "a.md"]).unwrap(), b"0123456789");
        assert!(offline.read("mac-2", Kind::Document, &["r", "a.md"]).is_none(), "another Mac's file of the same name");
        assert!(offline.read("mac-1", Kind::Image, &["r", "a.md"]).is_none());
        // a.md was read last, so b.md goes when a third copy needs room.
        used_at(&offline, "mac-1", &["r", "a.md"], 10);
        used_at(&offline, "mac-1", &["r", "b.md"], 20);
        offline.keep("mac-1", Kind::Document, &["r", "c.md"], b"0123456789");
        assert!(offline.read("mac-1", Kind::Document, &["r", "b.md"]).is_none());
        assert!(offline.read("mac-1", Kind::Document, &["r", "a.md"]).is_some());
        assert!(offline.read("mac-1", Kind::Document, &["r", "c.md"]).is_some());
        // A copy bigger than the whole limit is not kept, and nothing else is pushed out for it.
        offline.keep("mac-1", Kind::Document, &["r", "huge.md"], &[0; 26]);
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 2);
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn forgetting_a_mac_drops_only_its_copies() {
        let (offline, directory) = offline("forget", LIMIT_BYTES);
        offline.keep("mac-1", Kind::Document, &["r", "a.md"], b"one");
        offline.keep("mac-1", Kind::Image, &["r", "a.png"], b"png");
        offline.keep("mac-2", Kind::Document, &["r", "a.md"], b"two");
        offline.forget("mac-1");
        assert!(offline.read("mac-1", Kind::Document, &["r", "a.md"]).is_none());
        assert!(offline.read("mac-1", Kind::Image, &["r", "a.png"]).is_none());
        assert_eq!(offline.read("mac-2", Kind::Document, &["r", "a.md"]).unwrap(), b"two");
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
