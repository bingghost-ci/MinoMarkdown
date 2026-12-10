//! Talking to a paired Mac (T143): HTTPS that trusts exactly the certificate the pairing code named.
//!
//! The webview never makes a request of its own (its CSP has no network source); every request goes through here,
//! as `POST /v1/<operation>` with the protocol version and, once paired, the phone's key.

use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Bytes, Request};
use hyper_util::rt::TokioIo;
use mino_remote_protocol::{pinned::PinnedVerifier, KEY_HEADER, PROTOCOL_VERSION, VERSION_HEADER};
use std::{sync::Arc, time::Duration};

/// How long connecting, and then the whole of one request, may take. `watch` waits longer on purpose.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// The most one answer may hold: a document of the desktop's 20 MiB limit, with room for JSON escaping.
const MAX_ANSWER_BYTES: usize = 48 * 1024 * 1024;

/// Where a Mac is and how to know it: an address, its port and the pinned certificate.
#[derive(Clone, Debug)]
pub struct Endpoint { pub address: String, pub port: u16, pub fingerprint: String }

/// An answer: the body and its type. An error answer is turned into its code.
#[derive(Debug)]
pub struct Answer { pub body: Vec<u8>, pub content_type: String }

/// The codes the phone itself gives when it gets no answer from the Mac.
pub const UNREACHABLE: &str = "UNREACHABLE";
pub const CERTIFICATE_MISMATCH: &str = "CERTIFICATE_MISMATCH";

/// The cryptography of the phone's side, ring, as on the Mac (see `tls::provider` there for why).
#[allow(deprecated)]
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> { Arc::new(rustls::crypto::ring::default_provider()) }

fn tls_config(fingerprint: &str) -> Result<Arc<rustls::ClientConfig>, String> {
    let provider = provider();
    let verifier = PinnedVerifier::new(fingerprint, provider.clone()).ok_or(CERTIFICATE_MISMATCH)?;
    let mut config = rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().map_err(|_| UNREACHABLE)?
        .dangerous().with_custom_certificate_verifier(Arc::new(verifier)).with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// Sends one request. `timeout` bounds the whole exchange after connecting.
pub async fn post(endpoint: &Endpoint, operation: &str, key: Option<&str>, body: Vec<u8>, timeout: Duration) -> Result<Answer, String> {
    let address: std::net::IpAddr = endpoint.address.parse().map_err(|_| UNREACHABLE)?;
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect((address, endpoint.port))).await.map_err(|_| UNREACHABLE)?.map_err(|_| UNREACHABLE)?;
    let name = rustls::pki_types::ServerName::try_from("mino.local").map_err(|_| UNREACHABLE)?;
    let connector = tokio_rustls::TlsConnector::from(tls_config(&endpoint.fingerprint)?);
    let tls = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(name, stream)).await.map_err(|_| UNREACHABLE)?.map_err(|error| {
        // The pin failing is told apart: the Mac at this address is not the one that was paired.
        if error.to_string().contains("does not match the pairing") { CERTIFICATE_MISMATCH } else { UNREACHABLE }
    })?;
    let exchange = async move {
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tls)).await.map_err(|_| UNREACHABLE)?;
        tokio::spawn(connection);
        let mut request = Request::post(format!("/v1/{operation}")).header("host", "mino.local").header("content-type", "application/json").header(VERSION_HEADER, PROTOCOL_VERSION.to_string());
        if let Some(key) = key { request = request.header(KEY_HEADER, key); }
        let request = request.body(Full::new(Bytes::from(body))).map_err(|_| UNREACHABLE)?;
        let response = sender.send_request(request).await.map_err(|_| UNREACHABLE)?;
        let status = response.status();
        let content_type = response.headers().get("content-type").and_then(|value| value.to_str().ok()).unwrap_or("").to_owned();
        let body = Limited::new(response.into_body(), MAX_ANSWER_BYTES).collect().await.map_err(|_| UNREACHABLE)?.to_bytes().to_vec();
        if status.is_success() { Ok(Answer { body, content_type }) } else { Err(code_of(&body)) }
    };
    tokio::time::timeout(timeout, exchange).await.map_err(|_| UNREACHABLE.to_string())?
}

/// The code an error answer carries, or `IO_ERROR` for anything that is not one.
fn code_of(body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    if !text.is_empty() && text.len() <= 40 && text.bytes().all(|byte| byte.is_ascii_uppercase() || byte == b'_') { text.into_owned() } else { "IO_ERROR".into() }
}

/// A request with the usual timeout, its answer read as JSON.
pub async fn call<T: serde::de::DeserializeOwned>(endpoint: &Endpoint, operation: &str, key: Option<&str>, body: &impl serde::Serialize) -> Result<T, String> {
    let body = serde_json::to_vec(body).map_err(|_| "IO_ERROR")?;
    let answer = post(endpoint, operation, key, body, REQUEST_TIMEOUT).await?;
    serde_json::from_slice(&answer.body).map_err(|_| "IO_ERROR".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A TLS server that answers every connection with `status` and `body`, and the SHA-256 of its certificate.
    async fn server(status: &'static str, body: &'static str) -> (u16, String) {
        let key = rcgen::KeyPair::generate().unwrap();
        let certificate = rcgen::CertificateParams::new(vec!["mino.local".to_owned()]).unwrap().self_signed(&key).unwrap();
        let fingerprint = mino_remote_protocol::hex(&mino_remote_protocol::sha256(certificate.der()));
        let config = rustls::ServerConfig::builder_with_provider(provider()).with_safe_default_protocol_versions().unwrap().with_no_client_auth()
            .with_single_cert(vec![certificate.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(key.serialize_der().into())).unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(mut tls) = acceptor.accept(stream).await else { continue };
                let mut buffer = vec![0u8; 4096];
                let read = tls.read(&mut buffer).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_lowercase();
                let body = if request.contains("x-mino-key: k") && request.contains("x-mino-protocol: 1") { body } else { "MISSING_HEADERS" };
                let _ = tls.write_all(format!("HTTP/1.1 {status}\r\ncontent-type: text/plain\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
                let _ = tls.shutdown().await;
            }
        });
        (port, fingerprint)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_the_paired_certificate_is_trusted() {
        let (port, fingerprint) = server("200 OK", "hello").await;
        let endpoint = Endpoint { address: "127.0.0.1".into(), port, fingerprint: fingerprint.clone() };
        let answer = post(&endpoint, "info", Some("k"), b"{}".to_vec(), REQUEST_TIMEOUT).await.unwrap();
        assert_eq!(answer.body, b"hello");
        let other = Endpoint { fingerprint: "0".repeat(64), ..endpoint.clone() };
        assert_eq!(post(&other, "info", Some("k"), b"{}".to_vec(), REQUEST_TIMEOUT).await.unwrap_err(), CERTIFICATE_MISMATCH);
        let malformed = Endpoint { fingerprint: "zz".into(), ..endpoint };
        assert_eq!(post(&malformed, "info", Some("k"), b"{}".to_vec(), REQUEST_TIMEOUT).await.unwrap_err(), CERTIFICATE_MISMATCH);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_error_answer_becomes_its_code_and_silence_is_unreachable() {
        let (port, fingerprint) = server("401 Unauthorized", "UNAUTHORIZED").await;
        let endpoint = Endpoint { address: "127.0.0.1".into(), port, fingerprint };
        assert_eq!(post(&endpoint, "info", Some("k"), Vec::new(), REQUEST_TIMEOUT).await.unwrap_err(), "UNAUTHORIZED");
        let closed = { let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); listener.local_addr().unwrap().port() };
        let nowhere = Endpoint { address: "127.0.0.1".into(), port: closed, fingerprint: "0".repeat(64) };
        assert_eq!(post(&nowhere, "info", None, Vec::new(), REQUEST_TIMEOUT).await.unwrap_err(), UNREACHABLE);
        assert_eq!(code_of(b"<html>"), "IO_ERROR");
    }
}
