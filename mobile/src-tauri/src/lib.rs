//! Mino Reader (T143–T148): the phone side of phone viewing. It reads, and only reads, the folders a paired Mac
//! shares. The webview has no network or file permissions; this crate talks to the Mac (`client`) and hands the
//! page what it asked for.

pub mod client;
pub mod offline;
pub mod reader;
pub mod speech;
pub mod store;

/// Whether the webview may load this URL as a page: only the app's own entry page, and the document frame the
/// reading page writes itself (`about:srcdoc`, T145). On Android Tauri serves it
/// as `http://tauri.localhost`; a desktop build (tests and development only) as `tauri://localhost`.
fn navigation_allowed(url: &tauri::Url) -> bool {
    let entry = matches!(url.path(), "" | "/" | "/index.html");
    match url.scheme() {
        "http" | "https" => url.host_str() == Some("tauri.localhost") && entry,
        "tauri" => url.host_str() == Some("localhost") && entry,
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        _ => false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let guard = tauri::plugin::Builder::<tauri::Wry>::new("mino-navigation").on_navigation(|_webview, url| navigation_allowed(url)).build();
    let builder = tauri::Builder::default().plugin(guard);
    // This app's own Android code: Bonjour, the Keystore and the phone's name (T144).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(mino_reader_device::init());
    builder
        .setup(|app| Ok(reader::manage(app.handle())?))
        .invoke_handler(tauri::generate_handler![reader::reader_computers, reader::reader_pair, reader::reader_forget, reader::reader_set_address, reader::reader_request, reader::reader_range, reader::reader_image, reader::reader_asset, reader::reader_offline, reader::reader_nearby, reader::reader_offline_list, reader::reader_offline_delete, reader::reader_offline_clear, speech::reader_speech])
        .run(tauri::generate_context!())
        .expect("Mino Reader could not start");
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_the_app_page_may_load() {
        for url in ["http://tauri.localhost/", "http://tauri.localhost/index.html", "https://tauri.localhost", "tauri://localhost", "about:blank", "about:srcdoc"] {
            assert!(super::navigation_allowed(&url.parse().unwrap()), "{url}");
        }
        for url in ["http://tauri.localhost/notes.md", "https://example.com/", "http://192.168.1.8:47615/", "file:///etc/hosts", "http://mino-remote.localhost/x", "javascript:alert(1)", "data:text/html,hi"] {
            assert!(!super::navigation_allowed(&url.parse().unwrap()), "{url}");
        }
    }
}
