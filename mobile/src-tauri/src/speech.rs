//! Reading aloud (T149): the page's requests passed to the phone's text-to-speech (`mino_reader_device`, Kotlin
//! `Speech.kt`). Only the actions below go through, and the text stays on the phone: voices that need the network
//! are never offered. Off Android there is no engine, and the page hides the button.

use serde_json::Value;
use tauri::{AppHandle, Runtime};

/// What the page may ask of the engine.
pub const ACTIONS: &[&str] = &["voices", "start", "pause", "resume", "seek", "configure", "preview", "stop", "sleep", "state"];
/// The most sentences one start hands over: a 20 MiB document cut into sentences stays far below it.
const MAX_SENTENCES: usize = 200_000;

/// Checks a request before it reaches the engine: a known action, and a bounded list of sentences.
fn checked(args: &Value) -> Result<(), String> {
    let action = args.get("action").and_then(Value::as_str).unwrap_or_default();
    if !ACTIONS.contains(&action) { return Err("SPEECH_FAILED".into()); }
    if let Some(sentences) = args.get("sentences") {
        if sentences.as_array().is_none_or(|list| list.len() > MAX_SENTENCES) { return Err("SPEECH_FAILED".into()); }
    }
    Ok(())
}

#[tauri::command]
pub async fn reader_speech<R: Runtime>(app: AppHandle<R>, args: Value) -> Result<Value, String> {
    checked(&args)?;
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        let app = app.clone();
        return tauri::async_runtime::spawn_blocking(move || app.state::<mino_reader_device::Device<R>>().speech(args)).await.map_err(|_| "SPEECH_FAILED".to_string())?;
    }
    #[cfg(not(target_os = "android"))]
    { let _ = app; Err("SPEECH_UNAVAILABLE".into()) }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn only_known_actions_and_bounded_lists_pass() {
        assert!(super::checked(&json!({ "action": "start", "sentences": [{ "text": "你好。" }] })).is_ok());
        assert!(super::checked(&json!({ "action": "state" })).is_ok());
        assert!(super::checked(&json!({ "action": "sleep", "minutes": 30 })).is_ok());
        assert!(super::checked(&json!({ "action": "speak" })).is_err());
        assert!(super::checked(&json!({})).is_err());
        assert!(super::checked(&json!({ "action": "start", "sentences": "text" })).is_err());
    }
}
