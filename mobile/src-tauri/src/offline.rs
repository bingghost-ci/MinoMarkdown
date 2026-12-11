//! Offline copies (T146, T148): the text of the documents read lately and the images they show, kept in the app's
//! own data folder so a document can be read again while its Mac is away. A copy is named by hashes of the Mac's id
//! and of the file's place in the shared folder, so no name or path from the Mac becomes a file name here. Beside
//! each document lies a small `.meta` file saying what it is (Mac, folder, path, when), for the list the reader
//! manages its copies in, and its images are named after it, so deleting a document deletes them too. The copies
//! together stay under a size limit; the ones read longest ago go first. The pages of the folder listings read are
//! kept too (`.list`, a few kilobytes each, never weighed), so a shared folder's tree can be walked while its Mac is
//! away.

use mino_remote_protocol::{hex, sha256};
use serde::{Deserialize, Serialize};
use std::{path::{Path, PathBuf}, time::SystemTime};

/// What all copies may take together. The page's copy of whole folders stops at half of it (`SYNC_BUDGET_BYTES` in
/// `mobile/src/prefetch.ts`, compared by a test), so what is read stays.
pub const LIMIT_BYTES: u64 = 1024 * 1024 * 1024;
/// The most a `.meta` file may hold.
const META_LIMIT: u64 = 16 * 1024;

pub struct Offline { directory: PathBuf, limit: u64 }

/// What a document copy is, as the list of copies shows it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Meta { pub id: String, pub computer: String, pub root: String, pub root_name: String, pub path: String, pub saved: u64 }

/// A document copy in the list: what it is, and the bytes it takes with its images.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Listed { #[serde(flatten)] pub meta: Meta, pub size: u64 }

impl Offline {
    pub fn new(directory: PathBuf, limit: u64) -> Self { Self { directory, limit } }

    fn prefix(id: &str) -> String { format!("{}-", &hex(&sha256(id.as_bytes()))[..16]) }

    /// The name a document's files start with: `<mac>-<place>`.
    fn stem(id: &str, root: &str, path: &str) -> String { format!("{}{}", Self::prefix(id), &hex(&sha256(format!("{root}\0{path}").as_bytes()))[..40]) }

    fn document(&self, id: &str, root: &str, path: &str) -> PathBuf { self.directory.join(format!("{}.doc", Self::stem(id, root, path))) }

    /// An image is kept under the document that shows it: `<document stem>-<image>.img`.
    fn image(&self, id: &str, root: &str, owner: &str, path: &str) -> PathBuf {
        self.directory.join(format!("{}-{}.img", Self::stem(id, root, owner), &hex(&sha256(path.as_bytes()))[..16]))
    }

    /// A page of a folder listing: `<mac>-<place>.list`.
    fn listing(&self, id: &str, root: &str, path: &str, offset: u64) -> PathBuf {
        self.directory.join(format!("{}{}.list", Self::prefix(id), &hex(&sha256(format!("{root}\0{path}\0{offset}").as_bytes()))[..40]))
    }

    pub fn keep_listing(&self, id: &str, root: &str, path: &str, offset: u64, bytes: &[u8]) {
        if bytes.len() as u64 <= META_LIMIT * 64 { self.write(&self.listing(id, root, path, offset), bytes); }
    }

    pub fn read_listing(&self, id: &str, root: &str, path: &str, offset: u64) -> Option<Vec<u8>> { std::fs::read(self.listing(id, root, path, offset)).ok() }

    /// Writes beside and renames over, so a copy is whole or absent. A copy that cannot be written is simply not
    /// there later: reading online never depends on it.
    fn write(&self, file: &Path, bytes: &[u8]) -> bool {
        let partial = file.with_extension("partial");
        let written = std::fs::create_dir_all(&self.directory).and_then(|_| std::fs::write(&partial, bytes)).and_then(|_| std::fs::rename(&partial, file));
        if written.is_err() { let _ = std::fs::remove_file(&partial); }
        written.is_ok()
    }

    /// Keeps the copy of a document with what it is, then makes room.
    pub fn keep_document(&self, meta: &Meta, bytes: &[u8]) {
        if bytes.len() as u64 > self.limit { return; }
        let file = self.document(&meta.id, &meta.root, &meta.path);
        let Ok(described) = serde_json::to_vec(meta) else { return };
        if self.write(&file, bytes) && self.write(&file.with_extension("meta"), &described) { self.make_room(&file); }
    }

    pub fn read_document(&self, id: &str, root: &str, path: &str) -> Option<Vec<u8>> { read_touching(&self.document(id, root, path)) }

    /// Keeps an image the document `owner` shows.
    pub fn keep_image(&self, id: &str, root: &str, owner: &str, path: &str, bytes: &[u8]) {
        if bytes.len() as u64 > self.limit { return; }
        let file = self.image(id, root, owner, path);
        if self.write(&file, bytes) { self.make_room(&file); }
    }

    pub fn read_image(&self, id: &str, root: &str, owner: &str, path: &str) -> Option<Vec<u8>> { read_touching(&self.image(id, root, owner, path)) }

    /// The document copies, newest first, each with the bytes it takes with its images. A document whose `.meta`
    /// is missing or unreadable cannot be shown in the list and is deleted.
    pub fn list(&self) -> Vec<Listed> {
        let copies = self.copies();
        let mut listed: Vec<Listed> = Vec::new();
        for (path, ..) in &copies {
            let Some(stem) = stem_of(path, "doc") else { continue };
            let described = path.with_extension("meta");
            let meta = std::fs::metadata(&described).ok().filter(|meta| meta.len() <= META_LIMIT)
                .and_then(|_| std::fs::read(&described).ok()).and_then(|bytes| serde_json::from_slice::<Meta>(&bytes).ok());
            let Some(meta) = meta.filter(|meta| Self::stem(&meta.id, &meta.root, &meta.path) == stem) else { self.delete_stem(&stem); continue };
            let size = copies.iter().filter(|(other, ..)| belongs(other, &stem)).map(|(_, size, _)| size).sum();
            listed.push(Listed { meta, size });
        }
        listed.sort_by(|a, b| b.meta.saved.cmp(&a.meta.saved).then_with(|| a.meta.path.cmp(&b.meta.path)));
        listed
    }

    /// Deletes the copies of these documents, `(id, root, path)`, with their images.
    pub fn delete(&self, documents: &[(String, String, String)]) {
        for (id, root, path) in documents { self.delete_stem(&Self::stem(id, root, path)); }
    }

    /// Deletes every copy.
    pub fn clear(&self) {
        for (path, ..) in self.copies() { let _ = std::fs::remove_file(path); }
    }

    /// Drops every copy from the Mac `id`, when the phone forgets it.
    pub fn forget(&self, id: &str) {
        let prefix = Self::prefix(id);
        for (path, ..) in self.copies() {
            if name_of(&path).is_some_and(|name| name.starts_with(&prefix)) { let _ = std::fs::remove_file(path); }
        }
    }

    fn delete_stem(&self, stem: &str) {
        for (path, ..) in self.copies() { if belongs(&path, stem) { let _ = std::fs::remove_file(path); } }
    }

    /// The copies with their sizes and when each was last used.
    fn copies(&self) -> Vec<(PathBuf, u64, SystemTime)> {
        let Ok(entries) = std::fs::read_dir(&self.directory) else { return Vec::new() };
        entries.flatten().filter_map(|entry| {
            let metadata = entry.metadata().ok().filter(|metadata| metadata.is_file())?;
            Some((entry.path(), metadata.len(), metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
        }).collect()
    }

    /// Deletes the copies used longest ago until all fit the limit; `keep` is the one just written and goes last. A
    /// document goes with its `.meta` and its images.
    fn make_room(&self, keep: &Path) {
        let mut copies = self.copies();
        let mut total: u64 = copies.iter().map(|(_, size, _)| size).sum();
        // Only documents and images are weighed; a `.meta` goes with its document.
        copies.retain(|(path, ..)| path.extension().is_some_and(|extension| extension == "doc" || extension == "img"));
        copies.sort_by_key(|(path, _, used)| (path == keep, *used));
        for (path, size, _) in copies {
            if total <= self.limit || path == keep { break; }
            if !path.exists() { continue; }
            match stem_of(&path, "doc") {
                Some(stem) => {
                    for (other, other_size, _) in self.copies() {
                        if belongs(&other, &stem) && other != keep && std::fs::remove_file(&other).is_ok() { total = total.saturating_sub(other_size); }
                    }
                }
                None => if std::fs::remove_file(&path).is_ok() { total = total.saturating_sub(size); },
            }
        }
    }
}

fn name_of(path: &Path) -> Option<&str> { path.file_name().and_then(|name| name.to_str()) }

/// The stem of a file with this extension.
fn stem_of(path: &Path, extension: &str) -> Option<String> { name_of(path)?.strip_suffix(&format!(".{extension}")).map(str::to_owned) }

/// Whether a file is one of the document `stem`'s: the document, its `.meta`, or one of its images.
fn belongs(path: &Path, stem: &str) -> bool {
    name_of(path).is_some_and(|name| name == format!("{stem}.doc") || name == format!("{stem}.meta") || (name.starts_with(&format!("{stem}-")) && name.ends_with(".img")))
}

/// The copy, if there is one; reading it counts as using it, so it is kept longer.
fn read_touching(file: &Path) -> Option<Vec<u8>> {
    let bytes = std::fs::read(file).ok()?;
    if let Ok(handle) = std::fs::File::options().append(true).open(file) { let _ = handle.set_modified(SystemTime::now()); }
    Some(bytes)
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

    fn meta(id: &str, path: &str, saved: u64) -> Meta { Meta { id: id.into(), computer: "书房的 Mac".into(), root: "r".into(), root_name: "笔记".into(), path: path.into(), saved } }

    fn used_at(offline: &Offline, id: &str, path: &str, seconds_ago: u64) {
        let handle = std::fs::File::options().append(true).open(offline.document(id, "r", path)).unwrap();
        handle.set_modified(SystemTime::now() - Duration::from_secs(seconds_ago)).unwrap();
    }

    #[test]
    fn copies_are_found_by_mac_and_place_and_the_oldest_go_first() {
        // Room for two documents of 1000 bytes with their descriptions, not three.
        let (offline, directory) = offline("evict", 2500);
        let text = [b'x'; 1000];
        offline.keep_document(&meta("mac-1", "a.md", 1), &text);
        offline.keep_document(&meta("mac-1", "b.md", 2), &text);
        assert_eq!(offline.read_document("mac-1", "r", "a.md").unwrap(), text);
        assert!(offline.read_document("mac-2", "r", "a.md").is_none(), "another Mac's file of the same name");
        // a.md was read last, so b.md goes when a third copy needs room.
        used_at(&offline, "mac-1", "a.md", 10);
        used_at(&offline, "mac-1", "b.md", 20);
        offline.keep_document(&meta("mac-1", "c.md", 3), &text);
        assert!(offline.read_document("mac-1", "r", "b.md").is_none());
        assert!(offline.read_document("mac-1", "r", "a.md").is_some());
        assert!(offline.read_document("mac-1", "r", "c.md").is_some());
        assert_eq!(offline.list().iter().map(|listed| listed.meta.path.as_str()).collect::<Vec<_>>(), vec!["c.md", "a.md"], "b.md's description went with it");
        // A copy bigger than the whole limit is not kept, and nothing else is pushed out for it.
        offline.keep_document(&meta("mac-1", "huge.md", 4), &[0; 2501]);
        assert_eq!(offline.list().len(), 2);
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn copies_are_listed_and_deleted_with_their_images() {
        let (offline, directory) = offline("manage", LIMIT_BYTES);
        offline.keep_document(&meta("mac-1", "a.md", 10), b"aaaa");
        offline.keep_image("mac-1", "r", "a.md", "img/x.png", b"png!");
        offline.keep_document(&meta("mac-1", "b.md", 20), b"bb");
        offline.keep_document(&meta("mac-2", "a.md", 5), b"c");
        assert_eq!(offline.read_image("mac-1", "r", "a.md", "img/x.png").unwrap(), b"png!");
        assert!(offline.read_image("mac-1", "r", "b.md", "img/x.png").is_none(), "an image is kept for the document that showed it");

        let listed = offline.list();
        assert_eq!(listed.iter().map(|listed| (listed.meta.id.as_str(), listed.meta.path.as_str())).collect::<Vec<_>>(), vec![("mac-1", "b.md"), ("mac-1", "a.md"), ("mac-2", "a.md")]);
        let a = &listed[1];
        assert_eq!((a.meta.root_name.as_str(), a.meta.computer.as_str()), ("笔记", "书房的 Mac"));
        assert!(a.size > 8, "the document, its image and its description");

        offline.delete(&[("mac-1".into(), "r".into(), "a.md".into())]);
        assert!(offline.read_document("mac-1", "r", "a.md").is_none());
        assert!(offline.read_image("mac-1", "r", "a.md", "img/x.png").is_none());
        assert_eq!(offline.list().len(), 2);

        // A document whose description is gone cannot be listed, and is dropped.
        std::fs::remove_file(offline.document("mac-2", "r", "a.md").with_extension("meta")).unwrap();
        assert_eq!(offline.list().len(), 1);
        assert!(offline.read_document("mac-2", "r", "a.md").is_none());

        offline.keep_listing("mac-1", "r", "", 0, br#"{"entries":[]}"#);
        assert_eq!(offline.read_listing("mac-1", "r", "", 0).unwrap(), br#"{"entries":[]}"#);
        assert!(offline.read_listing("mac-1", "r", "", 200).is_none(), "each page apart");
        assert_eq!(offline.list().len(), 1, "a listing is not a document");
        offline.clear();
        assert!(offline.list().is_empty());
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn forgetting_a_mac_drops_only_its_copies() {
        let (offline, directory) = offline("forget", LIMIT_BYTES);
        offline.keep_document(&meta("mac-1", "a.md", 1), b"one");
        offline.keep_image("mac-1", "r", "a.md", "a.png", b"png");
        offline.keep_document(&meta("mac-2", "a.md", 1), b"two");
        offline.keep_listing("mac-1", "r", "", 0, b"{}");
        offline.forget("mac-1");
        assert!(offline.read_listing("mac-1", "r", "", 0).is_none(), "its folder listings go too");
        assert!(offline.read_document("mac-1", "r", "a.md").is_none());
        assert!(offline.read_image("mac-1", "r", "a.md", "a.png").is_none());
        assert_eq!(offline.read_document("mac-2", "r", "a.md").unwrap(), b"two");
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
