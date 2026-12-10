// The Android half lives in `android/`; the page calls none of it, so there are no commands to allow.
fn main() {
    tauri_plugin::Builder::new(&[]).android_path("android").build();
}
