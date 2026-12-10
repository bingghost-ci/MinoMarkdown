//! Shares one folder with phones over the local network, as the app's phone viewing does, for development:
//! `cargo run --manifest-path src-tauri/Cargo.toml --example remote_dev_server -- <folder> [--state <dir>] [--port <n>] [--loopback] [--yes]`.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(message) = mino_markdown_lib::remote_dev_server(&args) {
        eprintln!("{message}");
        std::process::exit(1);
    }
}
