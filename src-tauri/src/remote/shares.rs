//! The folders shared with phones (T140), kept in the app's `remote.json`.
//!
//! A shared folder is a grant of its own, apart from the folders open in windows: the user picks it in a system
//! dialog, it lasts across launches, and it is checked again every time it is used. Its path stays on the Mac; the
//! phone only ever sees its id and its name.

use mino_remote_protocol::Root;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// The record's file name in the app data directory.
pub const RECORD_NAME: &str = "remote.json";
/// The most the record may hold on disk.
pub const RECORD_LIMIT: u64 = 256 * 1024;
/// The most folders that may be shared at once.
pub const MAX_SHARES: usize = 32;
const RECORD_VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedFolder { pub id: String, pub path: PathBuf }

/// Everything phone viewing keeps between launches. Later tasks add their fields with defaults, so an older record
/// still reads.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRecord {
    pub version: u32,
    #[serde(default)]
    pub shares: Vec<SharedFolder>,
    /// The phones paired with this Mac (T141).
    #[serde(default)]
    pub devices: Vec<super::pairing::Device>,
    /// This Mac's id, made once, so a phone paired with several Macs tells them apart.
    #[serde(default)]
    pub computer_id: String,
    /// The port the server listened on last, kept so a paired phone finds it again.
    #[serde(default)]
    pub port: Option<u16>,
    /// The server's certificate (DER, hex). Its private key is in the keychain.
    #[serde(default)]
    pub certificate: Option<String>,
    /// Whether phone viewing is on (T142): it starts again at launch when it was left on.
    #[serde(default)]
    pub enabled: bool,
    /// Whether the Mac is kept from idle sleep while phone viewing is on (T142). Off unless the user turns it on.
    #[serde(default)]
    pub keep_awake: bool,
}

impl Default for RemoteRecord {
    fn default() -> Self { Self { version: RECORD_VERSION, shares: Vec::new(), devices: Vec::new(), computer_id: super::random_hex(12), port: None, certificate: None, enabled: false, keep_awake: false } }
}

impl RemoteRecord {
    /// The record at `path`, or an empty one when it is missing, unreadable or of another version.
    pub fn load(path: &Path) -> Self {
        crate::fs::app_data::load_record::<serde_json::Value>(path, RECORD_LIMIT).and_then(|mut value| {
            // A record written before the Mac had an id gets one now; everything else must be as written.
            if value.get("computerId").is_none_or(|id| id.as_str() == Some("")) { value["computerId"] = super::random_hex(12).into(); }
            serde_json::from_value::<Self>(value).ok()
        }).filter(|record| record.version == RECORD_VERSION && record.valid()).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> { crate::fs::app_data::save_record(path, self, RECORD_LIMIT) }

    fn valid(&self) -> bool {
        self.shares.len() <= MAX_SHARES && self.shares.iter().all(|share| mino_remote_protocol::valid_id(&share.id) && share.path.is_absolute())
            && self.devices.len() <= super::pairing::MAX_DEVICES && mino_remote_protocol::valid_id(&self.computer_id)
    }

    /// Shares a folder, or returns the one already shared at that place. The folder is taken by its canonical
    /// path, as a folder opened in a window is.
    pub fn add(&mut self, folder: &Path) -> Result<Root, String> {
        let path = std::fs::canonicalize(folder).map_err(|_| "NOT_FOUND")?;
        if !std::fs::metadata(&path).map_err(|_| "NOT_FOUND")?.is_dir() { return Err("INVALID_PATH".into()); }
        if let Some(existing) = self.shares.iter().find(|share| share.path == path) { return Ok(root_of(existing)); }
        if self.shares.len() >= MAX_SHARES { return Err("TOO_MANY_SHARES".into()); }
        let share = SharedFolder { id: super::random_hex(12), path };
        let root = root_of(&share);
        self.shares.push(share);
        Ok(root)
    }

    /// Stops sharing a folder; an unknown id changes nothing.
    pub fn remove(&mut self, id: &str) { self.shares.retain(|share| share.id != id); }

    /// The shared folders, as the phone sees them.
    pub fn roots(&self) -> Vec<Root> { self.shares.iter().map(root_of).collect() }

    /// The folder a phone names by its id, checked again now: it must still be a folder at the very path that was
    /// shared, with no link put in its place or above it. A folder that was moved or deleted is `NOT_FOUND`.
    pub fn folder(&self, id: &str) -> Result<PathBuf, String> {
        let share = self.shares.iter().find(|share| share.id == id).ok_or("OUT_OF_SCOPE")?;
        let canonical = std::fs::canonicalize(&share.path).map_err(|_| "NOT_FOUND")?;
        if canonical != share.path { return Err("OUT_OF_SCOPE".into()); }
        if !std::fs::symlink_metadata(&canonical).map_err(|_| "NOT_FOUND")?.is_dir() { return Err("NOT_FOUND".into()); }
        Ok(canonical)
    }
}

fn root_of(share: &SharedFolder) -> Root {
    let name = share.path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| share.path.display().to_string());
    Root { id: share.id.clone(), name }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn folders_are_shared_once_and_survive_a_reload() {
        let dir = crate::fs::test_dir("remote-shares");
        let notes = dir.join("notes");
        fs::create_dir(&notes).unwrap();
        fs::write(dir.join("a.md"), "a").unwrap();
        let mut record = RemoteRecord::default();
        let root = record.add(&notes).unwrap();
        assert_eq!(root.name, "notes");
        assert_eq!(record.add(&dir.join("notes/../notes")).unwrap(), root);
        assert_eq!(record.add(&dir.join("a.md")), Err("INVALID_PATH".into()));
        assert_eq!(record.add(&dir.join("missing")), Err("NOT_FOUND".into()));
        let file = dir.join(RECORD_NAME);
        record.save(&file).unwrap();
        let loaded = RemoteRecord::load(&file);
        assert_eq!(loaded, record);
        assert_eq!(loaded.folder(&root.id).unwrap(), notes);
        let mut removed = loaded.clone();
        removed.remove(&root.id);
        assert!(removed.roots().is_empty());
        assert_eq!(removed.folder(&root.id), Err("OUT_OF_SCOPE".into()));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_shared_folder_replaced_by_a_link_or_moved_is_refused() {
        let dir = crate::fs::test_dir("remote-shares-link");
        let notes = dir.join("notes");
        let outside = dir.join("outside");
        fs::create_dir(&notes).unwrap();
        fs::create_dir(&outside).unwrap();
        let mut record = RemoteRecord::default();
        let root = record.add(&notes).unwrap();
        fs::rename(&notes, dir.join("moved")).unwrap();
        assert_eq!(record.folder(&root.id), Err("NOT_FOUND".into()));
        std::os::unix::fs::symlink(&outside, &notes).unwrap();
        assert_eq!(record.folder(&root.id), Err("OUT_OF_SCOPE".into()));
        assert_eq!(record.folder("unknown"), Err("OUT_OF_SCOPE".into()));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_broken_or_other_record_reads_as_empty() {
        let dir = crate::fs::test_dir("remote-record");
        let file = dir.join(RECORD_NAME);
        fs::write(&file, r#"{"version":1,"shares":[{"id":"x","path":"relative"}]}"#).unwrap();
        let empty = |record: RemoteRecord| record.shares.is_empty() && record.devices.is_empty() && record.certificate.is_none() && mino_remote_protocol::valid_id(&record.computer_id);
        assert!(empty(RemoteRecord::load(&file)));
        fs::write(&file, r#"{"version":9}"#).unwrap();
        assert!(empty(RemoteRecord::load(&file)));
        fs::write(&file, r#"{"version":1}"#).unwrap();
        assert!(empty(RemoteRecord::load(&file)));
        fs::write(&file, r#"{"version":1,"computerId":"0123456789abcdef0123","port":47615}"#).unwrap();
        let kept = RemoteRecord::load(&file);
        assert_eq!((kept.computer_id.as_str(), kept.port), ("0123456789abcdef0123", Some(47615)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn no_more_than_the_limit_can_be_shared() {
        let dir = crate::fs::test_dir("remote-limit");
        let mut record = RemoteRecord::default();
        for index in 0..MAX_SHARES { let folder = dir.join(index.to_string()); fs::create_dir(&folder).unwrap(); record.add(&folder).unwrap(); }
        let extra = dir.join("extra");
        fs::create_dir(&extra).unwrap();
        assert_eq!(record.add(&extra), Err("TOO_MANY_SHARES".into()));
        fs::remove_dir_all(dir).unwrap();
    }
}
