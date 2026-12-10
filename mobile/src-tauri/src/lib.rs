//! Mino Reader (T143–T146): the phone side of phone viewing. It reads, and only reads, the folders a paired Mac
//! shares. The webview has no network or file permissions; this crate talks to the Mac (`client`) and hands the
//! page what it asked for.

pub mod client;

/// Whether the webview may load this URL as a page: only the app's own entry page. On Android Tauri serves it
/// as `http://tauri.localhost`; a desktop build (tests and development only) as `tauri://localhost`.
fn navigation_allowed(url: &tauri::Url) -> bool {
    let entry = matches!(url.path(), "" | "/" | "/index.html");
    match url.scheme() {
        "http" | "https" => url.host_str() == Some("tauri.localhost") && entry,
        "tauri" => url.host_str() == Some("localhost") && entry,
        "about" => url.path() == "blank",
        _ => false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let guard = tauri::plugin::Builder::<tauri::Wry>::new("mino-navigation").on_navigation(|_webview, url| navigation_allowed(url)).build();
    tauri::Builder::default()
        .plugin(guard)
        // Images and fonts of the Mac's documents come through `mino-remote:` (T145). Until then nothing is served.
        .register_asynchronous_uri_scheme_protocol("mino-remote", |_ctx, _request, responder| {
            responder.respond(tauri::http::Response::builder().status(404).body(Vec::new()).unwrap_or_default());
        })
        .run(tauri::generate_context!())
        .expect("Mino Reader could not start");
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_the_app_page_may_load() {
        for url in ["http://tauri.localhost/", "http://tauri.localhost/index.html", "https://tauri.localhost", "tauri://localhost", "about:blank"] {
            assert!(super::navigation_allowed(&url.parse().unwrap()), "{url}");
        }
        for url in ["http://tauri.localhost/notes.md", "https://example.com/", "http://192.168.1.8:47615/", "file:///etc/hosts", "http://mino-remote.localhost/x", "javascript:alert(1)", "data:text/html,hi"] {
            assert!(!super::navigation_allowed(&url.parse().unwrap()), "{url}");
        }
    }
}
