//! Pairing (T141, changed by T148): the phone sends the password the user set on the Mac and gets a long-lived key.
//! The Mac keeps only a PBKDF2 hash of the password and the SHA-256 of each key; nobody has to be at the Mac. Wrong
//! passwords are counted, and after too many the Mac stops trying them for a while.

use super::shares::RemoteRecord;
use serde::{Deserialize, Serialize};
use std::{num::NonZeroU32, time::{Duration, Instant}};

/// The most phones that may be paired at once.
pub const MAX_DEVICES: usize = 16;
/// Wrong passwords within `LOCKOUT` after which every attempt is refused until `LOCKOUT` has passed since the first.
pub const MAX_FAILURES: u32 = 10;
pub const LOCKOUT: Duration = Duration::from_secs(10 * 60);
/// PBKDF2-HMAC-SHA256 rounds: about a tenth of a second on the Mac, once per pairing.
const ROUNDS: u32 = 100_000;

/// A paired phone. `id` is the phone's own id; `key_hash` the SHA-256 of the key it was given.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device { pub id: String, pub name: String, pub key_hash: String, pub paired_at: u64, #[serde(default)] pub last_seen: u64 }

/// The password as the record keeps it: a random salt and the PBKDF2 hash, both hex.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Password { pub salt: String, pub hash: String }

fn derive(salt: &[u8], password: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    ring::pbkdf2::derive(ring::pbkdf2::PBKDF2_HMAC_SHA256, NonZeroU32::new(ROUNDS).unwrap_or(NonZeroU32::MIN), salt, password.as_bytes(), &mut out);
    out
}

impl Password {
    /// `None` for a password the protocol does not accept.
    pub fn new(password: &str) -> Option<Self> {
        if !mino_remote_protocol::valid_password(password) { return None; }
        let salt = super::random_hex(16);
        Some(Self { hash: crate::fs::hex(&derive(salt.as_bytes(), password)), salt })
    }

    pub fn matches(&self, password: &str) -> bool {
        let Some(expected) = mino_remote_protocol::from_hex(&self.hash) else { return false };
        ring::pbkdf2::verify(ring::pbkdf2::PBKDF2_HMAC_SHA256, NonZeroU32::new(ROUNDS).unwrap_or(NonZeroU32::MIN), self.salt.as_bytes(), password.as_bytes(), &expected).is_ok()
    }
}

/// Wrong passwords seen lately, from any phone.
#[derive(Default)]
pub struct Failures { first: Option<Instant>, count: u32 }

impl Failures {
    /// Whether attempts are refused now.
    pub fn locked(&mut self, now: Instant) -> bool {
        if self.first.is_some_and(|first| now.duration_since(first) >= LOCKOUT) { *self = Self::default(); }
        self.count >= MAX_FAILURES
    }
    pub fn failed(&mut self, now: Instant) { self.first.get_or_insert(now); self.count += 1; }
    pub fn clear(&mut self) { *self = Self::default(); }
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
    fn a_password_is_kept_as_a_salted_hash() {
        let password = Password::new("书房 1234").unwrap();
        assert!(password.matches("书房 1234"));
        assert!(!password.matches("书房 1235") && !password.matches(""));
        assert!(!password.hash.contains("1234") && password.hash.len() == 64);
        assert_ne!(Password::new("书房 1234").unwrap().hash, password.hash, "each password gets its own salt");
        assert!(Password::new("123").is_none() && Password::new("a\nbcd").is_none());
    }

    #[test]
    fn too_many_wrong_passwords_lock_pairing_for_a_while() {
        let now = Instant::now();
        let mut failures = Failures::default();
        for _ in 0..MAX_FAILURES { assert!(!failures.locked(now)); failures.failed(now); }
        assert!(failures.locked(now + Duration::from_secs(1)));
        assert!(!failures.locked(now + LOCKOUT));
        failures.failed(now);
        failures.clear();
        assert!(!failures.locked(now));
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
