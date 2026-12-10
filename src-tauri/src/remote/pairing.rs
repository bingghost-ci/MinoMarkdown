//! Pairing (T141): a one-time code shown on the Mac, the user's yes in a native dialog, then a long-lived key
//! for the phone. The Mac keeps only the SHA-256 of each key.

use super::shares::RemoteRecord;
use mino_remote_protocol::{CODE_ALPHABET, CODE_LENGTH};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

/// How long a pairing code shown on the Mac stays valid, and how long the Mac waits for the user's answer.
pub const CODE_LIFETIME: Duration = Duration::from_secs(120);
/// Wrong codes after which the code shown is withdrawn.
pub const MAX_FAILURES: u8 = 5;
/// The most phones that may be paired at once.
pub const MAX_DEVICES: usize = 16;

/// A paired phone. `id` is the phone's own id; `key_hash` the SHA-256 of the key it was given.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device { pub id: String, pub name: String, pub key_hash: String, pub paired_at: u64, #[serde(default)] pub last_seen: u64 }

/// The code the Mac shows now, while it may be used.
pub struct PairingWindow { pub code: String, opened: Instant, failures: u8 }

impl PairingWindow {
    pub fn open(now: Instant) -> Self {
        let code = (0..CODE_LENGTH).map(|_| CODE_ALPHABET[unsafe { libc::arc4random_uniform(CODE_ALPHABET.len() as u32) } as usize] as char).collect();
        Self { code, opened: now, failures: 0 }
    }
    pub fn expired(&self, now: Instant) -> bool { now.duration_since(self.opened) >= CODE_LIFETIME }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Attempt { Accepted, Wrong, Closed }

/// Tries a code against the window that is open. A right code closes the window, so it is used once; an expired
/// window, or one that has seen `MAX_FAILURES` wrong codes, is closed too.
pub fn attempt(window: &mut Option<PairingWindow>, code: &str, now: Instant) -> Attempt {
    let Some(open) = window.as_mut() else { return Attempt::Closed };
    if open.expired(now) { *window = None; return Attempt::Closed; }
    if same(code.as_bytes(), open.code.as_bytes()) { *window = None; return Attempt::Accepted; }
    open.failures += 1;
    if open.failures >= MAX_FAILURES { *window = None; }
    Attempt::Wrong
}

/// Compares in time that does not depend on where the first difference is.
fn same(a: &[u8], b: &[u8]) -> bool { a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0 }

fn key_hash(key: &str) -> String { crate::fs::sha256_hex(key.as_bytes()) }

impl RemoteRecord {
    /// Records a newly paired phone and returns its key. The same phone pairing again replaces its earlier entry
    /// (and key); past the limit the phone seen longest ago is dropped.
    pub fn add_device(&mut self, id: &str, name: &str, now: u64) -> String {
        let key = super::random_hex(32);
        self.devices.retain(|device| device.id != id);
        while self.devices.len() >= MAX_DEVICES {
            let oldest = self.devices.iter().enumerate().min_by_key(|(_, device)| device.last_seen.max(device.paired_at)).map(|(index, _)| index).unwrap_or(0);
            self.devices.remove(oldest);
        }
        self.devices.push(Device { id: id.into(), name: name.into(), key_hash: key_hash(&key), paired_at: now, last_seen: now });
        key
    }

    /// The phone a key belongs to.
    pub fn device_for(&self, key: &str) -> Option<&Device> {
        if key.len() != 64 { return None; }
        let hash = key_hash(key);
        self.devices.iter().find(|device| same(device.key_hash.as_bytes(), hash.as_bytes()))
    }

    pub fn remove_device(&mut self, id: &str) { self.devices.retain(|device| device.id != id); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_used_once_and_withdrawn_after_wrong_tries_or_time() {
        let now = Instant::now();
        let mut window = Some(PairingWindow::open(now));
        let code = window.as_ref().unwrap().code.clone();
        assert!(mino_remote_protocol::valid_code(&code));
        assert_eq!(attempt(&mut window, &code, now), Attempt::Accepted);
        assert_eq!(attempt(&mut window, &code, now), Attempt::Closed);

        let mut window = Some(PairingWindow::open(now));
        for _ in 0..MAX_FAILURES - 1 { assert_eq!(attempt(&mut window, "WRONGWRONG", now), Attempt::Wrong); }
        let code = window.as_ref().unwrap().code.clone();
        assert_eq!(attempt(&mut window, "WRONGWRONG", now), Attempt::Wrong);
        assert_eq!(attempt(&mut window, &code, now), Attempt::Closed);

        let mut window = Some(PairingWindow::open(now));
        let code = window.as_ref().unwrap().code.clone();
        assert_eq!(attempt(&mut window, &code, now + CODE_LIFETIME), Attempt::Closed);
        assert!(window.is_none());
        assert_ne!(PairingWindow::open(now).code, PairingWindow::open(now).code);
    }

    #[test]
    fn keys_identify_their_phone_until_it_is_removed() {
        let mut record = RemoteRecord::default();
        let key = record.add_device("phone-aaaaaaaaaaaaaaaa", "小米 14", 10);
        assert_eq!(key.len(), 64);
        assert_eq!(record.device_for(&key).unwrap().name, "小米 14");
        assert!(!record.devices[0].key_hash.contains(&key));
        assert!(record.device_for(&"0".repeat(64)).is_none());
        assert!(record.device_for("short").is_none());
        let again = record.add_device("phone-aaaaaaaaaaaaaaaa", "小米 14", 20);
        assert!(record.device_for(&key).is_none());
        assert!(record.device_for(&again).is_some());
        assert_eq!(record.devices.len(), 1);
        record.remove_device("phone-aaaaaaaaaaaaaaaa");
        assert!(record.device_for(&again).is_none());
    }

    #[test]
    fn past_the_limit_the_phone_seen_longest_ago_goes() {
        let mut record = RemoteRecord::default();
        let first = record.add_device("phone-0000000000000000", "old", 1);
        for index in 1..MAX_DEVICES { record.add_device(&format!("phone-{index:016}"), "p", 100 + index as u64); }
        assert!(record.device_for(&first).is_some());
        record.add_device("phone-new0000000000000", "new", 500);
        assert_eq!(record.devices.len(), MAX_DEVICES);
        assert!(record.device_for(&first).is_none());
    }
}
