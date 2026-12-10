//! The development server (T141): the same server, pairing and reading code as the app, run from the terminal to
//! share one folder with the emulator or a phone while developing. Only debug builds contain it and nothing in the
//! app calls it; it is started by `cargo run --example remote_dev_server`.
//!
//! The pairing dialog becomes a question in the terminal (answer `y` or `n`), or `--yes` answers yes to every
//! pairing, which only makes sense on a test folder. The certificate's key is kept in the state folder instead of
//! the keychain, so the development server never touches the user's keychain or the app's own records.

use super::{network, server::{Hooks, Remote, Server}, shares::RemoteRecord, tls::Identity};
use crate::keychain::SecretStore;
use mino_remote_protocol::{Pairing, PROTOCOL_VERSION};
use std::{collections::BTreeMap, io::BufRead, net::{IpAddr, Ipv4Addr}, path::{Path, PathBuf}, sync::{mpsc, Arc, Mutex}, time::Duration};

const USAGE: &str = "usage: remote_dev_server <folder> [--state <dir>] [--port <n>] [--loopback] [--yes]";

/// Secrets in a JSON file of the state folder, for the development server only.
struct FileStore(PathBuf);

impl FileStore {
    fn all(&self) -> BTreeMap<String, String> { std::fs::read(&self.0).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default() }
    fn write(&self, all: &BTreeMap<String, String>) -> Result<(), String> { std::fs::write(&self.0, serde_json::to_vec(all).map_err(|_| "IO_ERROR")?).map_err(|_| "IO_ERROR".into()) }
}

impl SecretStore for FileStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> { let mut all = self.all(); all.insert(account.into(), secret.into()); self.write(&all) }
    fn get(&self, account: &str) -> Result<Option<String>, String> { Ok(self.all().get(account).cloned()) }
    fn has(&self, account: &str) -> bool { self.all().contains_key(account) }
    fn delete(&self, account: &str) -> Result<(), String> { let mut all = self.all(); all.remove(account); self.write(&all) }
}

struct Options { folder: PathBuf, state: PathBuf, port: u16, loopback: bool, yes: bool }

fn options(args: &[String]) -> Result<Options, String> {
    let mut rest = args.iter();
    let folder = PathBuf::from(rest.next().ok_or(USAGE)?);
    let mut options = Options { folder, state: std::env::temp_dir().join("mino-remote-dev"), port: 0, loopback: false, yes: false };
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--state" => options.state = PathBuf::from(rest.next().ok_or(USAGE)?),
            "--port" => options.port = rest.next().and_then(|port| port.parse().ok()).ok_or(USAGE)?,
            "--loopback" => options.loopback = true,
            "--yes" => options.yes = true,
            _ => return Err(USAGE.into()),
        }
    }
    Ok(options)
}

/// The app's built fonts, textures and PDF data, read from `dist/` when it has been built.
fn dist_asset(path: &str) -> Option<Vec<u8>> {
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist");
    std::fs::read(dist.join(path.trim_start_matches('/'))).ok()
}

/// Writes the pairing text where scripts can read it, and prints it.
fn show_pairing(remote: &Remote, server: &Server, fingerprint: &str, state: &Path) {
    let code = remote.open_pairing();
    let text = Pairing { protocol: PROTOCOL_VERSION, name: network::computer_name(), addresses: server.addresses.iter().map(IpAddr::to_string).collect(), port: server.port, fingerprint: fingerprint.into(), code: code.clone() }.encode();
    let _ = std::fs::write(state.join("pairing.txt"), &text);
    println!("pairing code {code} (valid two minutes, `p` for a new one)\n{text}");
}

pub fn run(args: &[String]) -> Result<(), String> {
    let options = options(args)?;
    std::fs::create_dir_all(&options.state).map_err(|_| "IO_ERROR")?;
    let state = std::fs::canonicalize(&options.state).map_err(|_| "IO_ERROR")?;
    let record_path = state.join("remote.json");
    let mut record = RemoteRecord::load(&record_path);
    // Only the folder named now is shared; when it was shared before it keeps its id, as in the app, so what a phone
    // remembers about it (recent files, offline copies) still matches after a restart.
    let folder = std::fs::canonicalize(&options.folder).map_err(|_| "NOT_FOUND")?;
    record.shares.retain(|share| share.path == folder);
    let root = record.add(&folder)?;
    let (identity, _) = Identity::load_or_create(&mut record, &FileStore(state.join("secrets.json")))?;
    record.save(&record_path)?;

    let pending: Arc<Mutex<Option<mpsc::Sender<bool>>>> = Arc::default();
    let asking = pending.clone();
    let yes = options.yes;
    let hooks = Hooks {
        approve: Box::new(move |device| {
            if yes { println!("pairing “{device}”: allowed (--yes)"); return true; }
            let (answer, answered) = mpsc::channel();
            if let Ok(mut slot) = asking.lock() { *slot = Some(answer); }
            println!("“{device}” wants to pair. Allow? [y/n]");
            answered.recv_timeout(super::pairing::CODE_LIFETIME).unwrap_or(false)
        }),
        reading: Box::new(crate::settings::default_reading),
        assets: Box::new(dist_asset),
        seen: Box::new(|_| {}),
        paired: Box::new(|| {}),
    };
    let remote = Arc::new(Remote::new(record_path, record, network::computer_name(), hooks));
    let mut addresses = network::local_addresses();
    if options.loopback { addresses.push(IpAddr::V4(Ipv4Addr::LOCALHOST)); }

    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|_| "IO_ERROR")?;
    runtime.block_on(async move {
        let server = Server::start(remote.clone(), identity.server_config()?, &addresses, options.port).await.map_err(|error| error.to_string())?;
        let _advertisement = network::advertise(server.port, &remote.record().computer_id).ok();
        println!("sharing “{}” ({}) on {:?} port {}\nfingerprint {}", root.name, root.id, server.addresses, server.port, identity.fingerprint());
        show_pairing(&remote, &server, &identity.fingerprint(), &state);
        let (lines, input) = mpsc::channel::<String>();
        std::thread::spawn(move || { for line in std::io::stdin().lock().lines().map_while(Result::ok) { if lines.send(line).is_err() { break; } } });
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let Ok(line) = input.try_recv() else { continue };
            match line.trim() {
                "q" => break,
                "p" => show_pairing(&remote, &server, &identity.fingerprint(), &state),
                answer @ ("y" | "n") => match pending.lock().ok().and_then(|mut slot| slot.take()) {
                    Some(sender) => { let _ = sender.send(answer == "y"); }
                    None => println!("nothing to answer"),
                },
                _ => println!("p: new pairing code · y/n: answer a pairing · q: quit"),
            }
        }
        Ok::<(), String>(())
    })
}
