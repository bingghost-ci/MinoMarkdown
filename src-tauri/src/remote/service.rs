//! Phone viewing inside the running app (T141, T142): starts and stops the server, asks the user about each pairing
//! in a native dialog, advertises the Mac with Bonjour, follows changes of network, keeps the Mac from idle sleep
//! when asked to, and tells the windows what to show. Nothing here listens until the user turns phone viewing on.
//!
//! Events: `remote-state` carries `off`, `on` or `active` (a phone made a request in the last minute) for the
//! status bar of every window; `remote-changed` tells the settings page to read the state again.

use super::{network, power, server::{Hooks, Remote, Server}, shares::{RemoteRecord, RECORD_NAME}, tls::{self, Identity}};
use crate::keychain::KeychainStore;
use mino_remote_protocol::{Pairing, PROTOCOL_VERSION};
use std::{net::IpAddr, path::Path, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex}, time::{Duration, Instant}};
use tauri::{async_runtime::JoinHandle, AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};

/// How often the Mac's addresses are looked at again: a new Wi-Fi network means listening somewhere else, and a
/// server that could not start (no network yet) is tried again.
const RESCAN: Duration = Duration::from_secs(20);
/// How long after a phone's last request the status bar still says a phone is reading.
const ACTIVE_FOR: Duration = Duration::from_secs(60);

struct Running { server: Server, fingerprint: String, _advertisement: Option<network::Advertisement> }

/// The app's phone viewing state: the record and, while phone viewing is on, the server and the task that keeps
/// it listening on the right addresses.
#[derive(Default)]
pub struct RemoteService {
    remote: Mutex<Option<Arc<Remote>>>,
    running: tokio::sync::Mutex<Option<Running>>,
    watcher: Mutex<Option<JoinHandle<()>>>,
    power: Mutex<Option<power::Assertion>>,
    last_request: Mutex<Option<Instant>>,
    fading: AtomicBool,
}

/// What the settings page shows.
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status { pub running: bool, pub port: u16, pub addresses: Vec<String>, pub fingerprint: String }

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FolderView { pub id: String, pub name: String, pub path: String }

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView { pub id: String, pub name: String, pub paired_at: u64, pub last_seen: u64 }

/// The whole of the settings page: the switches, the server, the shared folders, the folders open in windows that
/// are not shared yet (by an id made from their path, never the path itself as input), and the paired phones.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub enabled: bool,
    pub keep_awake: bool,
    pub awake_held: bool,
    pub computer_name: String,
    pub status: Status,
    pub folders: Vec<FolderView>,
    pub open_folders: Vec<FolderView>,
    pub devices: Vec<DeviceView>,
}

/// A pairing code and the QR code that carries it with the address and certificate.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PairingView { pub code: String, pub svg: String, pub seconds: u64 }

fn secrets() -> KeychainStore { KeychainStore { service: tls::KEYCHAIN_SERVICE, error: tls::KEYCHAIN_ERROR } }

/// Asks whether a phone may pair, in a dialog of the app's own (not of a webview, so no page can answer it).
fn approve(app: &AppHandle, device: &str) -> bool {
    let english = crate::native_menu::english();
    let (title, message, allow, deny) = if english {
        ("Phone Viewing", format!("“{device}” wants to read the folders you share with phones. Allow it?"), "Allow", "Deny")
    } else {
        ("手机查看", format!("“{device}”想读取你共享给手机的文件夹。允许吗？"), "允许", "拒绝")
    };
    let result = app.dialog().message(message).title(title).buttons(MessageDialogButtons::OkCancelCustom(allow.into(), deny.into())).blocking_show_with_result();
    matches!(result, MessageDialogResult::Ok) || matches!(result, MessageDialogResult::Custom(ref label) if label == allow)
}

/// The id a folder open in a window is offered under: a hash of its path, so the page never sends a path back.
fn open_folder_id(path: &Path) -> String { crate::fs::sha256_hex(path.as_os_str().as_encoded_bytes())[..24].to_owned() }

fn folder_view(id: String, path: &Path) -> FolderView {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string());
    FolderView { id, name, path: path.display().to_string() }
}

/// A QR code as SVG, dark on white with its quiet zone, as phone cameras read best.
pub fn qr_svg(text: &str) -> Result<String, String> {
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M).map_err(|_| "IO_ERROR")?;
    Ok(code.render::<qrcode::render::svg::Color<'_>>().min_dimensions(240, 240).quiet_zone(true).build())
}

impl RemoteService {
    /// The phone viewing state, loaded from `remote.json` the first time.
    pub fn remote(&self, app: &AppHandle) -> Result<Arc<Remote>, String> {
        let mut slot = self.remote.lock().map_err(|_| "IO_ERROR")?;
        if let Some(remote) = slot.as_ref() { return Ok(remote.clone()); }
        let path = crate::fs::app_data::record_path(app, RECORD_NAME)?;
        let (approver, settings, assets, seer, pairer) = (app.clone(), app.clone(), app.clone(), app.clone(), app.clone());
        let hooks = Hooks {
            approve: Box::new(move |device| approve(&approver, device)),
            reading: Box::new(move || crate::settings::reading_settings(&settings)),
            assets: Box::new(move |path| assets.asset_resolver().get(path.to_owned()).map(|asset| asset.bytes)),
            seen: Box::new(move |_| seer.state::<RemoteService>().request_seen(&seer)),
            paired: Box::new(move || { let _ = pairer.emit("remote-changed", ()); }),
        };
        let remote = Arc::new(Remote::new(path.clone(), RemoteRecord::load(&path), network::computer_name(), hooks));
        *slot = Some(remote.clone());
        Ok(remote)
    }

    pub async fn status(&self) -> Status {
        match self.running.lock().await.as_ref() {
            Some(running) => Status { running: true, port: running.server.port, addresses: running.server.addresses.iter().map(IpAddr::to_string).collect(), fingerprint: running.fingerprint.clone() },
            None => Status::default(),
        }
    }

    /// What the status bar shows: `off`, `on`, or `active` while a phone has been reading in the last minute.
    pub async fn indicator(&self) -> &'static str {
        if !self.status().await.running { return "off"; }
        let recent = self.last_request.lock().ok().and_then(|last| *last).is_some_and(|last| last.elapsed() < ACTIVE_FOR);
        if recent { "active" } else { "on" }
    }

    async fn announce(&self, app: &AppHandle) {
        let _ = app.emit("remote-state", self.indicator().await);
        let _ = app.emit("remote-changed", ());
    }

    /// A paired phone made a request: the status bar says a phone is reading, and says so no more a minute after
    /// the last one. One task waits for that minute, however many requests come.
    fn request_seen(&self, app: &AppHandle) {
        if let Ok(mut last) = self.last_request.lock() { *last = Some(Instant::now()); }
        if self.fading.swap(true, Ordering::SeqCst) { return; }
        let _ = app.emit("remote-state", "active");
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let service = app.state::<RemoteService>();
            loop {
                let last = service.last_request.lock().ok().and_then(|last| *last).unwrap_or_else(Instant::now);
                let left = ACTIVE_FOR.saturating_sub(last.elapsed());
                if left.is_zero() { break; }
                tokio::time::sleep(left).await;
            }
            service.fading.store(false, Ordering::SeqCst);
            let _ = app.emit("remote-state", service.indicator().await);
        });
    }

    /// Holds or releases the power assertion to match the switch and the server.
    async fn sync_power(&self, app: &AppHandle) -> Result<(), String> {
        let keep_awake = self.remote(app)?.record().keep_awake;
        let wanted = power::wanted(self.status().await.running, keep_awake);
        let mut slot = self.power.lock().map_err(|_| "IO_ERROR")?;
        power::sync(&mut slot, wanted)
    }

    /// Turns phone viewing on: the certificate is made the first time, the server listens on the Mac's local
    /// addresses at the port it used last (or a free one), and Bonjour advertises it. When it cannot listen yet
    /// (no network), it keeps trying until it can or phone viewing is turned off.
    pub async fn start(&self, app: &AppHandle) -> Result<Status, String> {
        let remote = self.remote(app)?;
        let identity = remote.update(|record| Identity::load_or_create(record, &secrets()))??.0;
        {
            let mut running = self.running.lock().await;
            if running.is_none() { *running = listen(remote, &identity).await.ok(); }
        }
        if let Ok(mut watcher) = self.watcher.lock() {
            if watcher.is_none() { *watcher = Some(tauri::async_runtime::spawn(follow_network(app.clone(), identity))); }
        }
        let _ = self.sync_power(app).await;
        self.announce(app).await;
        Ok(self.status().await)
    }

    /// Turns phone viewing off: the ports close, every connection drops, the pairing code shown is withdrawn and
    /// the Mac may sleep again.
    pub async fn stop(&self, app: &AppHandle) {
        if let Some(watcher) = self.watcher.lock().ok().and_then(|mut slot| slot.take()) { watcher.abort(); }
        self.running.lock().await.take();
        if let Ok(Some(remote)) = self.remote.lock().map(|slot| slot.clone()) { remote.close_pairing(); }
        if let Ok(mut slot) = self.power.lock() { slot.take(); }
        self.announce(app).await;
    }

    /// Starts phone viewing at launch when the user left it on.
    pub async fn resume(&self, app: &AppHandle) {
        if self.remote(app).is_ok_and(|remote| remote.record().enabled) { let _ = self.start(app).await; }
    }

    /// A new pairing code, as the QR code shows it. Only while the server runs.
    pub async fn pairing(&self, app: &AppHandle) -> Result<String, String> {
        let status = self.status().await;
        if !status.running { return Err("REMOTE_OFF".into()); }
        let code = self.remote(app)?.open_pairing();
        Ok(Pairing { protocol: PROTOCOL_VERSION, name: network::computer_name(), addresses: status.addresses, port: status.port, fingerprint: status.fingerprint, code }.encode())
    }

    pub async fn view(&self, app: &AppHandle) -> Result<View, String> {
        let record = self.remote(app)?.record();
        let shared: Vec<_> = record.shares.iter().map(|share| share.path.clone()).collect();
        let mut open: Vec<_> = app.state::<crate::workspace::WorkspaceStore>().roots().into_iter().filter(|path| !shared.contains(path)).collect();
        open.sort();
        open.dedup();
        Ok(View {
            enabled: record.enabled,
            keep_awake: record.keep_awake,
            awake_held: self.power.lock().map(|slot| slot.is_some()).unwrap_or(false),
            computer_name: network::computer_name(),
            status: self.status().await,
            folders: record.shares.iter().map(|share| folder_view(share.id.clone(), &share.path)).collect(),
            open_folders: open.iter().map(|path| folder_view(open_folder_id(path), path)).collect(),
            devices: record.devices.iter().map(|device| DeviceView { id: device.id.clone(), name: device.name.clone(), paired_at: device.paired_at, last_seen: device.last_seen }).collect(),
        })
    }

    /// Changes the record, then brings the server and the power assertion in line with it.
    async fn change(&self, app: &AppHandle, change: impl FnOnce(&mut RemoteRecord) -> Result<(), String>) -> Result<View, String> {
        self.remote(app)?.update(change)??;
        let enabled = self.remote(app)?.record().enabled;
        let running = self.status().await.running || self.watcher.lock().map(|slot| slot.is_some()).unwrap_or(false);
        if enabled && !running { self.start(app).await?; } else if !enabled && running { self.stop(app).await; } else {
            self.sync_power(app).await?;
            self.announce(app).await;
        }
        self.view(app).await
    }
}

/// Starts the server on the addresses the Mac has now, at the port it used last when that is free.
async fn listen(remote: Arc<Remote>, identity: &Identity) -> Result<Running, String> {
    let config = identity.server_config()?;
    let addresses = network::local_addresses();
    if addresses.is_empty() { return Err("NO_NETWORK".into()); }
    let preferred = remote.record().port.unwrap_or(0);
    let server = match Server::start(remote.clone(), config.clone(), &addresses, preferred).await {
        Err(_) if preferred != 0 => Server::start(remote.clone(), config, &addresses, 0).await,
        started => started,
    }.map_err(|_| "LISTEN_FAILED")?;
    if Some(server.port) != remote.record().port { remote.update(|record| record.port = Some(server.port))?; }
    let advertisement = network::advertise(server.port, &remote.record().computer_id).ok();
    Ok(Running { server, fingerprint: identity.fingerprint(), _advertisement: advertisement })
}

/// While phone viewing is on: listens again when the Mac's addresses change, or starts when it could not before.
async fn follow_network(app: AppHandle, identity: Identity) {
    loop {
        tokio::time::sleep(RESCAN).await;
        let service = app.state::<RemoteService>();
        let Ok(remote) = service.remote(&app) else { continue };
        let mut running = service.running.lock().await;
        let current = network::local_addresses();
        if running.as_ref().is_some_and(|running| running.server.addresses == current) { continue; }
        running.take();
        *running = listen(remote, &identity).await.ok();
        drop(running);
        let _ = service.sync_power(&app).await;
        service.announce(&app).await;
    }
}

// The settings page's commands (T142). They are for the settings window and the dialog over a document alike.

#[tauri::command(async)]
pub async fn remote_view(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>) -> Result<View, String> {
    crate::require_app_window(&window)?;
    service.view(&app).await
}

#[tauri::command(async)]
pub async fn remote_indicator(window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>) -> Result<&'static str, String> {
    crate::require_app_window(&window)?;
    Ok(service.indicator().await)
}

#[tauri::command(async)]
pub async fn remote_set_enabled(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>, enabled: bool) -> Result<View, String> {
    crate::require_app_window(&window)?;
    service.change(&app, |record| { record.enabled = enabled; Ok(()) }).await
}

#[tauri::command(async)]
pub async fn remote_set_keep_awake(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>, keep_awake: bool) -> Result<View, String> {
    crate::require_app_window(&window)?;
    service.change(&app, |record| { record.keep_awake = keep_awake; Ok(()) }).await
}

/// Shares a folder the user picks in the system's folder dialog; canceling changes nothing.
#[tauri::command(async)]
pub async fn remote_pick_folder(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>) -> Result<View, String> {
    crate::require_app_window(&window)?;
    let title = if crate::native_menu::english() { "Share a Folder with Phones" } else { "选择要共享给手机的文件夹" };
    let Some(picked) = app.dialog().file().set_title(title).set_parent(&window).blocking_pick_folder() else { return service.view(&app).await };
    let path = picked.into_path().map_err(|_| "INVALID_PATH")?;
    service.change(&app, |record| record.add(&path).map(|_| ())).await
}

/// Shares a folder that is open in one of Mino's windows, named by the id `View::open_folders` gave it.
#[tauri::command(async)]
pub async fn remote_share_open_folder(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>, id: String) -> Result<View, String> {
    crate::require_app_window(&window)?;
    let path = app.state::<crate::workspace::WorkspaceStore>().roots().into_iter().find(|path| open_folder_id(path) == id).ok_or("OUT_OF_SCOPE")?;
    service.change(&app, |record| record.add(&path).map(|_| ())).await
}

#[tauri::command(async)]
pub async fn remote_unshare_folder(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>, id: String) -> Result<View, String> {
    crate::require_app_window(&window)?;
    service.change(&app, |record| { record.remove(&id); Ok(()) }).await
}

/// Forgets a phone: its key stops working with its next request.
#[tauri::command(async)]
pub async fn remote_remove_device(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>, id: String) -> Result<View, String> {
    crate::require_app_window(&window)?;
    service.change(&app, |record| { record.remove_device(&id); Ok(()) }).await
}

/// A new pairing code and its QR code, valid for two minutes and for one phone.
#[tauri::command(async)]
pub async fn remote_pairing(app: AppHandle, window: tauri::WebviewWindow, service: tauri::State<'_, RemoteService>) -> Result<PairingView, String> {
    crate::require_app_window(&window)?;
    let text = service.pairing(&app).await?;
    let code = Pairing::decode(&text).map(|pairing| pairing.code).unwrap_or_default();
    Ok(PairingView { svg: qr_svg(&text)?, code, seconds: super::pairing::CODE_LIFETIME.as_secs() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pairing_fits_a_qr_code_and_open_folders_are_named_by_a_hash() {
        let pairing = Pairing { protocol: PROTOCOL_VERSION, name: "某人的 MacBook Pro".into(), addresses: vec!["192.168.1.160".into(), "fd00::1234:5678:9abc:def0".into()], port: 53847, fingerprint: "a".repeat(64), code: "ABCDEFGHJK".into() };
        let svg = qr_svg(&pairing.encode()).unwrap();
        assert!(svg.starts_with("<?xml") && svg.contains("<svg") && !svg.contains("<script"));
        let id = open_folder_id(Path::new("/Users/someone/Notes"));
        assert_eq!(id.len(), 24);
        assert_ne!(id, open_folder_id(Path::new("/Users/someone/Notes2")));
        assert!(!id.contains("Notes"));
    }

    #[test]
    fn an_older_record_reads_with_phone_viewing_off() {
        let record: RemoteRecord = serde_json::from_value(serde_json::json!({ "version": 1, "computerId": "0123456789abcdef01234567" })).unwrap();
        assert!(!record.enabled && !record.keep_awake);
    }
}
