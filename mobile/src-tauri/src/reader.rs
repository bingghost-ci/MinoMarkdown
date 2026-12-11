//! What the page asks of the Rust side (T144, T148): the Macs on the Wi-Fi, pairing with one by the password set on
//! it, the paired Macs, reading from one of them, and the offline copies. The page never sees a key or a
//! certificate; it names a Mac by its id and an operation from a fixed, read-only list.

use crate::client::{self, Endpoint, UNREACHABLE};
use crate::offline::{self, Listed, Meta, Offline};
use crate::store::{self, Computer, Record};
use mino_remote_protocol::{PairReply, PairRequest, DEFAULT_PORT};
use serde::Serialize;
use std::{collections::HashMap, path::PathBuf, sync::{Arc, Mutex}, time::Duration};
use tauri::{AppHandle, Manager, Runtime};

/// Pairing: the Mac checks the password with a slow hash.
const PAIR_TIMEOUT: Duration = Duration::from_secs(20);
/// Long enough for `watch`, which answers after 25 s with nothing.
const WATCH_TIMEOUT: Duration = Duration::from_secs(40);
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// How long trying a place may take when looking for a Mac.
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
/// How long Bonjour is asked when the known addresses fail, and when the page looks for Macs to pair with.
const DISCOVERY_SECONDS: u32 = 3;
/// What the page may ask a Mac. All are read-only; pairing has its own command. The first answer JSON, the second
/// the bytes of a file (a piece of a PDF, an image a document shows).
pub const OPERATIONS: &[&str] = &["info", "list", "file", "search", "watch", "trash"];
pub const BYTE_OPERATIONS: &[&str] = &["range", "image"];

/// Seals and unseals keys: the Android Keystore on a phone, nothing elsewhere (tests and development).
pub trait Sealer: Send + Sync {
    fn seal(&self, plain: &str) -> Result<String, String>;
    fn unseal(&self, sealed: &str) -> Result<String, String>;
}

/// For the Rust tests and the desktop development build only; never used on a phone.
#[cfg(not(target_os = "android"))]
pub struct Unsealed;
#[cfg(not(target_os = "android"))]
impl Sealer for Unsealed {
    fn seal(&self, plain: &str) -> Result<String, String> { Ok(format!("plain:{plain}")) }
    fn unseal(&self, sealed: &str) -> Result<String, String> { sealed.strip_prefix("plain:").map(str::to_owned).ok_or_else(|| "KEYSTORE_FAILED".into()) }
}

#[cfg(target_os = "android")]
struct Keystore<R: Runtime>(AppHandle<R>);
#[cfg(target_os = "android")]
impl<R: Runtime> Sealer for Keystore<R> {
    fn seal(&self, plain: &str) -> Result<String, String> { self.0.state::<mino_reader_device::Device<R>>().seal(plain) }
    fn unseal(&self, sealed: &str) -> Result<String, String> {
        if sealed.starts_with("plain:") { return Err("KEYSTORE_FAILED".into()); }
        self.0.state::<mino_reader_device::Device<R>>().unseal(sealed)
    }
}

pub fn sealer<R: Runtime>(_app: &AppHandle<R>) -> Box<dyn Sealer> {
    #[cfg(target_os = "android")]
    return Box::new(Keystore(_app.clone()));
    #[cfg(not(target_os = "android"))]
    Box::new(Unsealed)
}

/// Looks for Macs with Bonjour, as `(id, name, address, port)`; blocks for seconds. Tests give their own.
pub type Finder = Arc<dyn Fn() -> Vec<(String, String, String, u16)> + Send + Sync>;

/// The Macs Bonjour finds now. Nothing off Android.
fn discover<R: Runtime>(_app: &AppHandle<R>) -> Vec<(String, String, String, u16)> {
    #[cfg(target_os = "android")]
    {
        let found = _app.state::<mino_reader_device::Device<R>>().discover(DISCOVERY_SECONDS, mino_remote_protocol::SERVICE_TYPE).unwrap_or_default();
        return found.into_iter().flat_map(|mac| mac.addresses.into_iter().map(move |address| (mac.id.clone(), mac.name.clone(), address, mac.port))).collect();
    }
    #[cfg(not(target_os = "android"))]
    { let _ = DISCOVERY_SECONDS; Vec::new() }
}

fn device_name<R: Runtime>(_app: &AppHandle<R>) -> String {
    #[cfg(target_os = "android")]
    if let Some(name) = _app.state::<mino_reader_device::Device<R>>().device_name() {
        let name: String = name.chars().filter(|character| !character.is_control()).take(64).collect();
        if mino_remote_protocol::valid_device_name(&name) { return name; }
    }
    "Android".into()
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    // The same system randomness TLS uses.
    if client::provider().secure_random.fill(&mut bytes).is_err() { return format!("phone-{:016x}", std::process::id()); }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn now_seconds() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_secs()).unwrap_or(0) }

/// The paired Macs and, for each, the place it answered at in this run of the app with its unsealed key.
pub struct Reader { path: PathBuf, record: Mutex<Record>, live: Mutex<HashMap<String, (Endpoint, String)>>, offline: Offline }

/// The answers that mean the Mac is not there now (asleep, Mino closed, another network), so a copy may stand in.
fn away(code: &str) -> bool { code == UNREACHABLE || code == client::CERTIFICATE_MISMATCH }

/// An offline copy of a document (T146): what `file` answered, and when, in seconds since 1970.
#[derive(Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OfflineCopy { pub saved: u64, pub document: serde_json::Value }

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ComputerView { pub id: String, pub name: String, pub address: Option<String> }

/// A Mac Bonjour finds on the Wi-Fi now: `address` is the one to pair at, `paired` whether this phone already is.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Nearby { pub id: String, pub name: String, pub address: String, pub paired: bool }

/// What the page tells about a document it reads, for the list of offline copies: the Mac's and the folder's names.
#[derive(serde::Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Label { pub computer: String, pub root_name: String }

/// A document copy named by the page, to delete.
#[derive(serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Place { pub id: String, pub root: String, pub path: String }

/// An address as the page shows it and the user types it: `[v6]:port` for IPv6.
fn address_text(address: &str, port: u16) -> String { if address.contains(':') { format!("[{address}]:{port}") } else { format!("{address}:{port}") } }

/// A name from the Mac or the page, cut to what a list shows, without control characters.
fn plain_name(name: &str) -> String { name.chars().filter(|character| !character.is_control()).take(80).collect() }

fn view_of(computer: &Computer) -> ComputerView {
    let address = computer.last_address.as_ref().map(|address| address_text(address, computer.last_port.unwrap_or(computer.port)));
    ComputerView { id: computer.id.clone(), name: computer.name.clone(), address }
}

impl Reader {
    pub fn open(directory: PathBuf) -> Self {
        let path = store::record_path(&directory);
        let record = Record::load(&path, random_id);
        Self { path, record: Mutex::new(record), live: Mutex::new(HashMap::new()), offline: Offline::new(directory.join("offline"), offline::LIMIT_BYTES) }
    }

    fn update<T>(&self, change: impl FnOnce(&mut Record) -> Result<T, String>) -> Result<T, String> {
        let mut record = self.record.lock().map_err(|_| "IO_ERROR")?;
        let mut next = record.clone();
        let result = change(&mut next)?;
        next.save(&self.path)?;
        *record = next;
        Ok(result)
    }

    fn computer(&self, id: &str) -> Result<Computer, String> { self.record.lock().map_err(|_| "IO_ERROR")?.get(id).cloned() }

    pub fn computers(&self) -> Vec<ComputerView> { self.record.lock().map(|record| record.computers.iter().map(view_of).collect()).unwrap_or_default() }

    /// Pairs with the Mac at `typed` (an address, with or without its port) by the password set on it. The Mac's
    /// certificate is taken as it presents it, and trusted alone from then on. Pairing again with a Mac already
    /// paired replaces what was kept (a new key, and the certificate it has now).
    pub async fn pair(&self, typed: &str, password: &str, name: String, sealer: &dyn Sealer) -> Result<ComputerView, String> {
        let (address, port) = store::parse_address(typed, DEFAULT_PORT)?;
        if !mino_remote_protocol::valid_password(password) { return Err("WRONG_PASSWORD".into()); }
        let device_id = self.record.lock().map_err(|_| "IO_ERROR")?.device_id.clone();
        let request = serde_json::to_vec(&PairRequest { password: password.to_owned(), device_name: name, device_id }).map_err(|_| "IO_ERROR")?;
        let (answer, fingerprint) = client::post_first(&address, port, "pair", request, PAIR_TIMEOUT).await?;
        let reply: PairReply = serde_json::from_slice(&answer.body).map_err(|_| "IO_ERROR")?;
        if !valid_reply(&reply) { return Err("IO_ERROR".into()); }
        let computer = Computer {
            id: reply.computer_id.clone(), name: reply.computer_name, addresses: vec![address.clone()], port,
            fingerprint: fingerprint.clone(), key: sealer.seal(&reply.key)?, last_address: Some(address.clone()), last_port: Some(port), manual: None, paired_at: now_seconds(),
        };
        let view = view_of(&computer);
        self.update(|record| record.put(computer))?;
        if let Ok(mut live) = self.live.lock() { live.insert(reply.computer_id, (Endpoint { address, port, fingerprint }, reply.key)); }
        Ok(view)
    }

    /// The Macs Bonjour finds now, one entry each, at an IPv4 address when it has one.
    pub async fn nearby(&self, finder: Finder) -> Vec<Nearby> {
        let found = tauri::async_runtime::spawn_blocking(move || finder()).await.unwrap_or_default();
        let paired: Vec<String> = self.computers().into_iter().map(|computer| computer.id).collect();
        let mut nearby: Vec<Nearby> = Vec::new();
        for (id, name, address, port) in found {
            if !mino_remote_protocol::valid_id(&id) { continue; }
            let text = address_text(&address, port);
            match nearby.iter_mut().find(|known| known.id == id) {
                Some(known) => if known.address.starts_with('[') && !address.contains(':') { known.address = text; },
                None => nearby.push(Nearby { paired: paired.contains(&id), id, name: plain_name(&name), address: text }),
            }
        }
        nearby
    }

    pub fn forget(&self, id: &str) -> Result<(), String> {
        if let Ok(mut live) = self.live.lock() { live.remove(id); }
        self.offline.forget(id);
        self.update(|record| { record.forget(id); Ok(()) })
    }

    /// Remembers an address the user typed and tries it at once.
    pub async fn set_address(&self, finder: Finder, id: &str, typed: &str, sealer: &dyn Sealer) -> Result<ComputerView, String> {
        let port = self.computer(id)?.port;
        let manual = store::parse_address(typed, port)?;
        self.update(|record| { record.get_mut(id)?.manual = Some(manual); Ok(()) })?;
        if let Ok(mut live) = self.live.lock() { live.remove(id); }
        self.find(finder, id, sealer).await?;
        Ok(view_of(&self.computer(id)?))
    }

    /// Where the Mac answers now, trying the places in `store::candidates` in turn; the one that answers is
    /// remembered. A place whose certificate is another one is skipped: it is not this Mac.
    async fn find(&self, finder: Finder, id: &str, sealer: &dyn Sealer) -> Result<(Endpoint, String), String> {
        let computer = self.computer(id)?;
        let key = sealer.unseal(&computer.key)?;
        let probe = |address: String, port: u16| {
            let endpoint = Endpoint { address, port, fingerprint: computer.fingerprint.clone() };
            let key = key.clone();
            async move { client::post(&endpoint, "info", Some(&key), b"{}".to_vec(), PROBE_TIMEOUT).await.map(|_| endpoint) }
        };
        let mut last_error = UNREACHABLE.to_owned();
        let mut tried = Vec::new();
        for round in 0..2 {
            // Bonjour only when what is known fails: it takes seconds.
            let found: Vec<(String, u16)> = if round == 0 { Vec::new() } else {
                let (finder, wanted) = (finder.clone(), computer.id.clone());
                tauri::async_runtime::spawn_blocking(move || finder()).await.unwrap_or_default().into_iter().filter(|(found, ..)| *found == wanted).map(|(_, _, address, port)| (address, port)).collect()
            };
            for (address, port) in store::candidates(&computer, &found) {
                if tried.contains(&(address.clone(), port)) { continue; }
                tried.push((address.clone(), port));
                match probe(address.clone(), port).await {
                    Ok(endpoint) => {
                        let _ = self.update(|record| { let stored = record.get_mut(id)?; stored.last_address = Some(address); stored.last_port = Some(port); Ok(()) });
                        if let Ok(mut live) = self.live.lock() { live.insert(id.to_owned(), (endpoint.clone(), key.clone())); }
                        return Ok((endpoint, key));
                    }
                    Err(code) if code == UNREACHABLE || code == client::CERTIFICATE_MISMATCH => last_error = code,
                    // The Mac answered: removed, or of another version. Looking further would not help.
                    Err(code) => return Err(code),
                }
            }
        }
        Err(last_error)
    }

    /// One read-only request to a Mac, its answer read as JSON. `label` names the Mac and the folder of a
    /// document read, for the list of offline copies.
    pub async fn request(&self, finder: Finder, id: &str, operation: &str, body: &serde_json::Value, label: Option<Label>, sealer: &dyn Sealer) -> Result<serde_json::Value, String> {
        if !OPERATIONS.contains(&operation) { return Err("INVALID_REQUEST".into()); }
        // A folder listing is kept, and given back while the Mac is away, so the tree of a shared folder can be walked offline.
        let listing = (operation == "list").then(|| (body["root"].as_str().unwrap_or_default(), body["path"].as_str().unwrap_or_default(), body["offset"].as_u64().unwrap_or(0)));
        let answer = match self.exchange(finder, id, operation, serde_json::to_vec(body).map_err(|_| "INVALID_REQUEST")?, sealer).await {
            Ok(answer) => answer,
            Err(code) if away(&code) => {
                let kept = listing.and_then(|(root, path, offset)| self.offline.read_listing(id, root, path, offset));
                return kept.and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or(code);
            }
            Err(code) => return Err(code),
        };
        let value: serde_json::Value = serde_json::from_slice(&answer.body).map_err(|_| "IO_ERROR")?;
        if let Some((root, path, offset)) = listing { self.offline.keep_listing(id, root, path, offset, &answer.body); }
        // A document with text is kept for reading offline; a PDF is read a piece at a time and is not.
        if let (true, Some(root), Some(path)) = (operation == "file" && value["text"].is_string(), body["root"].as_str(), body["path"].as_str()) {
            let saved = now_seconds();
            let label = label.unwrap_or_default();
            let computer = if label.computer.trim().is_empty() { self.computer(id).map(|computer| computer.name).unwrap_or_default() } else { plain_name(&label.computer) };
            let meta = Meta { id: id.to_owned(), computer, root: root.to_owned(), root_name: plain_name(&label.root_name), path: path.to_owned(), saved };
            if let Ok(copy) = serde_json::to_vec(&OfflineCopy { saved, document: value.clone() }) { self.offline.keep_document(&meta, &copy); }
        }
        Ok(value)
    }

    /// The copy of a document kept when it was last read, for when its Mac is away.
    pub fn offline_document(&self, id: &str, root: &str, path: &str) -> Option<OfflineCopy> {
        serde_json::from_slice(&self.offline.read_document(id, root, path)?).ok()
    }

    pub fn offline_list(&self) -> Vec<Listed> { self.offline.list() }

    pub fn offline_delete(&self, places: Vec<Place>) { self.offline.delete(&places.into_iter().map(|place| (place.id, place.root, place.path)).collect::<Vec<_>>()) }

    pub fn offline_clear(&self) { self.offline.clear() }

    /// An image the document `owner` shows, kept for reading offline with that document; from that copy when the
    /// Mac is away.
    pub async fn image(&self, finder: Finder, id: &str, root: &str, owner: &str, path: &str, sealer: &dyn Sealer) -> Result<Vec<u8>, String> {
        let body = serde_json::to_value(mino_remote_protocol::FileRequest { root: root.to_owned(), path: path.to_owned() }).map_err(|_| "INVALID_REQUEST")?;
        match self.bytes(finder, id, "image", &body, sealer).await {
            Ok(bytes) => { self.offline.keep_image(id, root, owner, path, &bytes); Ok(bytes) }
            Err(code) if away(&code) => self.offline.read_image(id, root, owner, path).ok_or(code),
            Err(code) => Err(code),
        }
    }

    /// One read-only request whose answer is the bytes of a file.
    pub async fn bytes(&self, finder: Finder, id: &str, operation: &str, body: &serde_json::Value, sealer: &dyn Sealer) -> Result<Vec<u8>, String> {
        if !BYTE_OPERATIONS.contains(&operation) { return Err("INVALID_REQUEST".into()); }
        Ok(self.exchange(finder, id, operation, serde_json::to_vec(body).map_err(|_| "INVALID_REQUEST")?, sealer).await?.body)
    }

    /// One of the Mac app's own fonts or paper layers (T145), kept in `cache` once fetched: the phone carries only the
    /// fonts of the default styles. The Mac decides which paths it serves; here a path only has to make a safe file name.
    pub async fn asset(&self, finder: Finder, id: &str, path: &str, cache: &std::path::Path, sealer: &dyn Sealer) -> Result<Vec<u8>, String> {
        let name = cached_asset_name(path).ok_or("OUT_OF_SCOPE")?;
        let file = cache.join(name);
        if let Ok(bytes) = std::fs::read(&file) { return Ok(bytes); }
        let body = serde_json::to_vec(&mino_remote_protocol::AssetRequest { path: path.to_owned() }).map_err(|_| "INVALID_REQUEST")?;
        let bytes = self.exchange(finder, id, "asset", body, sealer).await?.body;
        // Only a file of the kind its name says is kept: anything else would be served from the cache for good.
        let signature: &[u8] = if name.ends_with(".woff2") { b"wOF2" } else { b"\x89PNG" };
        if !bytes.starts_with(signature) { return Err("ASSET_NOT_FOUND".into()); }
        // A file name made of the content's hash cannot hold the wrong bytes for long; a failed write only costs a refetch.
        let partial = cache.join(format!(".{name}.partial"));
        if std::fs::create_dir_all(cache).and_then(|_| std::fs::write(&partial, &bytes)).and_then(|_| std::fs::rename(&partial, &file)).is_err() { let _ = std::fs::remove_file(&partial); }
        Ok(bytes)
    }

    /// Sends one request. When the place the Mac answered at stops answering, it is looked for again once.
    async fn exchange(&self, finder: Finder, id: &str, operation: &str, body: Vec<u8>, sealer: &dyn Sealer) -> Result<client::Answer, String> {
        let timeout = if operation == "watch" { WATCH_TIMEOUT } else { READ_TIMEOUT };
        let known = self.live.lock().map_err(|_| "IO_ERROR")?.get(id).cloned();
        let answer = match known {
            Some((endpoint, key)) => match client::post(&endpoint, operation, Some(&key), body.clone(), timeout).await {
                Err(code) if code == UNREACHABLE => None,
                other => Some(other),
            },
            None => None,
        };
        let answer = match answer {
            Some(answer) => answer,
            None => {
                let (endpoint, key) = self.find(finder, id, sealer).await?;
                client::post(&endpoint, operation, Some(&key), body, timeout).await
            }
        }?;
        Ok(answer)
    }
}

/// What a Mac answers a pairing with must be fit to keep: its id names files of the offline cache and its key goes
/// into a request header, so an answer that is not the Mac's own (or a broken one) is refused before anything is stored.
fn valid_reply(reply: &PairReply) -> bool {
    mino_remote_protocol::valid_id(&reply.computer_id) && mino_remote_protocol::valid_device_name(&reply.computer_name)
        && (1..=128).contains(&reply.key.len()) && reply.key.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// The file name a fetched asset is cached under: the last part of `/assets/<name>.woff2` or `.png`, a plain name.
fn cached_asset_name(path: &str) -> Option<&str> {
    let name = path.strip_prefix("/assets/")?;
    let plain = !name.is_empty() && !name.starts_with('.') && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
    (plain && (name.ends_with(".woff2") || name.ends_with(".png"))).then_some(name)
}

// Commands. Each one names a Mac by id; none takes a key, a fingerprint or a path outside the protocol's rules.

#[tauri::command]
pub fn reader_computers(reader: tauri::State<'_, Reader>) -> Vec<ComputerView> { reader.computers() }

/// Pairs with the Mac at an address (from `reader_nearby`, or typed) by the password set on it.
#[tauri::command]
pub async fn reader_pair<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, address: String, password: String) -> Result<ComputerView, String> {
    let name = { let app = app.clone(); tauri::async_runtime::spawn_blocking(move || device_name(&app)).await.unwrap_or_else(|_| "Android".into()) };
    let sealer = sealer(&app);
    reader.pair(&address, &password, name, sealer.as_ref()).await
}

/// The Macs on the Wi-Fi now; takes a few seconds.
#[tauri::command]
pub async fn reader_nearby<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>) -> Result<Vec<Nearby>, String> { Ok(reader.nearby(finder(&app)).await) }

#[tauri::command]
pub fn reader_forget(reader: tauri::State<'_, Reader>, id: String) -> Result<(), String> { reader.forget(&id) }

#[tauri::command]
pub async fn reader_set_address<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, id: String, address: String) -> Result<ComputerView, String> {
    let sealer = sealer(&app);
    reader.set_address(finder(&app), &id, &address, sealer.as_ref()).await
}

#[tauri::command]
pub async fn reader_request<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, id: String, operation: String, body: serde_json::Value, label: Option<Label>) -> Result<serde_json::Value, String> {
    let sealer = sealer(&app);
    reader.request(finder(&app), &id, &operation, &body, label, sealer.as_ref()).await
}

/// A piece of a PDF the Mac shares, which must still be the revision the page read.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn reader_range<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, id: String, root: String, path: String, revision: String, offset: u64, length: u64) -> Result<tauri::ipc::Response, String> {
    let body = serde_json::to_value(mino_remote_protocol::RangeRequest { root, path, revision, offset, length }).map_err(|_| "INVALID_REQUEST")?;
    let sealer = sealer(&app);
    reader.bytes(finder(&app), &id, "range", &body, sealer.as_ref()).await.map(tauri::ipc::Response::new)
}

/// An image a document shows: `reference` is the decoded address written in `document`, read against its folder
/// by the protocol's own rule, so it cannot name anything outside the shared folder. `owner` is the document shown,
/// whose offline copy the image is kept with.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn reader_image<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, id: String, root: String, document: String, reference: String, owner: String) -> Result<tauri::ipc::Response, String> {
    let path = mino_remote_protocol::resolve_reference(&document, &reference).ok_or("OUT_OF_SCOPE")?;
    let sealer = sealer(&app);
    reader.image(finder(&app), &id, &root, &owner, &path, sealer.as_ref()).await.map(tauri::ipc::Response::new)
}

/// The offline copy of a document (T146), asked for after the Mac did not answer.
#[tauri::command]
pub fn reader_offline(reader: tauri::State<'_, Reader>, id: String, root: String, path: String) -> Option<OfflineCopy> { reader.offline_document(&id, &root, &path) }

/// The offline copies, newest first (T148).
#[tauri::command]
pub fn reader_offline_list(reader: tauri::State<'_, Reader>) -> Vec<Listed> { reader.offline_list() }

/// Deletes the offline copies of these documents, with their images.
#[tauri::command]
pub fn reader_offline_delete(reader: tauri::State<'_, Reader>, places: Vec<Place>) { reader.offline_delete(places) }

/// Deletes every offline copy.
#[tauri::command]
pub fn reader_offline_clear(reader: tauri::State<'_, Reader>) { reader.offline_clear() }

/// A font, a paper layer or a PDF data file: from the app itself when it carries it, else from the cache or the Mac `id`.
#[tauri::command]
pub async fn reader_asset<R: Runtime>(app: AppHandle<R>, reader: tauri::State<'_, Reader>, id: Option<String>, path: String) -> Result<tauri::ipc::Response, String> {
    // For a path it does not hold the resolver answers with the entry page, as a web server would for an app with
    // client-side routes; no asset asked for here is HTML, so that answer means the app does not carry the file.
    if let Some(asset) = app.asset_resolver().get(path.clone()).filter(|asset| asset.mime_type != "text/html") { return Ok(tauri::ipc::Response::new(asset.bytes)); }
    let id = id.ok_or("ASSET_NOT_FOUND")?;
    let cache = app.path().app_cache_dir().map_err(|_| "IO_ERROR")?.join("assets");
    let sealer = sealer(&app);
    reader.asset(finder(&app), &id, &path, &cache, sealer.as_ref()).await.map(tauri::ipc::Response::new)
}

fn finder<R: Runtime>(app: &AppHandle<R>) -> Finder { let app = app.clone(); Arc::new(move || discover(&app)) }

pub fn manage<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let directory = app.path().app_data_dir().map_err(|_| "IO_ERROR")?;
    app.manage(Reader::open(directory));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::fake;
    use std::sync::atomic::{AtomicBool, Ordering};

    const MAC: &str = "0123456789abcdef01234567";
    const PASSWORD: &str = "书房 1234";

    /// A Mac that pairs a phone sending `PASSWORD`, then answers `info` and `list` to its key only. `removed` makes
    /// it forget the phone, as the settings page does.
    async fn mac(removed: Arc<AtomicBool>) -> (u16, String) {
        fake::serve(move |request| match request.operation.as_str() {
            "pair" if request.body.contains(&format!("\"password\":\"{PASSWORD}\"")) && request.body.contains("\"deviceName\":\"Pixel 6\"") => (200, format!(r#"{{"key":"secret-key","computerId":"{MAC}","computerName":"书房的 Mac"}}"#)),
            "pair" => (403, "WRONG_PASSWORD".into()),
            _ if request.key.as_deref() != Some("secret-key") || removed.load(Ordering::SeqCst) => (401, "UNAUTHORIZED".into()),
            "info" => (200, r#"{"name":"书房的 Mac","roots":[]}"#.into()),
            "list" => (200, format!(r#"{{"echo":{}}}"#, request.body)),
            "image" => (200, "PNGBYTES".into()),
            "file" => (200, r#"{"kind":"markdown","size":2,"revision":"r1","text":"标题"}"#.into()),
            "asset" if request.body.contains("/assets/a-1.woff2") && !removed.load(Ordering::SeqCst) => (200, "wOF2".into()),
            "asset" if request.body.contains("/assets/page.woff2") => (200, "<!doctype html>".into()),
            _ => (400, "INVALID_REQUEST".into()),
        }).await
    }

    fn reader(name: &str) -> (Reader, PathBuf) {
        let directory = std::env::temp_dir().join(format!("mino-reader-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        (Reader::open(directory.clone()), directory)
    }
    fn nothing_found() -> Finder { Arc::new(Vec::new) }
    async fn paired(reader: &Reader, port: u16) -> ComputerView { reader.pair(&format!("127.0.0.1:{port}"), PASSWORD, "Pixel 6".into(), &Unsealed).await.unwrap() }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_pairing_answer_that_is_not_fit_to_keep_is_refused() {
        let (port, _) = fake::serve(|_| (200, r#"{"key":"k\r\nx-evil: 1","computerId":"../../escape","computerName":""}"#.into())).await;
        let (reader, directory) = reader("bad-reply");
        assert_eq!(reader.pair(&format!("127.0.0.1:{port}"), PASSWORD, "Pixel 6".into(), &Unsealed).await.unwrap_err(), "IO_ERROR");
        assert!(reader.computers().is_empty());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pairs_by_password_pins_the_certificate_keeps_the_key_sealed_and_reads_until_removed() {
        let removed = Arc::new(AtomicBool::new(false));
        let (port, fingerprint) = mac(removed.clone()).await;
        let (reader, directory) = reader("pair");
        let view = paired(&reader, port).await;
        assert_eq!(view, ComputerView { id: MAC.into(), name: "书房的 Mac".into(), address: Some(format!("127.0.0.1:{port}")) });
        let stored = std::fs::read_to_string(store::record_path(&directory)).unwrap();
        assert!(stored.contains("plain:secret-key"), "the test sealer marks what it sealed");
        assert!(!stored.contains("\"secret-key\"") && !stored.contains(PASSWORD));
        assert!(stored.contains(&fingerprint), "the certificate the Mac presented is pinned");

        let listed = reader.request(nothing_found(), MAC, "list", &serde_json::json!({ "root": "r", "path": "" }), None, &Unsealed).await.unwrap();
        assert_eq!(listed["echo"]["root"], "r");
        assert_eq!(reader.request(nothing_found(), MAC, "pair", &serde_json::json!({}), None, &Unsealed).await.unwrap_err(), "INVALID_REQUEST");

        // A new start of the app has only the file: it finds the Mac at its last address with the sealed key.
        let again = Reader::open(directory.clone());
        assert_eq!(again.computers(), vec![view]);
        assert!(again.request(nothing_found(), MAC, "info", &serde_json::json!({}), None, &Unsealed).await.is_ok());

        // Another certificate at the same place is not this Mac.
        let pinned_elsewhere = Reader::open(directory.clone());
        pinned_elsewhere.update(|record| { record.get_mut(MAC)?.fingerprint = "0".repeat(64); Ok(()) }).unwrap();
        assert_eq!(pinned_elsewhere.request(nothing_found(), MAC, "info", &serde_json::json!({}), None, &Unsealed).await.unwrap_err(), client::CERTIFICATE_MISMATCH);
        paired(&pinned_elsewhere, port).await;

        removed.store(true, Ordering::SeqCst);
        assert_eq!(again.request(nothing_found(), MAC, "info", &serde_json::json!({}), None, &Unsealed).await.unwrap_err(), "UNAUTHORIZED");
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_wrong_password_or_address_does_not_pair() {
        let (port, _) = mac(Arc::new(AtomicBool::new(false))).await;
        let (reader, directory) = reader("refuse");
        assert_eq!(reader.pair(&format!("127.0.0.1:{port}"), "wrong password", "Pixel 6".into(), &Unsealed).await.unwrap_err(), "WRONG_PASSWORD");
        assert_eq!(reader.pair(&format!("127.0.0.1:{port}"), "123", "Pixel 6".into(), &Unsealed).await.unwrap_err(), "WRONG_PASSWORD", "too short to be any password");
        assert_eq!(reader.pair("mac.local", PASSWORD, "Pixel 6".into(), &Unsealed).await.unwrap_err(), "INVALID_ADDRESS");
        let closed = { let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); listener.local_addr().unwrap().port() };
        assert_eq!(reader.pair(&format!("127.0.0.1:{closed}"), PASSWORD, "Pixel 6".into(), &Unsealed).await.unwrap_err(), UNREACHABLE);
        assert!(reader.computers().is_empty());
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn macs_nearby_are_listed_once_each_and_marked_when_paired() {
        let (port, _) = mac(Arc::new(AtomicBool::new(false))).await;
        let (reader, directory) = reader("nearby");
        paired(&reader, port).await;
        let found: Finder = Arc::new(|| vec![
            (MAC.into(), "书房的 Mac".into(), "fd00::1".into(), 47615), (MAC.into(), "书房的 Mac".into(), "192.168.1.8".into(), 47615),
            ("another-mac-0000000000".into(), "客厅\u{7}的 Mac".into(), "192.168.1.9".into(), 50000), ("bad id".into(), "x".into(), "192.168.1.10".into(), 1),
        ]);
        assert_eq!(reader.nearby(found).await, vec![
            Nearby { id: MAC.into(), name: "书房的 Mac".into(), address: "192.168.1.8:47615".into(), paired: true },
            Nearby { id: "another-mac-0000000000".into(), name: "客厅的 Mac".into(), address: "192.168.1.9:50000".into(), paired: false },
        ]);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_mac_that_moved_is_found_by_bonjour_or_a_typed_address() {
        let (port, _) = mac(Arc::new(AtomicBool::new(false))).await;
        let (reader, directory) = reader("moved");
        paired(&reader, port).await;
        // The Mac is no longer where it was paired; nothing else is known.
        reader.update(|record| { let mac = record.get_mut(MAC)?; mac.addresses = vec!["192.0.2.1".into()]; mac.last_address = None; Ok(()) }).unwrap();
        let fresh = Reader::open(directory.clone());
        assert_eq!(fresh.request(nothing_found(), MAC, "info", &serde_json::json!({}), None, &Unsealed).await.unwrap_err(), UNREACHABLE);
        // Bonjour finds it, but only under its own id.
        let elsewhere: Finder = Arc::new(move || vec![("another-mac-00000000000".into(), "x".into(), "127.0.0.1".into(), 1), (MAC.into(), "书房的 Mac".into(), "127.0.0.1".into(), port)]);
        assert!(fresh.request(elsewhere, MAC, "info", &serde_json::json!({}), None, &Unsealed).await.is_ok());
        assert_eq!(fresh.computers()[0].address, Some(format!("127.0.0.1:{port}")));

        let typed = Reader::open(directory.clone());
        typed.update(|record| { record.get_mut(MAC)?.last_address = None; Ok(()) }).unwrap();
        assert_eq!(typed.set_address(nothing_found(), MAC, "mac.local", &Unsealed).await.unwrap_err(), "INVALID_ADDRESS");
        let view = typed.set_address(nothing_found(), MAC, &format!("127.0.0.1:{port}"), &Unsealed).await.unwrap();
        assert_eq!(view.address, Some(format!("127.0.0.1:{port}")));
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn bytes_come_only_from_byte_operations_and_assets_are_cached() {
        let removed = Arc::new(AtomicBool::new(false));
        let (port, _) = mac(removed.clone()).await;
        let (reader, directory) = reader("bytes");
        paired(&reader, port).await;
        let image = serde_json::json!({ "root": "r", "path": "assets/a.png" });
        assert_eq!(reader.bytes(nothing_found(), MAC, "image", &image, &Unsealed).await.unwrap(), b"PNGBYTES");
        assert_eq!(reader.bytes(nothing_found(), MAC, "list", &image, &Unsealed).await.unwrap_err(), "INVALID_REQUEST");
        assert_eq!(reader.request(nothing_found(), MAC, "image", &image, None, &Unsealed).await.unwrap_err(), "INVALID_REQUEST");

        let cache = directory.join("cache");
        for path in ["/assets/../a.woff2", "/assets/.a.woff2", "/pdfjs/cmaps/x.bcmap", "/assets/a.js", "/index.html"] {
            assert_eq!(reader.asset(nothing_found(), MAC, path, &cache, &Unsealed).await.unwrap_err(), "OUT_OF_SCOPE", "{path}");
        }
        assert_eq!(reader.asset(nothing_found(), MAC, "/assets/page.woff2", &cache, &Unsealed).await.unwrap_err(), "ASSET_NOT_FOUND", "a page is not a font");
        assert_eq!(reader.asset(nothing_found(), MAC, "/assets/a-1.woff2", &cache, &Unsealed).await.unwrap(), b"wOF2");
        // The next time it comes from the cache, even when the Mac no longer answers.
        removed.store(true, Ordering::SeqCst);
        assert_eq!(reader.asset(nothing_found(), MAC, "/assets/a-1.woff2", &cache, &Unsealed).await.unwrap(), b"wOF2");
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 1, "no partial file is left behind");
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn documents_and_images_read_once_stay_readable_while_the_mac_is_away_and_can_be_deleted() {
        let (port, _) = mac(Arc::new(AtomicBool::new(false))).await;
        let (reader, directory) = reader("offline");
        paired(&reader, port).await;
        assert!(reader.offline_document(MAC, "r", "笔记/a.md").is_none());
        let label = Label { computer: "书房的 Mac".into(), root_name: "资料".into() };
        let document = reader.request(nothing_found(), MAC, "file", &serde_json::json!({ "root": "r", "path": "笔记/a.md" }), Some(label), &Unsealed).await.unwrap();
        assert_eq!(reader.image(nothing_found(), MAC, "r", "笔记/a.md", "笔记/a.png", &Unsealed).await.unwrap(), b"PNGBYTES");
        reader.request(nothing_found(), MAC, "file", &serde_json::json!({ "root": "r", "path": "b.md" }), None, &Unsealed).await.unwrap();
        let folder = reader.request(nothing_found(), MAC, "list", &serde_json::json!({ "root": "r", "path": "笔记", "offset": 0 }), None, &Unsealed).await.unwrap();
        let listed = reader.offline_list();
        assert_eq!(listed.len(), 2);
        let a = listed.iter().find(|listed| listed.meta.path == "笔记/a.md").unwrap();
        assert_eq!((a.meta.computer.as_str(), a.meta.root_name.as_str()), ("书房的 Mac", "资料"));
        let b = listed.iter().find(|listed| listed.meta.path == "b.md").unwrap();
        assert_eq!(b.meta.computer, "书房的 Mac", "without a label the Mac's name comes from the pairing");

        // The Mac is gone: a new start of the app finds it nowhere, and reads the copies.
        reader.update(|record| { let mac = record.get_mut(MAC)?; mac.addresses = vec!["192.0.2.1".into()]; mac.last_address = None; Ok(()) }).unwrap();
        let away = Reader::open(directory.clone());
        assert_eq!(away.request(nothing_found(), MAC, "file", &serde_json::json!({ "root": "r", "path": "笔记/a.md" }), None, &Unsealed).await.unwrap_err(), UNREACHABLE);
        let copy = away.offline_document(MAC, "r", "笔记/a.md").unwrap();
        assert_eq!(copy.document, document);
        assert!(copy.saved > 0);
        assert_eq!(away.image(nothing_found(), MAC, "r", "笔记/a.md", "笔记/a.png", &Unsealed).await.unwrap(), b"PNGBYTES");
        assert_eq!(away.image(nothing_found(), MAC, "r", "笔记/a.md", "笔记/b.png", &Unsealed).await.unwrap_err(), UNREACHABLE, "an image never read has no copy");
        // The folders listed are walked as they were; one never listed is not there.
        assert_eq!(away.request(nothing_found(), MAC, "list", &serde_json::json!({ "root": "r", "path": "笔记", "offset": 0 }), None, &Unsealed).await.unwrap(), folder);
        assert_eq!(away.request(nothing_found(), MAC, "list", &serde_json::json!({ "root": "r", "path": "其他", "offset": 0 }), None, &Unsealed).await.unwrap_err(), UNREACHABLE);

        away.offline_delete(vec![Place { id: MAC.into(), root: "r".into(), path: "笔记/a.md".into() }]);
        assert!(away.offline_document(MAC, "r", "笔记/a.md").is_none());
        assert_eq!(away.image(nothing_found(), MAC, "r", "笔记/a.md", "笔记/a.png", &Unsealed).await.unwrap_err(), UNREACHABLE, "its images went with it");
        assert_eq!(away.offline_list().len(), 1);
        away.offline_clear();
        assert!(away.offline_list().is_empty());
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
