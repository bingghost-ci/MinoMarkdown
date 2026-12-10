//! Secrets kept in the user's login keychain: the AI keys (T70) and the private key of phone viewing's
//! certificate (T141). Each user passes its own service name and the error code its failures are reported as.

#[cfg(any(test, not(target_os = "macos")))]
use std::{collections::HashMap, sync::Mutex};

/// Where secrets are kept, one per account.
pub trait SecretStore: Send + Sync {
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    /// Reports whether a secret exists without reading it.
    fn has(&self, account: &str) -> bool;
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// Generic passwords in the user's login keychain under `service`; a failure is `error`.
#[cfg(target_os = "macos")]
pub struct KeychainStore { pub service: &'static str, pub error: &'static str }

#[cfg(target_os = "macos")]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[cfg(target_os = "macos")]
impl SecretStore for KeychainStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        security_framework::passwords::set_generic_password(self.service, account, secret.as_bytes()).map_err(|_| self.error.into())
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match security_framework::passwords::get_generic_password(self.service, account) {
            Ok(bytes) => String::from_utf8(bytes).map(Some).map_err(|_| self.error.into()),
            Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(_) => Err(self.error.into()),
        }
    }
    fn has(&self, account: &str) -> bool {
        use security_framework::item::{ItemClass, ItemSearchOptions};
        // Asking for attributes only never shows a keychain prompt, unlike reading the password.
        ItemSearchOptions::new().class(ItemClass::generic_password()).service(self.service).account(account).load_attributes(true).limit(1).search().is_ok_and(|found| !found.is_empty())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match security_framework::passwords::delete_generic_password(self.service, account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err(self.error.into()),
        }
    }
}

/// Keeps secrets for the life of the process only. Tests use it, and so do platforms without a keychain.
#[cfg(any(test, not(target_os = "macos")))]
#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

#[cfg(any(test, not(target_os = "macos")))]
impl SecretStore for MemoryStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.0.lock().map_err(|_| "IO_ERROR")?.insert(account.into(), secret.into());
        Ok(())
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> { Ok(self.0.lock().map_err(|_| "IO_ERROR")?.get(account).cloned()) }
    fn has(&self, account: &str) -> bool { self.0.lock().is_ok_and(|secrets| secrets.contains_key(account)) }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.0.lock().map_err(|_| "IO_ERROR")?.remove(account);
        Ok(())
    }
}
