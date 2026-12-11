//! The phone viewing server (T141): HTTPS on the Mac's local network addresses, read-only, for paired phones.
//!
//! Every request is `POST /v1/<operation>` with a JSON body of at most `MAX_REQUEST_BYTES` and the protocol
//! version in a header. Except `pair` (which carries the password set on the Mac), each carries a paired phone's key; without one the answer is `401
//! UNAUTHORIZED` and nothing else, no file name, no folder. Reading goes through `read`, inside a shared folder
//! named by its id. Stopping the server closes its ports and every open connection at once.

use super::{pairing::{self, Failures}, read, shares::RemoteRecord};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::{Bytes, Incoming}, header, service::service_fn, Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use mino_remote_protocol::{codes, AssetRequest, FileRequest, Info, ListRequest, PairReply, PairRequest, RangeRequest, SearchRequest, WatchReply, WatchRequest, Watched, KEY_HEADER, MAX_REQUEST_BYTES, MAX_WATCHED, PROTOCOL_VERSION, VERSION_HEADER, WATCH_SECONDS};
use std::{collections::HashMap, convert::Infallible, net::{IpAddr, SocketAddr}, path::{Path, PathBuf}, sync::{Arc, Mutex}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tokio::{net::TcpListener, sync::{watch, Semaphore}, task::JoinHandle};

/// Open connections at once; more are closed as they arrive.
const MAX_CONNECTIONS: usize = 32;
/// The TLS handshake and the request head must each arrive within this.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Requests a phone may make in one `RATE_WINDOW`, and pairing attempts from one address.
const MAX_REQUESTS: u32 = 600;
const MAX_PAIRING_REQUESTS: u32 = 20;
const RATE_WINDOW: Duration = Duration::from_secs(10);
/// A search that runs longer than this stops.
const SEARCH_TIMEOUT: Duration = Duration::from_secs(20);
/// How often `watch` looks at the files again, and how rarely `lastSeen` is written to disk.
const WATCH_INTERVAL: Duration = Duration::from_secs(1);
const SEEN_SAVE_SECONDS: u64 = 60;

/// Reads one of the app's own files by its asset path.
pub type AssetReader = Box<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;
pub type Trasher = Box<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;

/// What the server asks of the app around it. Tests give their own.
pub struct Hooks {
    /// The folders open in Mino's windows now, shared too while `share_open` is on.
    pub open_folders: Box<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// The documents open in Mino's windows now; those inside a shared or open folder are listed for the phone.
    pub open_files: Box<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// The reading settings the phone starts from.
    pub reading: Box<dyn Fn() -> serde_json::Value + Send + Sync>,
    /// One of the app's own fonts, textures or PDF data files, by the path `app_assets::allowed_path` accepts.
    pub assets: AssetReader,
    /// Told the name of a phone that has just made a request.
    pub seen: Box<dyn Fn(&str) + Send + Sync>,
    /// Told that a phone was paired, so the settings page lists it.
    pub paired: Box<dyn Fn() + Send + Sync>,
    /// Moves a file or folder inside a shared folder to the Trash, closing what Mino's windows show of it (T148).
    pub trash: Trasher,
}

/// Phone viewing's state: the record, the wrong passwords seen lately, and the rate counters.
pub struct Remote {
    record_path: PathBuf,
    record: Mutex<RemoteRecord>,
    failures: Mutex<Failures>,
    rates: Mutex<HashMap<String, (Instant, u32)>>,
    computer_name: String,
    hooks: Hooks,
}

fn now_seconds() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_secs()).unwrap_or(0) }

impl Remote {
    pub fn new(record_path: PathBuf, record: RemoteRecord, computer_name: String, hooks: Hooks) -> Self {
        Self { record_path, record: Mutex::new(record), failures: Mutex::new(Failures::default()), rates: Mutex::new(HashMap::new()), computer_name, hooks }
    }

    /// A copy of the record as it is now.
    pub fn record(&self) -> RemoteRecord { self.record.lock().map(|record| record.clone()).unwrap_or_default() }

    /// Changes the record and writes it, keeping the old one when the write fails.
    pub fn update<T>(&self, change: impl FnOnce(&mut RemoteRecord) -> T) -> Result<T, String> {
        let mut record = self.record.lock().map_err(|_| codes::IO_ERROR)?;
        let mut next = record.clone();
        let result = change(&mut next);
        next.save(&self.record_path)?;
        *record = next;
        Ok(result)
    }

    /// Counts a request against `who`'s budget.
    fn allow(&self, who: &str, limit: u32) -> Result<(), String> {
        let mut rates = self.rates.lock().map_err(|_| codes::IO_ERROR)?;
        let now = Instant::now();
        rates.retain(|_, (start, _)| now.duration_since(*start) < RATE_WINDOW);
        let entry = rates.entry(who.to_owned()).or_insert((now, 0));
        entry.1 += 1;
        if entry.1 > limit { Err(codes::TOO_MANY_REQUESTS.into()) } else { Ok(()) }
    }

    /// The phone a key belongs to. Its `lastSeen` is written at most once a minute.
    fn authorize(&self, key: Option<&str>) -> Result<pairing::Device, String> {
        let device = self.record.lock().map_err(|_| codes::IO_ERROR)?.device_for(key.unwrap_or("")).cloned().ok_or(codes::UNAUTHORIZED)?;
        let now = now_seconds();
        if now.saturating_sub(device.last_seen) >= SEEN_SAVE_SECONDS {
            let _ = self.update(|record| { if let Some(stored) = record.devices.iter_mut().find(|stored| stored.id == device.id) { stored.last_seen = now; } });
        }
        (self.hooks.seen)(&device.name);
        Ok(device)
    }

    fn folder(&self, id: &str) -> Result<PathBuf, String> {
        let open = (self.hooks.open_folders)();
        self.record.lock().map_err(|_| codes::IO_ERROR)?.folder(id, &open)
    }

    fn info(&self) -> Info {
        let record = self.record();
        let open = (self.hooks.open_folders)();
        let open_files = record.open_files(&open, &(self.hooks.open_files)());
        Info { name: self.computer_name.clone(), protocol: PROTOCOL_VERSION, computer_id: record.computer_id.clone(), reading: (self.hooks.reading)(), roots: record.roots(&open), open_files, can_delete: record.allow_delete }
    }

    /// Pairs a phone that sends the password set on the Mac; no one has to be at the Mac. After `MAX_FAILURES`
    /// wrong passwords, from any phone, every attempt is refused for a while.
    async fn pair(self: Arc<Self>, request: PairRequest) -> Result<PairReply, String> {
        if !mino_remote_protocol::valid_device_name(&request.device_name) || !mino_remote_protocol::valid_id(&request.device_id) { return Err(codes::INVALID_REQUEST.into()); }
        let password = self.record().password.ok_or(codes::PASSWORD_NOT_SET)?;
        if self.failures.lock().map_err(|_| codes::IO_ERROR)?.locked(Instant::now()) { return Err(codes::TOO_MANY_REQUESTS.into()); }
        let typed = request.password.clone();
        if !blocking(move || Ok(password.matches(&typed))).await? {
            self.failures.lock().map_err(|_| codes::IO_ERROR)?.failed(Instant::now());
            return Err(codes::WRONG_PASSWORD.into());
        }
        if let Ok(mut failures) = self.failures.lock() { failures.clear(); }
        let key = self.update(|record| record.add_device(&request.device_id, &request.device_name, now_seconds()))?;
        (self.hooks.paired)();
        (self.hooks.seen)(&request.device_name);
        Ok(PairReply { key, computer_id: self.record().computer_id, computer_name: self.computer_name.clone() })
    }

    /// Answers once any of the files is no longer at the revision the phone has, or after `WATCH_SECONDS` with
    /// nothing, or at once when the server stops.
    async fn watch(&self, request: WatchRequest, mut stop: watch::Receiver<bool>) -> Result<WatchReply, String> {
        if request.files.len() > MAX_WATCHED { return Err(codes::INVALID_REQUEST.into()); }
        let files: Vec<(Option<PathBuf>, Watched)> = request.files.into_iter().map(|file| (self.folder(&file.root).ok(), file)).collect();
        let deadline = Instant::now() + Duration::from_secs(WATCH_SECONDS);
        loop {
            let checked = files.clone();
            let changed = blocking(move || Ok(checked.into_iter().filter_map(|(folder, file)| {
                let current = folder.and_then(|folder| read::revision(&folder, &file.path));
                (current != file.revision).then_some(Watched { revision: current, ..file })
            }).collect::<Vec<_>>())).await?;
            if !changed.is_empty() || Instant::now() >= deadline { return Ok(WatchReply { changed }); }
            tokio::select! {
                _ = tokio::time::sleep(WATCH_INTERVAL) => {}
                _ = stop.changed() => return Ok(WatchReply::default()),
            }
        }
    }
}

/// Runs file work off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|_| codes::IO_ERROR.to_string())?
}

type Reply = Response<Full<Bytes>>;

fn reply(status: StatusCode, content_type: &str, body: Vec<u8>) -> Reply {
    let mut response = Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    for (name, value) in [(header::CONTENT_TYPE, content_type), (header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")] {
        if let Ok(value) = header::HeaderValue::from_str(value) { headers.insert(name, value); }
    }
    response
}

fn json<T: serde::Serialize>(value: &T) -> Result<Reply, String> {
    Ok(reply(StatusCode::OK, "application/json", serde_json::to_vec(value).map_err(|_| codes::IO_ERROR)?))
}

fn parse<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, String> { serde_json::from_slice(body).map_err(|_| codes::INVALID_REQUEST.into()) }

/// The status a code is sent with; the body is the code itself.
pub fn status_of(code: &str) -> StatusCode {
    match code {
        codes::UNAUTHORIZED => StatusCode::UNAUTHORIZED,
        codes::OUT_OF_SCOPE | codes::WRONG_PASSWORD | codes::PASSWORD_NOT_SET | codes::DELETE_NOT_ALLOWED => StatusCode::FORBIDDEN,
        codes::NOT_FOUND => StatusCode::NOT_FOUND,
        codes::CHANGED => StatusCode::CONFLICT,
        codes::FILE_TOO_LARGE | "IMAGE_TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
        codes::UNSUPPORTED_FORMAT | "INVALID_ENCODING" => StatusCode::UNSUPPORTED_MEDIA_TYPE,
        codes::UPGRADE_DESKTOP | codes::UPGRADE_MOBILE => StatusCode::UPGRADE_REQUIRED,
        codes::TOO_MANY_REQUESTS => StatusCode::TOO_MANY_REQUESTS,
        codes::INVALID_REQUEST | codes::INVALID_RANGE | codes::INVALID_QUERY => StatusCode::BAD_REQUEST,
        "SEARCH_CANCELED" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

fn asset_type(path: &str) -> &'static str {
    match path.rsplit('.').next() { Some("woff2") => "font/woff2", Some("png") => "image/png", Some("ttf") => "font/ttf", _ => "application/octet-stream" }
}

async fn handle(remote: Arc<Remote>, peer: IpAddr, request: Request<Incoming>, stop: watch::Receiver<bool>) -> Reply {
    match route(remote, peer, request, stop).await {
        Ok(response) => response,
        Err(code) => reply(status_of(&code), "text/plain; charset=utf-8", code.into_bytes()),
    }
}

async fn route(remote: Arc<Remote>, peer: IpAddr, request: Request<Incoming>, stop: watch::Receiver<bool>) -> Result<Reply, String> {
    if request.method() != Method::POST { return Err(codes::INVALID_REQUEST.into()); }
    let operation = request.uri().path().strip_prefix("/v1/").ok_or(codes::NOT_FOUND)?.to_owned();
    let header = |name: &str| request.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
    let version: u32 = header(VERSION_HEADER).and_then(|value| value.parse().ok()).ok_or(codes::UPGRADE_MOBILE)?;
    if version < PROTOCOL_VERSION { return Err(codes::UPGRADE_MOBILE.into()); }
    if version > PROTOCOL_VERSION { return Err(codes::UPGRADE_DESKTOP.into()); }
    if operation == "pair" {
        remote.allow(&format!("pair:{peer}"), MAX_PAIRING_REQUESTS)?;
    } else {
        let device = remote.authorize(header(KEY_HEADER).as_deref())?;
        remote.allow(&device.id, MAX_REQUESTS)?;
    }
    let body = Limited::new(request.into_body(), MAX_REQUEST_BYTES).collect().await.map_err(|_| codes::INVALID_REQUEST)?.to_bytes();
    match operation.as_str() {
        "pair" => json(&remote.clone().pair(parse(&body)?).await?),
        "info" => json(&remote.info()),
        "list" => {
            let request: ListRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            json(&blocking(move || read::list(&folder, &request.path, request.offset)).await?)
        }
        "file" => {
            let request: FileRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            json(&blocking(move || read::document(&folder, &request.path)).await?)
        }
        "range" => {
            let request: RangeRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            let bytes = blocking(move || read::range(&folder, &request.path, &request.revision, request.offset, request.length)).await?;
            Ok(reply(StatusCode::OK, "application/octet-stream", bytes))
        }
        "image" => {
            let request: FileRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            let (bytes, mime) = blocking(move || read::image(&folder, &request.path)).await?;
            Ok(reply(StatusCode::OK, mime, bytes))
        }
        "search" => {
            let request: SearchRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            let stopped = stop.clone();
            let deadline = Instant::now() + SEARCH_TIMEOUT;
            json(&blocking(move || read::search(&folder, &request.query, &|| *stopped.borrow() || Instant::now() >= deadline)).await?)
        }
        "watch" => json(&remote.watch(parse(&body)?, stop).await?),
        // The one operation that changes anything: a file or folder the phone reads goes to the Mac's Trash, where
        // it can be put back, and only while the user lets phones delete.
        "trash" => {
            if !remote.record().allow_delete { return Err(codes::DELETE_NOT_ALLOWED.into()); }
            let request: FileRequest = parse(&body)?;
            let folder = remote.folder(&request.root)?;
            let target = blocking(move || read::entry(&folder, &request.path)).await?;
            let trashing = remote.clone();
            blocking(move || (trashing.hooks.trash)(&target)).await?;
            json(&serde_json::json!({}))
        }
        "asset" => {
            let request: AssetRequest = parse(&body)?;
            if !crate::app_assets::allowed_path(&request.path) { return Err(codes::OUT_OF_SCOPE.into()); }
            let bytes = (remote.hooks.assets)(&request.path).ok_or(codes::NOT_FOUND)?;
            Ok(reply(StatusCode::OK, asset_type(&request.path), bytes))
        }
        _ => Err(codes::NOT_FOUND.into()),
    }
}

/// A running server. Dropping it, or `stop`, closes its ports and its connections.
pub struct Server { stop: watch::Sender<bool>, tasks: Vec<JoinHandle<()>>, pub port: u16, pub addresses: Vec<IpAddr> }

impl Server {
    /// Listens on `port` (0 for any free one) at each of `addresses`, all on the same port. Addresses that cannot
    /// be bound are skipped; with none bound this fails.
    pub async fn start(remote: Arc<Remote>, config: Arc<rustls::ServerConfig>, addresses: &[IpAddr], port: u16) -> std::io::Result<Self> {
        let mut listeners = Vec::new();
        let mut port = port;
        for address in addresses {
            match TcpListener::bind(SocketAddr::new(*address, port)).await {
                Ok(listener) => {
                    if port == 0 { port = listener.local_addr()?.port(); }
                    listeners.push((*address, listener));
                }
                Err(error) if listeners.is_empty() && error.kind() == std::io::ErrorKind::AddrInUse => return Err(error),
                Err(_) => continue,
            }
        }
        if listeners.is_empty() { return Err(std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no address")); }
        let (stop, stopped) = watch::channel(false);
        let acceptor = tokio_rustls::TlsAcceptor::from(config);
        let limit = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        let addresses = listeners.iter().map(|(address, _)| *address).collect();
        let tasks = listeners.into_iter().map(|(_, listener)| tokio::spawn(accept(listener, acceptor.clone(), remote.clone(), stopped.clone(), limit.clone()))).collect();
        Ok(Self { stop, tasks, port, addresses })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.stop.send(true);
        for task in &self.tasks { task.abort(); }
    }
}

async fn accept(listener: TcpListener, acceptor: tokio_rustls::TlsAcceptor, remote: Arc<Remote>, mut stopped: watch::Receiver<bool>, limit: Arc<Semaphore>) {
    loop {
        let (stream, peer) = tokio::select! {
            accepted = listener.accept() => match accepted { Ok(accepted) => accepted, Err(_) => { tokio::time::sleep(Duration::from_millis(100)).await; continue } },
            _ = stopped.changed() => return,
        };
        let Ok(permit) = limit.clone().try_acquire_owned() else { continue };
        let (acceptor, remote, mut connection_stop) = (acceptor.clone(), remote.clone(), stopped.clone());
        tokio::spawn(async move {
            let _permit = permit;
            let Ok(Ok(tls)) = tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await else { return };
            let request_stop = connection_stop.clone();
            let service = service_fn(move |request| {
                let (remote, stop) = (remote.clone(), request_stop.clone());
                async move { Ok::<_, Infallible>(handle(remote, peer.ip(), request, stop).await) }
            });
            let connection = hyper::server::conn::http1::Builder::new().timer(TokioTimer::new()).header_read_timeout(HANDSHAKE_TIMEOUT).serve_connection(TokioIo::new(tls), service);
            tokio::select! {
                _ = connection => {}
                _ = connection_stop.changed() => {}
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{keychain::MemoryStore, remote::tls::Identity};
    use mino_remote_protocol::{pinned::PinnedVerifier, Document, ListPage, Root};
    use std::{fs, net::Ipv4Addr};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const PASSWORD: &str = "书房 1234";

    struct Fixture { dir: PathBuf, remote: Arc<Remote>, server: Option<Server>, fingerprint: String, open: Arc<Mutex<Vec<PathBuf>>>, root: Root }

    async fn fixture() -> Fixture {
        let dir = crate::fs::test_dir("remote-server");
        let shared = dir.join("shared");
        fs::create_dir_all(shared.join("notes")).unwrap();
        fs::write(shared.join("readme.md"), "# 你好\n").unwrap();
        fs::write(shared.join("notes/b.md"), "needle\n").unwrap();
        fs::write(shared.join("doc.pdf"), b"%PDF-1.7\n0123456789").unwrap();
        fs::write(dir.join("secret.md"), "outside").unwrap();
        std::os::unix::fs::symlink(dir.join("secret.md"), shared.join("linked.md")).unwrap();
        let mut record = RemoteRecord::default();
        let root = record.add(&shared).unwrap();
        let (identity, _) = Identity::load_or_create(&mut record, &MemoryStore::default()).unwrap();
        record.password = pairing::Password::new(PASSWORD);
        let open: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        let windows = open.clone();
        let hooks = Hooks {
            open_folders: Box::new(move || windows.lock().unwrap().clone()),
            open_files: Box::new(Vec::new),
            reading: Box::new(|| serde_json::json!({ "dayTheme": "white" })),
            assets: Box::new(|path| (path == "/assets/x.woff2").then(|| b"wOF2".to_vec())),
            seen: Box::new(|_| {}),
            paired: Box::new(|| {}),
            // The app moves it to the Trash; here it is removed, which is what the phone sees.
            trash: Box::new(|path| if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }.map_err(|_| "TRASH_FAILED".to_owned())),
        };
        let remote = Arc::new(Remote::new(dir.join("remote.json"), record, "Test Mac".into(), hooks));
        let server = Server::start(remote.clone(), identity.server_config().unwrap(), &[IpAddr::V4(Ipv4Addr::LOCALHOST)], 0).await.unwrap();
        Fixture { dir, remote, server: Some(server), fingerprint: identity.fingerprint(), open, root }
    }

    impl Fixture {
        fn port(&self) -> u16 { self.server.as_ref().map(|server| server.port).unwrap_or(0) }
    }

    /// Sends one request over a TLS connection that trusts only `fingerprint`; returns the status and the body.
    async fn send(port: u16, fingerprint: &str, operation: &str, key: Option<&str>, body: &str, version: u32) -> Result<(u16, Vec<u8>), String> {
        let provider = crate::remote::tls::provider();
        let verifier = PinnedVerifier::new(fingerprint, provider.clone()).ok_or("pin")?;
        let config = rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap()
            .dangerous().with_custom_certificate_verifier(Arc::new(verifier)).with_no_client_auth();
        let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.map_err(|error| error.to_string())?;
        let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config)).connect(rustls::pki_types::ServerName::try_from("mino.local").unwrap(), stream).await.map_err(|error| error.to_string())?;
        let key_line = key.map(|key| format!("{KEY_HEADER}: {key}\r\n")).unwrap_or_default();
        let head = format!("POST /v1/{operation} HTTP/1.1\r\nHost: mino.local\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{VERSION_HEADER}: {version}\r\n{key_line}Connection: close\r\n\r\n", body.len());
        tls.write_all(head.as_bytes()).await.map_err(|error| error.to_string())?;
        tls.write_all(body.as_bytes()).await.map_err(|error| error.to_string())?;
        let mut response = Vec::new();
        let _ = tls.read_to_end(&mut response).await;
        let split = response.windows(4).position(|window| window == b"\r\n\r\n").ok_or("no head")?;
        let head = String::from_utf8_lossy(&response[..split]).into_owned();
        let status = head.split(' ').nth(1).and_then(|code| code.parse().ok()).ok_or("no status")?;
        let mut body = response[split + 4..].to_vec();
        if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { body = dechunk(&body); }
        Ok((status, body))
    }

    fn dechunk(mut body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        while let Some(line) = body.windows(2).position(|window| window == b"\r\n") {
            let size = usize::from_str_radix(std::str::from_utf8(&body[..line]).unwrap_or("0").trim(), 16).unwrap_or(0);
            if size == 0 { break; }
            out.extend_from_slice(&body[line + 2..line + 2 + size]);
            body = &body[line + 4 + size..];
        }
        out
    }

    async fn paired(fixture: &Fixture) -> String {
        let body = serde_json::json!({ "password": PASSWORD, "deviceName": "小米 14", "deviceId": "phone-aaaaaaaaaaaaaaaa" }).to_string();
        let (status, reply) = send(fixture.port(), &fixture.fingerprint, "pair", None, &body, PROTOCOL_VERSION).await.unwrap();
        assert_eq!(status, 200, "{}", String::from_utf8_lossy(&reply));
        let reply: PairReply = serde_json::from_slice(&reply).unwrap();
        assert_eq!(reply.computer_name, "Test Mac");
        reply.key
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_paired_phone_reads_inside_the_shared_folder_only() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin, root) = (fixture.port(), fixture.fingerprint.clone(), fixture.root.id.clone());
        let (status, body) = send(port, &pin, "info", Some(&key), "{}", PROTOCOL_VERSION).await.unwrap();
        let info: Info = serde_json::from_slice(&body).unwrap();
        assert_eq!((status, info.name.as_str(), info.roots.clone(), info.reading["dayTheme"].as_str()), (200, "Test Mac", vec![fixture.root.clone()], Some("white")));
        let (_, body) = send(port, &pin, "list", Some(&key), &format!(r#"{{"root":"{root}","path":""}}"#), PROTOCOL_VERSION).await.unwrap();
        let names: Vec<_> = serde_json::from_slice::<ListPage>(&body).unwrap().entries.into_iter().map(|entry| entry.name).collect();
        assert_eq!(names, vec!["notes", "doc.pdf", "readme.md"]);
        let (_, body) = send(port, &pin, "file", Some(&key), &format!(r#"{{"root":"{root}","path":"readme.md"}}"#), PROTOCOL_VERSION).await.unwrap();
        let document: Document = serde_json::from_slice(&body).unwrap();
        assert_eq!(document.text.as_deref(), Some("# 你好\n"));
        let (_, body) = send(port, &pin, "file", Some(&key), &format!(r#"{{"root":"{root}","path":"doc.pdf"}}"#), PROTOCOL_VERSION).await.unwrap();
        let pdf: Document = serde_json::from_slice(&body).unwrap();
        let range = format!(r#"{{"root":"{root}","path":"doc.pdf","revision":"{}","offset":0,"length":5}}"#, pdf.revision);
        assert_eq!(send(port, &pin, "range", Some(&key), &range, PROTOCOL_VERSION).await.unwrap(), (200, b"%PDF-".to_vec()));
        let (status, body) = send(port, &pin, "search", Some(&key), &format!(r#"{{"root":"{root}","query":"needle"}}"#), PROTOCOL_VERSION).await.unwrap();
        assert!(status == 200 && String::from_utf8_lossy(&body).contains("notes/b.md"));
        assert_eq!(send(port, &pin, "asset", Some(&key), r#"{"path":"/assets/x.woff2"}"#, PROTOCOL_VERSION).await.unwrap(), (200, b"wOF2".to_vec()));
        for (operation, body, status) in [
            ("file", format!(r#"{{"root":"{root}","path":"linked.md"}}"#), 403),
            ("file", format!(r#"{{"root":"{root}","path":"../secret.md"}}"#), 403),
            ("list", format!(r#"{{"root":"{root}","path":".."}}"#), 403),
            ("image", format!(r#"{{"root":"{root}","path":"../secret.md"}}"#), 403),
            ("file", r#"{"root":"unknown-root-id-000","path":"readme.md"}"#.to_owned(), 403),
            ("asset", r#"{"path":"/index.html"}"#.to_owned(), 403),
            ("file", "not json".to_owned(), 400),
            ("nothing", "{}".to_owned(), 404),
        ] {
            let (got, body) = send(port, &pin, operation, Some(&key), &body, PROTOCOL_VERSION).await.unwrap();
            assert_eq!(got, status, "{operation} {}", String::from_utf8_lossy(&body));
            assert!(!String::from_utf8_lossy(&body).contains("outside"));
        }
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_paired_phone_deletes_what_it_lists_and_nothing_else_and_only_while_allowed() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin, root) = (fixture.port(), fixture.fingerprint.clone(), fixture.root.id.clone());
        let shared = fixture.dir.join("shared");
        let info: Info = serde_json::from_slice(&send(port, &pin, "info", Some(&key), "{}", PROTOCOL_VERSION).await.unwrap().1).unwrap();
        assert!(info.can_delete, "on unless the user turns it off");
        let trash = |path: &str| format!(r#"{{"root":"{root}","path":"{path}"}}"#);
        for (path, status) in [("", 403), ("..", 403), ("../secret.md", 403), ("linked.md", 403), ("gone.md", 404)] {
            assert_eq!(send(port, &pin, "trash", Some(&key), &trash(path), PROTOCOL_VERSION).await.unwrap().0, status, "{path}");
        }
        assert!(fixture.dir.join("secret.md").exists() && shared.join("linked.md").exists());
        assert_eq!(send(port, &pin, "trash", Some(&key), &trash("readme.md"), PROTOCOL_VERSION).await.unwrap(), (200, b"{}".to_vec()));
        assert!(!shared.join("readme.md").exists());
        assert_eq!(send(port, &pin, "trash", Some(&key), &trash("notes"), PROTOCOL_VERSION).await.unwrap().0, 200);
        assert!(!shared.join("notes").exists());

        fixture.remote.update(|record| record.allow_delete = false).unwrap();
        assert_eq!(send(port, &pin, "trash", Some(&key), &trash("doc.pdf"), PROTOCOL_VERSION).await.unwrap(), (403, b"DELETE_NOT_ALLOWED".to_vec()));
        assert!(shared.join("doc.pdf").exists());
        let info: Info = serde_json::from_slice(&send(port, &pin, "info", Some(&key), "{}", PROTOCOL_VERSION).await.unwrap().1).unwrap();
        assert!(!info.can_delete);
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn without_a_valid_key_nothing_is_told() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin, root) = (fixture.port(), fixture.fingerprint.clone(), fixture.root.id.clone());
        let list = format!(r#"{{"root":"{root}","path":""}}"#);
        for key in [None, Some("0".repeat(64)), Some("short".to_owned())] {
            for operation in ["info", "list", "file", "search", "watch", "asset", "trash"] {
                assert_eq!(send(port, &pin, operation, key.as_deref(), &list, PROTOCOL_VERSION).await.unwrap(), (401, b"UNAUTHORIZED".to_vec()), "{operation}");
            }
        }
        fixture.remote.update(|record| record.remove_device("phone-aaaaaaaaaaaaaaaa")).unwrap();
        assert_eq!(send(port, &pin, "list", Some(&key), &list, PROTOCOL_VERSION).await.unwrap().0, 401);
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pairing_needs_the_password_and_stops_after_many_wrong_ones() {
        let fixture = fixture().await;
        let (port, pin) = (fixture.port(), fixture.fingerprint.clone());
        let pair = |password: &str| serde_json::json!({ "password": password, "deviceName": "Pixel", "deviceId": "phone-bbbbbbbbbbbbbbbb" }).to_string();
        assert_eq!(send(port, &pin, "pair", None, &pair("wrong"), PROTOCOL_VERSION).await.unwrap(), (403, b"WRONG_PASSWORD".to_vec()));
        let bad_name = serde_json::json!({ "password": PASSWORD, "deviceName": "", "deviceId": "phone-bbbbbbbbbbbbbbbb" }).to_string();
        assert_eq!(send(port, &pin, "pair", None, &bad_name, PROTOCOL_VERSION).await.unwrap().0, 400);
        assert!(fixture.remote.record().devices.is_empty());
        let key = paired(&fixture).await;
        assert!(RemoteRecord::load(&fixture.dir.join("remote.json")).device_for(&key).is_some());
        assert!(!std::fs::read_to_string(fixture.dir.join("remote.json")).unwrap().contains(PASSWORD));

        // Wrong passwords from anywhere lock pairing, even with the right one, until the lockout ends.
        for _ in 0..pairing::MAX_FAILURES { assert_eq!(send(port, &pin, "pair", None, &pair("guess"), PROTOCOL_VERSION).await.unwrap().0, 403); }
        assert_eq!(send(port, &pin, "pair", None, &pair(PASSWORD), PROTOCOL_VERSION).await.unwrap(), (429, b"TOO_MANY_REQUESTS".to_vec()));
        // A phone already paired keeps reading.
        assert_eq!(send(port, &pin, "info", Some(&key), "{}", PROTOCOL_VERSION).await.unwrap().0, 200);

        fixture.remote.update(|record| record.password = None).unwrap();
        fixture.remote.failures.lock().unwrap().clear();
        assert_eq!(send(port, &pin, "pair", None, &pair(PASSWORD), PROTOCOL_VERSION).await.unwrap(), (403, b"PASSWORD_NOT_SET".to_vec()));
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_folder_open_in_mino_is_read_while_it_is_open() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin) = (fixture.port(), fixture.fingerprint.clone());
        let open = fixture.dir.join("open");
        fs::create_dir(&open).unwrap();
        fs::write(open.join("a.md"), "open\n").unwrap();
        let open = fs::canonicalize(open).unwrap();
        *fixture.open.lock().unwrap() = vec![open.clone()];
        let info: Info = serde_json::from_slice(&send(port, &pin, "info", Some(&key), "{}", PROTOCOL_VERSION).await.unwrap().1).unwrap();
        let root = info.roots.iter().find(|root| root.open).unwrap().id.clone();
        let file = format!(r#"{{"root":"{root}","path":"a.md"}}"#);
        assert_eq!(send(port, &pin, "file", Some(&key), &file, PROTOCOL_VERSION).await.unwrap().0, 200);
        fixture.open.lock().unwrap().clear();
        assert_eq!(send(port, &pin, "file", Some(&key), &file, PROTOCOL_VERSION).await.unwrap(), (403, b"OUT_OF_SCOPE".to_vec()));
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_certificate_is_refused_and_versions_must_match() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let port = fixture.port();
        assert!(send(port, &"0".repeat(64), "info", Some(&key), "{}", PROTOCOL_VERSION).await.is_err());
        assert_eq!(send(port, &fixture.fingerprint, "info", Some(&key), "{}", PROTOCOL_VERSION + 1).await.unwrap(), (426, b"UPGRADE_DESKTOP".to_vec()));
        assert_eq!(send(port, &fixture.fingerprint, "info", Some(&key), "{}", 0).await.unwrap(), (426, b"UPGRADE_MOBILE".to_vec()));
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_request_body_over_the_limit_is_refused() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let body = format!(r#"{{"root":"x","path":"{}"}}"#, "a".repeat(MAX_REQUEST_BYTES));
        assert_eq!(send(fixture.port(), &fixture.fingerprint, "file", Some(&key), &body, PROTOCOL_VERSION).await.unwrap().0, 400);
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn watch_answers_when_a_file_changes() {
        let fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin, root) = (fixture.port(), fixture.fingerprint.clone(), fixture.root.id.clone());
        let revision = crate::fs::sha256_hex("# 你好\n".as_bytes());
        let body = format!(r#"{{"files":[{{"root":"{root}","path":"readme.md","revision":"{revision}"}}]}}"#);
        let shared = fixture.dir.join("shared/readme.md");
        let writer = tokio::spawn(async move { tokio::time::sleep(Duration::from_millis(1500)).await; fs::write(shared, "# changed\n").unwrap(); });
        let started = Instant::now();
        let (status, reply) = send(port, &pin, "watch", Some(&key), &body, PROTOCOL_VERSION).await.unwrap();
        writer.await.unwrap();
        let reply: WatchReply = serde_json::from_slice(&reply).unwrap();
        assert_eq!(status, 200);
        assert_eq!(reply.changed.len(), 1);
        assert_eq!(reply.changed[0].revision, Some(crate::fs::sha256_hex(b"# changed\n")));
        assert!(started.elapsed() < Duration::from_secs(5));
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_stopped_server_takes_no_connections_and_drops_open_ones() {
        let mut fixture = fixture().await;
        let key = paired(&fixture).await;
        let (port, pin, root) = (fixture.port(), fixture.fingerprint.clone(), fixture.root.id.clone());
        let revision = crate::fs::sha256_hex("# 你好\n".as_bytes());
        let body = format!(r#"{{"files":[{{"root":"{root}","path":"readme.md","revision":"{revision}"}}]}}"#);
        let waiting = tokio::spawn(async move { send(port, &pin, "watch", Some(&key), &body, PROTOCOL_VERSION).await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        let started = Instant::now();
        drop(fixture.server.take());
        let _ = waiting.await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_err());
        fs::remove_dir_all(&fixture.dir).unwrap();
    }

    #[test]
    fn codes_map_to_statuses() {
        assert_eq!(status_of("UNAUTHORIZED"), StatusCode::UNAUTHORIZED);
        assert_eq!(status_of("OUT_OF_SCOPE"), StatusCode::FORBIDDEN);
        assert_eq!(status_of("CHANGED"), StatusCode::CONFLICT);
        assert_eq!(status_of("IO_ERROR"), StatusCode::INTERNAL_SERVER_ERROR);
    }
}
