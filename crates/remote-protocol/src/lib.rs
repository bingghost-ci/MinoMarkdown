//! What the Mac and the phone say to each other for phone viewing (T140–T147).
//!
//! Both sides depend on this crate, so a request, an answer, a limit or a path rule is declared once. Every request
//! is a `POST /v1/<operation>` with a JSON body; an answer is JSON, or the bytes of a file for `range`, `image` and
//! `asset`. An error is a bare code in the body (see [`codes`]) with a 4xx or 5xx status, as the app's commands return.

use serde::{Deserialize, Serialize};

/// The version of the conversation. A side that sees another version answers `UPGRADE_DESKTOP` or `UPGRADE_MOBILE`.
pub const PROTOCOL_VERSION: u32 = 1;
/// The Bonjour service type the Mac advertises.
pub const SERVICE_TYPE: &str = "_mino._tcp";
/// The header that carries the phone's key after pairing.
pub const KEY_HEADER: &str = "x-mino-key";
/// The header that carries the phone's protocol version on every request.
pub const VERSION_HEADER: &str = "x-mino-protocol";
/// What a pairing QR code starts with, so the scanner can tell it from any other code.
pub const PAIRING_PREFIX: &str = "mino-reader:";

/// The most a request body may hold.
pub const MAX_REQUEST_BYTES: usize = 64 * 1024;
/// The most folders a path inside a shared folder may name, and its length in bytes.
pub const MAX_PATH_PARTS: usize = 64;
pub const MAX_PATH_BYTES: usize = 4096;
/// Entries in one page of a folder listing, as in the desktop sidebar.
pub const PAGE_SIZE: usize = 200;
/// The largest piece of a PDF one `range` request returns, as the desktop's `read_document_range`.
pub const MAX_RANGE: u64 = 8 * 1024 * 1024;
/// How long the Mac holds a `watch` request open before answering that nothing changed.
pub const WATCH_SECONDS: u64 = 25;
/// The most files one `watch` request may follow.
pub const MAX_WATCHED: usize = 32;
/// The longest search query, in characters, as the desktop's search.
pub const MAX_QUERY_CHARS: usize = 256;

/// The error codes an answer may carry.
pub mod codes {
    pub const OUT_OF_SCOPE: &str = "OUT_OF_SCOPE";
    pub const NOT_FOUND: &str = "NOT_FOUND";
    pub const UNAUTHORIZED: &str = "UNAUTHORIZED";
    pub const PAIRING_CLOSED: &str = "PAIRING_CLOSED";
    pub const PAIRING_DENIED: &str = "PAIRING_DENIED";
    pub const UPGRADE_DESKTOP: &str = "UPGRADE_DESKTOP";
    pub const UPGRADE_MOBILE: &str = "UPGRADE_MOBILE";
    pub const CHANGED: &str = "CHANGED";
    pub const FILE_TOO_LARGE: &str = "FILE_TOO_LARGE";
    pub const UNSUPPORTED_FORMAT: &str = "UNSUPPORTED_FORMAT";
    pub const INVALID_RANGE: &str = "INVALID_RANGE";
    pub const INVALID_QUERY: &str = "INVALID_QUERY";
    pub const INVALID_REQUEST: &str = "INVALID_REQUEST";
    pub const TOO_MANY_REQUESTS: &str = "TOO_MANY_REQUESTS";
    pub const IO_ERROR: &str = "IO_ERROR";
}

/// The parts of a path inside a shared folder, or `OUT_OF_SCOPE`. `""` is the folder itself. Only plain names pass:
/// no empty part, no `.` or `..`, no hidden name (the sidebar hides them, so they are not offered either), no
/// backslash, colon or NUL, and no leading or trailing `/`. The phone never sends anything else, and the Mac checks
/// again before it opens anything.
pub fn split_relative(path: &str) -> Result<Vec<&str>, &'static str> {
    if path.is_empty() { return Ok(Vec::new()); }
    if path.len() > MAX_PATH_BYTES { return Err(codes::OUT_OF_SCOPE); }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() > MAX_PATH_PARTS || parts.iter().any(|part| !plain_part(part)) { return Err(codes::OUT_OF_SCOPE); }
    Ok(parts)
}

fn plain_part(part: &str) -> bool {
    !part.is_empty() && !part.starts_with('.') && !part.contains(['\\', ':', '\0']) && !part.chars().any(char::is_control)
}

/// The folder a path inside a shared folder is in: `""` for a file at the top.
pub fn parent_of(path: &str) -> &str { path.rsplit_once('/').map_or("", |(parent, _)| parent) }

/// Where an image a document names is, inside the same shared folder: `reference` (already percent-decoded) is read
/// against the document's folder. `None` for a path that leaves the shared folder, an absolute path, a URL or
/// anything that does not pass [`split_relative`].
pub fn resolve_reference(document: &str, reference: &str) -> Option<String> {
    if reference.is_empty() || reference.starts_with('/') || reference.contains("://") || reference.starts_with("data:") { return None; }
    let mut parts: Vec<&str> = split_relative(parent_of(document)).ok()?;
    for part in reference.split('/') {
        match part {
            "" | "." => continue,
            ".." => { parts.pop()?; }
            other => parts.push(other),
        }
    }
    let joined = parts.join("/");
    split_relative(&joined).ok().filter(|parts| !parts.is_empty())?;
    Some(joined)
}

/// A shared folder, as the phone sees it: an id the Mac chose, and the folder's name. Its path is never sent.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Root { pub id: String, pub name: String }

/// One entry of a folder listing.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry { pub name: String, pub directory: bool }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListPage { pub entries: Vec<Entry>, pub next_offset: Option<usize> }

/// A file to read. For a text, Markdown or source file `text` is its content decoded to UTF-8 and `revision` the
/// SHA-256 of its bytes; for a PDF `text` is absent and `revision` stands for the file's identity, to give back on
/// every `range` request.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Document { pub kind: String, pub size: u64, pub revision: String, pub text: Option<String>, pub encoding: Option<String> }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit { pub path: String, pub name: String, pub line: usize, pub snippet: String, pub occurrence: usize }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchResults { pub hits: Vec<SearchHit>, pub truncated: bool, pub skipped: usize }

/// The request bodies.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListRequest { pub root: String, pub path: String, #[serde(default)] pub offset: usize }

/// `file` and `image` name a file this way.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileRequest { pub root: String, pub path: String }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RangeRequest { pub root: String, pub path: String, pub revision: String, pub offset: u64, pub length: u64 }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest { pub root: String, pub query: String }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetRequest { pub path: String }

/// A file the phone shows, and the revision it shows. `watch` answers with the ones whose revision is no longer
/// this, each with its new revision (`None` when the file is gone or out of reach).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Watched { pub root: String, pub path: String, pub revision: Option<String> }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchRequest { pub files: Vec<Watched> }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WatchReply { pub changed: Vec<Watched> }

/// Who the Mac is: its name, its protocol version and the reading settings the phone starts from.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Info { pub name: String, pub protocol: u32, pub computer_id: String, pub reading: serde_json::Value, pub roots: Vec<Root> }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest { pub code: String, pub device_name: String, pub device_id: String }

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairReply { pub key: String, pub computer_id: String, pub computer_name: String }

/// What a pairing QR code holds: where the Mac listens, the SHA-256 of its certificate (lowercase hex), its name
/// and the one-time pairing code.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Pairing { pub protocol: u32, pub name: String, pub addresses: Vec<String>, pub port: u16, pub fingerprint: String, pub code: String }

impl Pairing {
    pub fn encode(&self) -> String { format!("{PAIRING_PREFIX}{}", serde_json::to_string(self).unwrap_or_default()) }

    /// A scanned code, or `None` for any code that is not a well-formed pairing of this protocol.
    pub fn decode(text: &str) -> Option<Self> {
        let pairing: Self = serde_json::from_str(text.strip_prefix(PAIRING_PREFIX)?).ok()?;
        let valid = pairing.fingerprint.len() == 64 && pairing.fingerprint.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            && valid_code(&pairing.code) && pairing.port != 0 && !pairing.addresses.is_empty() && pairing.addresses.len() <= 8
            && pairing.addresses.iter().all(|address| address.parse::<std::net::IpAddr>().is_ok()) && !pairing.name.is_empty() && pairing.name.chars().count() <= 80;
        valid.then_some(pairing)
    }
}

/// The alphabet of pairing codes: no letters that are easy to mistake for one another.
pub const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
pub const CODE_LENGTH: usize = 10;

pub fn valid_code(code: &str) -> bool { code.len() == CODE_LENGTH && code.bytes().all(|byte| CODE_ALPHABET.contains(&byte)) }

/// A device name as the Mac shows it in its dialog and its list: at most 60 characters, no control characters.
pub fn valid_device_name(name: &str) -> bool {
    let count = name.chars().count();
    (1..=60).contains(&count) && name == name.trim() && !name.chars().any(char::is_control)
}

/// Ids the phone makes up for itself and the Mac for its shared folders and itself: 16 to 64 of `[a-z0-9-]`.
pub fn valid_id(id: &str) -> bool { (16..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-') }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_paths_inside_a_shared_folder_pass() {
        assert_eq!(split_relative(""), Ok(vec![]));
        assert_eq!(split_relative("notes/2026/读书笔记.md"), Ok(vec!["notes", "2026", "读书笔记.md"]));
        for path in ["/etc/passwd", "../x.md", "a/../b.md", "a/./b.md", "a//b.md", "a/", "/", ".git/config", "a/.hidden.md", "a\\b.md", "C:x.md", "a\0b", "a/\u{7}b", ".mino-backup-a.md-1.bak"] {
            assert_eq!(split_relative(path), Err(codes::OUT_OF_SCOPE), "{path:?}");
        }
        assert!(split_relative(&vec!["a"; MAX_PATH_PARTS + 1].join("/")).is_err());
        assert!(split_relative(&"a".repeat(MAX_PATH_BYTES + 1)).is_err());
        assert!(split_relative(&vec!["a"; MAX_PATH_PARTS].join("/")).is_ok());
    }

    #[test]
    fn image_references_resolve_inside_the_shared_folder_only() {
        assert_eq!(resolve_reference("notes/a.md", "assets/x.png").as_deref(), Some("notes/assets/x.png"));
        assert_eq!(resolve_reference("notes/a.md", "./assets/x.png").as_deref(), Some("notes/assets/x.png"));
        assert_eq!(resolve_reference("notes/deep/a.md", "../images/x.png").as_deref(), Some("notes/images/x.png"));
        assert_eq!(resolve_reference("a.md", "x.png").as_deref(), Some("x.png"));
        for (document, reference) in [("a.md", "../x.png"), ("notes/a.md", "../../x.png"), ("a.md", "/Users/x.png"), ("a.md", "https://example.com/x.png"), ("a.md", "data:image/png;base64,AA"), ("a.md", ""), ("a.md", ".hidden/x.png"), ("a.md", "a\\b.png"), ("notes/a.md", "..")] {
            assert_eq!(resolve_reference(document, reference), None, "{document} {reference}");
        }
    }

    #[test]
    fn a_pairing_code_round_trips_and_nothing_else_decodes() {
        let pairing = Pairing { protocol: PROTOCOL_VERSION, name: "Bobby 的 MacBook".into(), addresses: vec!["192.168.1.8".into(), "fe80::1".into()], port: 47615, fingerprint: "a".repeat(64), code: "ABCDEFGHJK".into() };
        assert_eq!(Pairing::decode(&pairing.encode()), Some(pairing.clone()));
        assert_eq!(Pairing::decode("https://example.com"), None);
        let broken = |change: fn(&mut Pairing)| { let mut copy = pairing.clone(); change(&mut copy); Pairing::decode(&copy.encode()) };
        assert_eq!(broken(|p| p.fingerprint = "A".repeat(64)), None);
        assert_eq!(broken(|p| p.code = "abcdefghjk".into()), None);
        assert_eq!(broken(|p| p.code = "ABCDEFGHJ0".into()), None);
        assert_eq!(broken(|p| p.addresses = vec!["example.com".into()]), None);
        assert_eq!(broken(|p| p.addresses = vec![]), None);
        assert_eq!(broken(|p| p.port = 0), None);
    }

    #[test]
    fn names_and_ids_are_checked() {
        assert!(valid_device_name("小米 14") && !valid_device_name("") && !valid_device_name(" a") && !valid_device_name("a\nb") && !valid_device_name(&"a".repeat(61)));
        assert!(valid_id("0123456789abcdef") && !valid_id("short") && !valid_id("0123456789ABCDEF") && !valid_id(&"a".repeat(65)));
    }

    #[test]
    fn requests_use_camel_case_field_names() {
        let request = RangeRequest { root: "r".into(), path: "a.pdf".into(), revision: "x".into(), offset: 1, length: 2 };
        assert_eq!(serde_json::to_value(&request).unwrap(), serde_json::json!({"root": "r", "path": "a.pdf", "revision": "x", "offset": 1, "length": 2}));
        assert_eq!(serde_json::from_str::<ListRequest>(r#"{"root":"r","path":""}"#).unwrap().offset, 0);
    }
}
