//! WebSocket client (plan §6.8). A connection is opened from a request
//! (URL, headers and auth resolved like HTTP requests), then messages are
//! sent and received until either side closes. Everything that happens is
//! reported as `WsEvent`s.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::{
    CloseFrame, WebSocketConfig, frame::coding::CloseCode,
};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{Connector, connect_async_tls_with_config};

use crate::error::{AppError, AppResult};
use crate::http::Header;
use crate::vars::{Resolver, Scope};

const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
/// Longer text messages are truncated in events (the UI log), not on the wire.
const MAX_EVENT_TEXT: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WsEvent {
    pub connection_id: String,
    /// "message" (received), "sent", "closed" or "error".
    pub kind: &'static str,
    pub text: Option<String>,
    /// Size of a binary message.
    pub binary: Option<usize>,
    pub truncated: bool,
    pub code: Option<u16>,
    pub reason: Option<String>,
    /// Unix time in milliseconds.
    pub at: f64,
}

fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

impl WsEvent {
    fn new(id: &str, kind: &'static str) -> Self {
        Self {
            connection_id: id.to_string(),
            kind,
            text: None,
            binary: None,
            truncated: false,
            code: None,
            reason: None,
            at: now(),
        }
    }

    fn with_text(mut self, text: &str) -> Self {
        if text.len() > MAX_EVENT_TEXT {
            let mut end = MAX_EVENT_TEXT;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            self.text = Some(text[..end].to_string());
            self.truncated = true;
        } else {
            self.text = Some(text.to_string());
        }
        self
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WsOpened {
    pub connection_id: String,
    /// The URL connected to, after variables were substituted.
    pub url: String,
    /// The subprotocol the server chose, if any.
    pub protocol: Option<String>,
    /// Handshake response headers.
    pub headers: Vec<Header>,
}

/// A connection target, with variables already substituted.
pub struct WsTarget {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub verify_tls: bool,
    pub timeout: Duration,
    /// Variable scopes, for `{{variables}}` in messages.
    pub scopes: Vec<Scope>,
}

enum Command {
    Text(String),
    Close,
}

struct Conn {
    tx: mpsc::UnboundedSender<Command>,
    scopes: Vec<Scope>,
}

#[derive(Default)]
pub struct WsManager {
    conns: Mutex<HashMap<String, Conn>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Accepts any certificate (only when the request turns TLS checks off).
#[derive(Debug)]
struct NoVerify(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn tls_connector(verify: bool) -> AppResult<Connector> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| AppError::Tls(e.to_string()))?;
    let config = if verify {
        builder
            .with_platform_verifier()
            .map_err(|e| AppError::Tls(e.to_string()))?
            .with_no_client_auth()
    } else {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify(provider)))
            .with_no_client_auth()
    };
    Ok(Connector::Rustls(Arc::new(config)))
}

fn describe(e: &WsError) -> AppError {
    match e {
        WsError::Http(resp) => AppError::Http(format!(
            "The server refused the WebSocket connection with HTTP {}.",
            resp.status()
        )),
        WsError::Tls(t) => AppError::Tls(t.to_string()),
        WsError::Io(io) => AppError::Connection(io.to_string()),
        WsError::Url(u) => AppError::InvalidInput(format!("Invalid WebSocket URL: {u}")),
        other => {
            let text = other.to_string();
            if text.to_ascii_lowercase().contains("certificate") {
                AppError::Tls(text)
            } else {
                AppError::Connection(text)
            }
        }
    }
}

impl WsManager {
    /// Opens a connection. Events are passed to `emit` until it closes.
    pub async fn connect(
        &self,
        target: WsTarget,
        emit: impl Fn(WsEvent) + Send + Sync + 'static,
    ) -> AppResult<WsOpened> {
        let url = target.url.trim().to_string();
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("ws://") || lower.starts_with("wss://")) {
            return Err(AppError::InvalidInput(
                "A WebSocket URL starts with ws:// or wss://.".into(),
            ));
        }
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|e| describe(&e))?;
        for (k, v) in &target.headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|_| AppError::InvalidInput(format!("Invalid header name: \"{k}\"")))?;
            let value = HeaderValue::from_str(v)
                .map_err(|_| AppError::InvalidInput(format!("Invalid value for header \"{k}\"")))?;
            request.headers_mut().append(name, value);
        }
        let connector = if lower.starts_with("wss://") {
            tls_connector(target.verify_tls)?
        } else {
            Connector::Plain
        };
        let mut config = WebSocketConfig::default();
        config.max_message_size = Some(MAX_MESSAGE_BYTES);
        config.max_frame_size = Some(MAX_MESSAGE_BYTES);
        let connecting =
            connect_async_tls_with_config(request, Some(config), false, Some(connector));
        let (stream, response) = tokio::time::timeout(target.timeout, connecting)
            .await
            .map_err(|_| {
                AppError::Timeout(format!(
                    "The WebSocket handshake didn't finish within {} s.",
                    target.timeout.as_secs_f64()
                ))
            })?
            .map_err(|e| describe(&e))?;

        let id = uuid::Uuid::now_v7().to_string();
        let headers = response
            .headers()
            .iter()
            .map(|(n, v)| Header {
                name: n.as_str().to_string(),
                value: String::from_utf8_lossy(v.as_bytes()).into_owned(),
            })
            .collect::<Vec<_>>();
        let protocol = response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let (tx, mut rx) = mpsc::unbounded_channel::<Command>();
        lock(&self.conns).insert(
            id.clone(),
            Conn {
                tx,
                scopes: target.scopes,
            },
        );
        let conn_id = id.clone();
        let (mut sink, mut source) = stream.split();
        tokio::spawn(async move {
            let ev = |kind| WsEvent::new(&conn_id, kind);
            loop {
                tokio::select! {
                    incoming = source.next() => match incoming {
                        Some(Ok(Message::Text(text))) => emit(ev("message").with_text(text.as_str())),
                        Some(Ok(Message::Binary(bytes))) => {
                            let mut e = ev("message");
                            e.binary = Some(bytes.len());
                            emit(e);
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let mut e = ev("closed");
                            if let Some(f) = frame {
                                e.code = Some(u16::from(f.code));
                                e.reason = Some(f.reason.to_string());
                            }
                            emit(e);
                            break;
                        }
                        Some(Ok(_)) => {} // ping/pong are answered automatically
                        Some(Err(err)) => {
                            let mut e = ev("error");
                            e.reason = Some(describe(&err).to_string());
                            emit(e);
                            emit(ev("closed"));
                            break;
                        }
                        None => {
                            emit(ev("closed"));
                            break;
                        }
                    },
                    cmd = rx.recv() => match cmd {
                        Some(Command::Text(text)) => {
                            match sink.send(Message::Text(text.clone().into())).await {
                                Ok(()) => emit(ev("sent").with_text(&text)),
                                Err(err) => {
                                    let mut e = ev("error");
                                    e.reason = Some(describe(&err).to_string());
                                    emit(e);
                                }
                            }
                        }
                        Some(Command::Close) | None => {
                            let _ = sink
                                .send(Message::Close(Some(CloseFrame { code: CloseCode::Normal, reason: "".into() })))
                                .await;
                            // Wait briefly for the server's close frame.
                            let waited = tokio::time::timeout(Duration::from_secs(3), async {
                                while let Some(Ok(m)) = source.next().await {
                                    if let Message::Close(frame) = m {
                                        return frame;
                                    }
                                }
                                None
                            })
                            .await;
                            let mut e = ev("closed");
                            e.code = Some(1000);
                            if let Ok(Some(f)) = waited {
                                e.code = Some(u16::from(f.code));
                                e.reason = Some(f.reason.to_string());
                            }
                            emit(e);
                            break;
                        }
                    }
                }
            }
        });
        Ok(WsOpened {
            connection_id: id,
            url,
            protocol,
            headers,
        })
    }

    /// Sends a text message; `{{variables}}` are substituted first.
    pub fn send(&self, connection_id: &str, text: &str) -> AppResult<()> {
        let conns = lock(&self.conns);
        let conn = conns.get(connection_id).ok_or_else(|| {
            AppError::InvalidInput("This connection is closed. Connect again.".into())
        })?;
        let mut vars = Resolver::new(&conn.scopes);
        let resolved = vars.resolve(text);
        let unresolved = vars.into_unresolved();
        if !unresolved.is_empty() {
            return Err(AppError::UnresolvedVariables(unresolved));
        }
        conn.tx
            .send(Command::Text(resolved))
            .map_err(|_| AppError::InvalidInput("This connection is closed. Connect again.".into()))
    }

    /// Starts closing a connection. Returns false if it isn't open.
    pub fn close(&self, connection_id: &str) -> bool {
        match lock(&self.conns).remove(connection_id) {
            Some(conn) => conn.tx.send(Command::Close).is_ok(),
            None => false,
        }
    }

    /// Forgets a connection the server closed.
    pub fn forget(&self, connection_id: &str) {
        lock(&self.conns).remove(connection_id);
    }
}

/// Resolves a WebSocket target from a request's URL, headers and auth output.
pub fn target(
    url: &str,
    headers: &[crate::model::KeyValue],
    auth_headers: &[(String, String)],
    auth_query: &[(String, String)],
    settings: &crate::request_doc::RequestSettings,
    scopes: Vec<Scope>,
) -> AppResult<WsTarget> {
    let mut vars = Resolver::new(&scopes);
    let mut url = vars.resolve(url.trim());
    let mut out: Vec<(String, String)> = headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| (vars.resolve(h.key.trim()), vars.resolve(&h.value)))
        .collect();
    let unresolved = vars.into_unresolved();
    if !unresolved.is_empty() {
        return Err(AppError::UnresolvedVariables(unresolved));
    }
    for (k, v) in auth_headers {
        if !out.iter().any(|(x, _)| x.eq_ignore_ascii_case(k)) {
            out.push((k.clone(), v.clone()));
        }
    }
    if !auth_query.is_empty() {
        let mut parsed = reqwest::Url::parse(&url)
            .map_err(|e| AppError::InvalidInput(format!("Invalid WebSocket URL: {e}")))?;
        for (k, v) in auth_query {
            parsed.query_pairs_mut().append_pair(k, v);
        }
        url = parsed.to_string();
    }
    let timeout_ms = settings
        .timeout_ms
        .unwrap_or(crate::http::DEFAULT_TIMEOUT_MS);
    Ok(WsTarget {
        url,
        headers: out,
        verify_tls: settings.verify_tls.unwrap_or(true),
        timeout: if timeout_ms == 0 {
            Duration::from_secs(3600)
        } else {
            Duration::from_millis(timeout_ms)
        },
        scopes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap as Map;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    #[allow(clippy::result_large_err)]
    /// Echo server that records the handshake's X-Token header and chooses
    /// the "chat" subprotocol.
    async fn echo_server() -> (String, Arc<Mutex<Option<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(None));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = accept_hdr_async(tcp, |req: &Request, mut resp: Response| {
                *seen2.lock().unwrap() = req
                    .headers()
                    .get("x-token")
                    .map(|v| v.to_str().unwrap().to_string());
                if let Some(p) = req.headers().get("sec-websocket-protocol") {
                    resp.headers_mut()
                        .insert("sec-websocket-protocol", p.clone());
                }
                Ok(resp)
            })
            .await
            .unwrap();
            let (mut tx, mut rx) = ws.split();
            while let Some(Ok(m)) = rx.next().await {
                match m {
                    Message::Text(t) if t.as_str() == "bye" => {
                        tx.send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Away,
                            reason: "done".into(),
                        })))
                        .await
                        .unwrap();
                        break;
                    }
                    Message::Text(t) => tx
                        .send(Message::Text(format!("echo: {t}").into()))
                        .await
                        .unwrap(),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });
        (format!("ws://{addr}/chat"), seen)
    }

    fn scopes() -> Vec<Scope> {
        vec![Map::from([
            ("name".to_string(), "ann".to_string()),
            ("token".to_string(), "t0k".to_string()),
        ])]
    }

    async fn next(rx: &mut mpsc::UnboundedReceiver<WsEvent>) -> WsEvent {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }

    #[tokio::test]
    async fn connect_send_receive_and_server_close() {
        let (url, seen) = echo_server().await;
        let mgr = WsManager::default();
        let headers = [crate::model::KeyValue {
            key: "X-Token".into(),
            value: "{{token}}".into(),
            enabled: true,
        }];
        let t = target(
            &url,
            &headers,
            &[("Sec-WebSocket-Protocol".into(), "chat".into())],
            &[],
            &Default::default(),
            scopes(),
        )
        .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let opened = mgr
            .connect(t, move |e| {
                let _ = tx.send(e);
            })
            .await
            .unwrap();
        assert_eq!(opened.protocol.as_deref(), Some("chat"));
        assert_eq!(seen.lock().unwrap().as_deref(), Some("t0k"));

        mgr.send(&opened.connection_id, "hi {{name}}").unwrap();
        let sent = next(&mut rx).await;
        assert_eq!((sent.kind, sent.text.as_deref()), ("sent", Some("hi ann")));
        let got = next(&mut rx).await;
        assert_eq!(
            (got.kind, got.text.as_deref()),
            ("message", Some("echo: hi ann"))
        );

        assert!(matches!(
            mgr.send(&opened.connection_id, "{{nope}}"),
            Err(AppError::UnresolvedVariables(_))
        ));

        mgr.send(&opened.connection_id, "bye").unwrap();
        let _ = next(&mut rx).await; // sent
        let closed = next(&mut rx).await;
        assert_eq!(closed.kind, "closed");
        assert_eq!(closed.code, Some(1001));
        assert_eq!(closed.reason.as_deref(), Some("done"));
    }

    #[tokio::test]
    async fn client_close_and_errors() {
        let (url, _) = echo_server().await;
        let mgr = WsManager::default();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let t = target(
            &url,
            &[],
            &[],
            &[("api_key".into(), "a b".into())],
            &Default::default(),
            vec![],
        )
        .unwrap();
        assert!(t.url.ends_with("/chat?api_key=a+b"));
        let opened = mgr
            .connect(t, move |e| {
                let _ = tx.send(e);
            })
            .await
            .unwrap();
        assert!(mgr.close(&opened.connection_id));
        let closed = next(&mut rx).await;
        assert_eq!(closed.kind, "closed");
        assert!(!mgr.close(&opened.connection_id), "already closed");
        assert!(mgr.send(&opened.connection_id, "x").is_err());

        let bad = target(
            "http://example.com",
            &[],
            &[],
            &[],
            &Default::default(),
            vec![],
        )
        .unwrap();
        assert!(matches!(
            mgr.connect(bad, |_| {}).await,
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            target(
                "ws://{{host}}/x",
                &[],
                &[],
                &[],
                &Default::default(),
                vec![]
            ),
            Err(AppError::UnresolvedVariables(_))
        ));
        // Nothing listening (an unused port on localhost).
        let free = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let t = target(
            &format!("ws://127.0.0.1:{port}/"),
            &[],
            &[],
            &[],
            &Default::default(),
            vec![],
        )
        .unwrap();
        assert!(mgr.connect(t, |_| {}).await.is_err());
    }
}
