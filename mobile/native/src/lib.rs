//! Mino Reader's Android code (T144), called from the app's Rust only, never from the page:
//! - `discover`: the Macs advertising `_mino._tcp` on the Wi-Fi now, found with `NsdManager` while a multicast
//!   lock is held;
//! - `seal` and `unseal`: a phone's key encrypted with an AES key that never leaves the Android Keystore, so the
//!   file in the app's storage is of no use elsewhere;
//! - `device_name`: what the phone is called, for the Mac's pairing dialog;
//! - `speech`: reading aloud with the phone's text-to-speech engine (T149, `android/.../Speech.kt`).
//!
//! On other platforms (the Rust tests run on the Mac) there is nothing here, and the app does without.

use serde::{Deserialize, Serialize};

/// A Mac that answered the search.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Found { pub name: String, pub addresses: Vec<String>, pub port: u16, pub id: String }

#[cfg(target_os = "android")]
mod android {
    use super::Found;
    use serde::{Deserialize, Serialize};
    use tauri::{plugin::{Builder, PluginHandle, TauriPlugin}, Manager, Runtime};

    pub struct Device<R: Runtime>(PluginHandle<R>);

    #[derive(Serialize)]
    struct DiscoverArgs { seconds: u32, service: &'static str }
    #[derive(Deserialize)]
    struct DiscoverReply { found: Vec<Found> }
    #[derive(Serialize)]
    struct Data<'a> { data: &'a str }
    #[derive(Deserialize)]
    struct DataReply { data: String }

    impl<R: Runtime> Device<R> {
        /// Blocks for about `seconds`; call it off the main thread.
        pub fn discover(&self, seconds: u32, service: &'static str) -> Result<Vec<Found>, String> {
            self.0.run_mobile_plugin::<DiscoverReply>("discover", DiscoverArgs { seconds, service }).map(|reply| reply.found).map_err(|_| "DISCOVERY_FAILED".into())
        }
        /// Encrypts text; the answer is base64. `unseal` gives the text back.
        pub fn seal(&self, plain: &str) -> Result<String, String> {
            self.0.run_mobile_plugin::<DataReply>("seal", Data { data: plain }).map(|reply| reply.data).map_err(|_| "KEYSTORE_FAILED".into())
        }
        pub fn unseal(&self, sealed: &str) -> Result<String, String> {
            self.0.run_mobile_plugin::<DataReply>("unseal", Data { data: sealed }).map(|reply| reply.data).map_err(|_| "KEYSTORE_FAILED".into())
        }
        /// Passes a reading-aloud request on as it is; the answer is where the reading is.
        pub fn speech(&self, args: serde_json::Value) -> Result<serde_json::Value, String> {
            self.0.run_mobile_plugin::<serde_json::Value>("speech", args).map_err(|error| match error {
                tauri::plugin::mobile::PluginInvokeError::InvokeRejected(rejected) if rejected.message.as_deref() == Some("SPEECH_UNAVAILABLE") => "SPEECH_UNAVAILABLE".into(),
                _ => "SPEECH_FAILED".into(),
            })
        }
        pub fn device_name(&self) -> Option<String> {
            self.0.run_mobile_plugin::<DataReply>("deviceName", ()).ok().map(|reply| reply.data)
        }
    }

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("mino-device").setup(|app, api| {
            let handle = api.register_android_plugin("app.mino.reader.device", "DevicePlugin")?;
            app.manage(Device(handle));
            Ok(())
        }).build()
    }
}

#[cfg(target_os = "android")]
pub use android::{init, Device};
