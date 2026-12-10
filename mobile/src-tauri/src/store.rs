//! The Macs this phone is paired with (T144), in `computers.json` in the app's own storage. A Mac's key is kept
//! sealed: on Android with a key that never leaves the Keystore (`mobile/native`), so the file alone opens nothing.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const RECORD_NAME: &str = "computers.json";
const RECORD_VERSION: u32 = 1;
const RECORD_LIMIT: u64 = 256 * 1024;
/// The most Macs one phone keeps; pairing another replaces nothing and is refused.
pub const MAX_COMPUTERS: usize = 16;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Computer {
    /// The Mac's id (`computerId`), the same in its Bonjour record.
    pub id: String,
    pub name: String,
    /// The addresses and port the pairing code named.
    pub addresses: Vec<String>,
    pub port: u16,
    /// SHA-256 of the Mac's certificate: the only certificate trusted for it.
    pub fingerprint: String,
    /// The key the Mac gave this phone, sealed.
    pub key: String,
    /// Where it answered last, tried first next time.
    #[serde(default)]
    pub last_address: Option<String>,
    #[serde(default)]
    pub last_port: Option<u16>,
    /// An address the user typed, tried when the others fail.
    #[serde(default)]
    pub manual: Option<(String, u16)>,
    pub paired_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Record { pub version: u32, pub device_id: String, #[serde(default)] pub computers: Vec<Computer> }

impl Record {
    pub fn new(device_id: String) -> Self { Self { version: RECORD_VERSION, device_id, computers: Vec::new() } }

    /// The record at `path`; a missing or unreadable one is a new record with a new device id.
    pub fn load(path: &Path, new_id: impl FnOnce() -> String) -> Self {
        let read = std::fs::metadata(path).ok().filter(|meta| meta.len() <= RECORD_LIMIT).and_then(|_| std::fs::read(path).ok());
        read.and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|record| record.version == RECORD_VERSION && mino_remote_protocol::valid_id(&record.device_id) && record.computers.len() <= MAX_COMPUTERS)
            .unwrap_or_else(|| Self::new(new_id()))
    }

    /// Written beside and renamed over, so a crash leaves the old record or the new one.
    pub fn save(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|_| "IO_ERROR")?;
        if bytes.len() as u64 > RECORD_LIMIT { return Err("IO_ERROR".into()); }
        if let Some(parent) = path.parent() { std::fs::create_dir_all(parent).map_err(|_| "IO_ERROR")?; }
        let partial = path.with_extension("json.partial");
        std::fs::write(&partial, bytes).map_err(|_| "IO_ERROR")?;
        std::fs::rename(&partial, path).map_err(|_| "IO_ERROR".into())
    }

    /// Adds a Mac, or replaces the one with the same id (it was paired again).
    pub fn put(&mut self, computer: Computer) -> Result<(), String> {
        if let Some(existing) = self.computers.iter_mut().find(|existing| existing.id == computer.id) { *existing = computer; return Ok(()); }
        if self.computers.len() >= MAX_COMPUTERS { return Err("TOO_MANY_COMPUTERS".into()); }
        self.computers.push(computer);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<&Computer, String> { self.computers.iter().find(|computer| computer.id == id).ok_or_else(|| "UNKNOWN_COMPUTER".into()) }
    pub fn get_mut(&mut self, id: &str) -> Result<&mut Computer, String> { self.computers.iter_mut().find(|computer| computer.id == id).ok_or_else(|| "UNKNOWN_COMPUTER".into()) }
    pub fn forget(&mut self, id: &str) { self.computers.retain(|computer| computer.id != id); }
}

pub fn record_path(directory: &Path) -> PathBuf { directory.join(RECORD_NAME) }

/// An address typed by the user: an IPv4 or IPv6 address, with or without a port (`[v6]:port` for IPv6).
pub fn parse_address(text: &str, default_port: u16) -> Result<(String, u16), String> {
    let text = text.trim();
    if let Ok(address) = text.parse::<std::net::IpAddr>() { return Ok((address.to_string(), default_port)); }
    if let Ok(socket) = text.parse::<std::net::SocketAddr>() { return Ok((socket.ip().to_string(), socket.port())); }
    Err("INVALID_ADDRESS".into())
}

/// The places to try a Mac, in order: where it answered last, where Bonjour finds it now, the addresses of the
/// pairing code, and the one the user typed. Each once.
pub fn candidates(computer: &Computer, found: &[(String, u16)]) -> Vec<(String, u16)> {
    let mut list: Vec<(String, u16)> = Vec::new();
    let mut add = |address: &str, port: u16| { if !list.iter().any(|(known, known_port)| known == address && *known_port == port) { list.push((address.to_owned(), port)); } };
    if let Some(address) = &computer.last_address { add(address, computer.last_port.unwrap_or(computer.port)); }
    for (address, port) in found { add(address, *port); }
    for address in &computer.addresses { add(address, computer.port); }
    if let Some((address, port)) = &computer.manual { add(address, *port); }
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    fn computer(id: &str) -> Computer {
        Computer { id: id.into(), name: "书房的 Mac".into(), addresses: vec!["192.168.1.160".into(), "fd00::1".into()], port: 53847, fingerprint: "a".repeat(64), key: "sealed".into(), last_address: None, last_port: None, manual: None, paired_at: 1 }
    }

    #[test]
    fn the_record_survives_a_round_trip_and_a_bad_file_starts_over() {
        let directory = std::env::temp_dir().join(format!("mino-reader-store-{}", std::process::id()));
        let path = record_path(&directory);
        let mut record = Record::new("phone-0000000000000001".into());
        record.put(computer("0123456789abcdef01234567")).unwrap();
        record.save(&path).unwrap();
        assert_eq!(Record::load(&path, || unreachable!()), record);
        std::fs::write(&path, b"{not json").unwrap();
        assert_eq!(Record::load(&path, || "phone-0000000000000002".into()).device_id, "phone-0000000000000002");
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn pairing_again_replaces_and_the_number_of_macs_is_bounded() {
        let mut record = Record::new("phone-0000000000000001".into());
        record.put(computer("0123456789abcdef01234567")).unwrap();
        record.put(Computer { name: "改名后".into(), ..computer("0123456789abcdef01234567") }).unwrap();
        assert_eq!(record.computers.len(), 1);
        assert_eq!(record.get("0123456789abcdef01234567").unwrap().name, "改名后");
        for index in 1..MAX_COMPUTERS { record.put(computer(&format!("{index:024}"))).unwrap(); }
        assert_eq!(record.put(computer("ffffffffffffffffffffffff")).unwrap_err(), "TOO_MANY_COMPUTERS");
        record.forget("0123456789abcdef01234567");
        assert!(record.get("0123456789abcdef01234567").is_err());
    }

    #[test]
    fn addresses_are_tried_last_good_first_then_found_then_paired_then_typed() {
        let mut mac = computer("0123456789abcdef01234567");
        mac.last_address = Some("192.168.1.20".into());
        mac.last_port = Some(50000);
        mac.manual = Some(("10.0.2.2".into(), 53847));
        let found = vec![("192.168.1.20".to_owned(), 50000), ("192.168.1.30".to_owned(), 53847)];
        let order: Vec<String> = candidates(&mac, &found).into_iter().map(|(address, port)| format!("{address}:{port}")).collect();
        assert_eq!(order, ["192.168.1.20:50000", "192.168.1.30:53847", "192.168.1.160:53847", "fd00::1:53847", "10.0.2.2:53847"]);
    }

    #[test]
    fn typed_addresses() {
        assert_eq!(parse_address(" 192.168.1.8 ", 53847).unwrap(), ("192.168.1.8".into(), 53847));
        assert_eq!(parse_address("192.168.1.8:6000", 53847).unwrap(), ("192.168.1.8".into(), 6000));
        assert_eq!(parse_address("[fd00::1]:6000", 1).unwrap(), ("fd00::1".into(), 6000));
        for bad in ["", "mac.local", "192.168.1.8:99999", "http://192.168.1.8"] { assert!(parse_address(bad, 1).is_err(), "{bad}"); }
    }
}
