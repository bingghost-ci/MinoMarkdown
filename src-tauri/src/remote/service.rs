//! Phone viewing inside the running app (T141): starts and stops the server, asks the user about each pairing in
//! a native dialog, advertises the Mac with Bonjour and follows changes of network. The settings page (T142)
//! drives it through commands; nothing here runs until the user turns phone viewing on.

use super::{network, server::{Hooks, Remote, Server}, shares::{RemoteRecord, RECORD_NAME}, tls::{self, Identity}};
use crate::keychain::KeychainStore;
use mino_remote_protocol::{Pairing, PROTOCOL_VERSION};
use std::{net::IpAddr, sync::{Arc, Mutex}, time::Duration};
use tauri::{async_runtime::JoinHandle, AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};

/// How often the Mac's addresses are looked at again: a new Wi-Fi network means listening somewhere else, and a
/// server that could not start (no network yet) is tried again.
const RESCAN: Duration = Duration::from_secs(20);

struct Running { server: Server, fingerprint: String, _advertisement: Option<network::Advertisement> }

/// The app's phone viewing state: the record and, while phone viewing is on, the server and the task that keeps
/// it listening on the right addresses.
#[derive(Default)]
pub struct RemoteService { remote: Mutex<Option<Arc<Remote>>>, running: tokio::sync::Mutex<Option<Running>>, watcher: Mutex<Option<JoinHandle<()>>> }

/// What the settings page shows.
#[derive(serde::Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status { pub running: bool, pub port: u16, pub addresses: Vec<String>, pub fingerprint: String }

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

impl RemoteService {
    /// The phone viewing state, loaded from `remote.json` the first time.
    pub fn remote(&self, app: &AppHandle) -> Result<Arc<Remote>, String> {
        let mut slot = self.remote.lock().map_err(|_| "IO_ERROR")?;
        if let Some(remote) = slot.as_ref() { return Ok(remote.clone()); }
        let path = crate::fs::app_data::record_path(app, RECORD_NAME)?;
        let (approver, settings, assets, emitter) = (app.clone(), app.clone(), app.clone(), app.clone());
        let hooks = Hooks {
            approve: Box::new(move |device| approve(&approver, device)),
            reading: Box::new(move || crate::settings::reading_settings(&settings)),
            assets: Box::new(move |path| assets.asset_resolver().get(path.to_owned()).map(|asset| asset.bytes)),
            seen: Box::new(move |device| { let _ = emitter.emit("remote-activity", device); }),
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
        Ok(self.status().await)
    }

    /// Turns phone viewing off: the ports close, every connection drops and the pairing code shown is withdrawn.
    pub async fn stop(&self) {
        if let Some(watcher) = self.watcher.lock().ok().and_then(|mut slot| slot.take()) { watcher.abort(); }
        self.running.lock().await.take();
        if let Ok(Some(remote)) = self.remote.lock().map(|slot| slot.clone()) { remote.close_pairing(); }
    }

    /// A new pairing code, as the QR code shows it. Only while the server runs.
    pub async fn pairing(&self, app: &AppHandle) -> Result<String, String> {
        let status = self.status().await;
        if !status.running { return Err("REMOTE_OFF".into()); }
        let code = self.remote(app)?.open_pairing();
        Ok(Pairing { protocol: PROTOCOL_VERSION, name: network::computer_name(), addresses: status.addresses, port: status.port, fingerprint: status.fingerprint, code }.encode())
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
/// The windows hear `remote-changed` so the settings page shows the new address.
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
        let _ = app.emit("remote-changed", ());
    }
}
