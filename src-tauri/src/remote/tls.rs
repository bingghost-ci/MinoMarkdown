//! The server's certificate (T141): self-signed, made once, its private key in the keychain and the certificate
//! itself in `remote.json`. Phones trust it because the pairing code carries its SHA-256, not because any authority
//! signed it, so it is long-lived and names nothing in particular.

use super::shares::RemoteRecord;
use crate::keychain::SecretStore;
use mino_remote_protocol::{from_hex, hex, sha256};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::sync::Arc;

pub const KEYCHAIN_SERVICE: &str = "app.mino.markdown.remote";
pub const KEYCHAIN_ERROR: &str = "REMOTE_KEYCHAIN";
const KEY_ACCOUNT: &str = "certificate-key";

pub struct Identity { pub certificate: Vec<u8>, key: Vec<u8> }

/// The cryptography both ends use: ring. rustls 0.23.48 deprecates ring's ready-made provider because it lacks
/// post-quantum key exchange; the alternative (aws-lc-rs) adds a C build with CMake for the Mac and the phone alike.
/// These connections stay on the local network, pin one certificate and carry documents, not lasting secrets, so
/// ring stays (decided 2026-12-10, T141); switching later only changes this function and the phone's copy.
#[allow(deprecated)]
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> { Arc::new(rustls::crypto::ring::default_provider()) }

impl Identity {
    /// The certificate and key this Mac uses, made when there is none yet or when either half is missing. A new
    /// certificate makes every earlier pairing useless (the phones pin the old one), so those phones are forgotten.
    /// Returns whether the record changed and must be saved.
    pub fn load_or_create(record: &mut RemoteRecord, secrets: &dyn SecretStore) -> Result<(Self, bool), String> {
        let certificate = record.certificate.as_deref().and_then(from_hex);
        if let (Some(certificate), Some(key)) = (certificate, secrets.get(KEY_ACCOUNT)?.as_deref().and_then(from_hex)) {
            return Ok((Self { certificate, key }, false));
        }
        let identity = Self::generate()?;
        secrets.set(KEY_ACCOUNT, &hex(&identity.key))?;
        record.certificate = Some(hex(&identity.certificate));
        record.devices.clear();
        Ok((identity, true))
    }

    fn generate() -> Result<Self, String> {
        let key = rcgen::KeyPair::generate().map_err(|_| "TLS_ERROR")?;
        let mut params = rcgen::CertificateParams::new(vec!["mino.local".to_owned()]).map_err(|_| "TLS_ERROR")?;
        params.distinguished_name.push(rcgen::DnType::CommonName, "Mino");
        params.not_before = rcgen::date_time_ymd(2025, 1, 1);
        params.not_after = rcgen::date_time_ymd(2125, 1, 1);
        let certificate = params.self_signed(&key).map_err(|_| "TLS_ERROR")?;
        Ok(Self { certificate: certificate.der().to_vec(), key: key.serialize_der() })
    }

    /// What the pairing code carries: the certificate's SHA-256 in lowercase hex.
    pub fn fingerprint(&self) -> String { hex(&sha256(&self.certificate)) }

    /// The server side of TLS: TLS 1.2 and 1.3 with ring, HTTP/1.1, no client certificates (phones prove
    /// themselves with their key, inside the encrypted connection).
    pub fn server_config(&self) -> Result<Arc<rustls::ServerConfig>, String> {
        let mut config = rustls::ServerConfig::builder_with_provider(provider()).with_safe_default_protocol_versions().map_err(|_| "TLS_ERROR")?
            .with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from(self.certificate.clone())], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key.clone())))
            .map_err(|_| "TLS_ERROR")?;
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(config))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::MemoryStore;

    #[test]
    fn the_identity_is_made_once_and_kept() {
        let secrets = MemoryStore::default();
        let mut record = RemoteRecord::default();
        record.add_device("phone-aaaaaaaaaaaaaaaa", "p", 1);
        let (first, changed) = Identity::load_or_create(&mut record, &secrets).unwrap();
        assert!(changed && record.devices.is_empty());
        assert_eq!(first.fingerprint().len(), 64);
        record.add_device("phone-aaaaaaaaaaaaaaaa", "p", 2);
        let (second, changed) = Identity::load_or_create(&mut record, &secrets).unwrap();
        assert!(!changed && record.devices.len() == 1);
        assert_eq!(first.fingerprint(), second.fingerprint());
        assert!(second.server_config().is_ok());
        // Without its key the certificate is useless: both are made again and the pairings go with them.
        secrets.delete(KEY_ACCOUNT).unwrap();
        let (third, changed) = Identity::load_or_create(&mut record, &secrets).unwrap();
        assert!(changed && record.devices.is_empty());
        assert_ne!(third.fingerprint(), first.fingerprint());
    }
}
