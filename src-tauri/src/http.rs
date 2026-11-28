//! HTTP execution engine (plan §6.2).
//!
//! Requests run in Rust rather than the webview, so they are not subject to
//! browser CORS rules. Each request can be cancelled by ID, has a timeout,
//! and its response body is size-capped. Full response bodies are kept in a
//! small in-memory store so the UI can save them to disk later.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, USER_AGENT};
use reqwest::{Client, Method, Url, redirect};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::error::{AppError, AppResult};
use crate::request_doc::{Body, KeyValue, MultipartField, PartKind, RequestSettings};
use crate::vars::{Resolver, Scope};

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_REDIRECTS: usize = 10;
/// Responses above this are rejected rather than buffered.
const MAX_BODY_BYTES: u64 = 100 * 1024 * 1024;
/// Text bodies above this are not sent to the UI (they can still be saved).
const MAX_DISPLAY_BYTES: usize = 10 * 1024 * 1024;
/// Response bodies kept in memory for "save to file".
const STORE_MAX_ENTRIES: usize = 20;
const STORE_MAX_BYTES: usize = 256 * 1024 * 1024;

const APP_USER_AGENT: &str = concat!("CHAPIClient/", env!("CARGO_PKG_VERSION"));

// ---------------------------------------------------------------------------
// IPC types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequest {
    /// Chosen by the UI so it can cancel the request while it runs.
    pub request_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub body: Body,
    #[serde(default)]
    pub settings: RequestSettings,
    /// Request-level variables (highest precedence below runtime variables).
    #[serde(default)]
    pub variables: Vec<crate::model::Variable>,
    /// The request's own auth (`inherit` uses its folder or collection).
    #[serde(default)]
    pub auth: crate::auth::Auth,
    /// Pre-request and post-response scripts.
    #[serde(default)]
    pub scripts: crate::request_doc::Scripts,
    /// The request's name, for scripts (`req.name`, `pm.info.requestName`).
    #[serde(default)]
    pub name: String,
    /// Headers from auth, already resolved: added verbatim unless the request
    /// sets the same header itself.
    #[serde(skip)]
    pub extra_headers: Vec<(String, String)>,
    /// Query parameters from auth (API key in query), already resolved.
    #[serde(skip)]
    pub extra_query: Vec<(String, String)>,
    /// Receives an event-stream response's text as it arrives. With a sink,
    /// `text/event-stream` responses have no total timeout and stopping
    /// them keeps what was received.
    #[serde(skip)]
    pub stream: Option<StreamSink>,
}

/// Callback for streamed response text.
#[derive(Clone)]
pub struct StreamSink(pub Arc<dyn Fn(String) + Send + Sync>);

impl std::fmt::Debug for StreamSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StreamSink")
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ResponseBody {
    Empty,
    Text {
        text: String,
    },
    Binary,
    /// Text, but too large to display; it can be saved to a file.
    TooLarge,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    /// Until response headers arrived.
    pub ttfb_ms: f64,
    pub total_ms: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub response_id: String,
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<Header>,
    pub content_type: Option<String>,
    pub body: ResponseBody,
    /// Body size in bytes after decompression.
    pub size: u64,
    pub timing: Timing,
    /// Final URL after redirects.
    pub url: String,
    pub redirected: bool,
    /// The URL that was requested, after variables were substituted.
    pub request_url: String,
    /// An event stream that was received incrementally (and possibly stopped).
    pub streamed: bool,
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

struct StoredBody {
    id: String,
    bytes: Vec<u8>,
    content_type: Option<String>,
    url: String,
}

#[derive(Default)]
pub struct HttpEngine {
    /// One client per (follow redirects, verify TLS) so connections are reused.
    clients: Mutex<HashMap<(bool, bool), Client>>,
    inflight: Mutex<HashMap<String, Arc<Notify>>>,
    store: Mutex<VecDeque<StoredBody>>,
}

/// Removes the in-flight entry when the request finishes, however it ends.
struct InflightGuard<'a> {
    engine: &'a HttpEngine,
    id: String,
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        lock(&self.engine.inflight).remove(&self.id);
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl HttpEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels a running request (or stops a streaming one). Returns false
    /// if it was not running.
    pub fn cancel(&self, request_id: &str) -> bool {
        match lock(&self.inflight).remove(request_id) {
            Some(notify) => {
                notify.notify_one();
                true
            }
            None => false,
        }
    }

    /// Returns a stored response body with its content type and final URL.
    pub fn stored_body(&self, response_id: &str) -> Option<(Vec<u8>, Option<String>, String)> {
        lock(&self.store)
            .iter()
            .find(|b| b.id == response_id)
            .map(|b| (b.bytes.clone(), b.content_type.clone(), b.url.clone()))
    }

    pub async fn send(&self, req: SendRequest, scopes: &[Scope]) -> AppResult<HttpResponse> {
        let cancel = Arc::new(Notify::new());
        lock(&self.inflight).insert(req.request_id.clone(), cancel.clone());
        let _guard = InflightGuard {
            engine: self,
            id: req.request_id.clone(),
        };
        self.execute(req, scopes, &cancel).await
    }

    fn client(&self, follow_redirects: bool, verify_tls: bool) -> AppResult<Client> {
        let mut clients = lock(&self.clients);
        if let Some(c) = clients.get(&(follow_redirects, verify_tls)) {
            return Ok(c.clone());
        }
        let client = Client::builder()
            .user_agent(APP_USER_AGENT)
            .redirect(if follow_redirects {
                redirect::Policy::limited(MAX_REDIRECTS)
            } else {
                redirect::Policy::none()
            })
            .tls_danger_accept_invalid_certs(!verify_tls)
            .tls_danger_accept_invalid_hostnames(!verify_tls)
            .build()
            .map_err(|e| {
                AppError::Http(format!("Could not create HTTP client: {}", describe(&e)))
            })?;
        clients.insert((follow_redirects, verify_tls), client.clone());
        Ok(client)
    }

    async fn execute(
        &self,
        req: SendRequest,
        scopes: &[Scope],
        cancel: &Notify,
    ) -> AppResult<HttpResponse> {
        let prepared = prepare(&req, scopes)?;
        let settings = &req.settings;
        let follow = settings.follow_redirects.unwrap_or(true);
        let verify = settings.verify_tls.unwrap_or(true);
        let timeout_ms = settings.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
        let client = self.client(follow, verify)?;

        let mut builder = client
            .request(prepared.method, prepared.url.clone())
            .headers(prepared.headers);
        builder = match prepared.body {
            PreparedBody::None => builder,
            PreparedBody::Bytes(bytes) => builder.body(bytes),
            PreparedBody::Multipart(fields) => builder.multipart(build_multipart(fields).await?),
        };

        let started = Instant::now();
        let deadline = (timeout_ms > 0).then(|| started + Duration::from_millis(timeout_ms));
        let response = tokio::select! {
            r = until(deadline, timeout_ms, builder.send()) => r?,
            _ = cancel.notified() => return Err(AppError::Cancelled),
        };
        let ttfb = started.elapsed();

        let status = response.status();
        let http_version = format!("{:?}", response.version());
        let final_url = response.url().to_string();
        let headers: Vec<Header> = response
            .headers()
            .iter()
            .map(|(name, value)| Header {
                name: name.as_str().to_string(),
                value: String::from_utf8_lossy(value.as_bytes()).into_owned(),
            })
            .collect();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let sink = req
            .stream
            .clone()
            .filter(|_| is_event_stream(content_type.as_deref()));
        // An event stream has no natural end: no total timeout once it starts.
        let body_deadline = if sink.is_some() { None } else { deadline };
        let mut bytes = Vec::new();
        let mut pending: Vec<u8> = Vec::new();
        let mut stream = response.bytes_stream();
        loop {
            let next = tokio::select! {
                r = until(body_deadline, timeout_ms, async { Ok::<_, reqwest::Error>(stream.next().await) }) => r?,
                _ = cancel.notified() => {
                    if sink.is_some() {
                        break; // Stopping a stream keeps what was received.
                    }
                    return Err(AppError::Cancelled);
                }
            };
            let Some(chunk) = next else { break };
            let chunk = chunk.map_err(|e| classify(&e, timeout_ms))?;
            if bytes.len() as u64 + chunk.len() as u64 > MAX_BODY_BYTES {
                return Err(AppError::ResponseTooLarge(MAX_BODY_BYTES / 1024 / 1024));
            }
            bytes.extend_from_slice(&chunk);
            if let Some(sink) = &sink {
                // Only pass on complete UTF-8 sequences.
                pending.extend_from_slice(&chunk);
                let valid = match std::str::from_utf8(&pending) {
                    Ok(s) => s.len(),
                    Err(e) => e.valid_up_to(),
                };
                if valid > 0 {
                    (sink.0)(String::from_utf8_lossy(&pending[..valid]).into_owned());
                    pending.drain(..valid);
                }
            }
        }
        let total = started.elapsed();

        let response_id = uuid::Uuid::now_v7().to_string();
        let size = bytes.len() as u64;
        let body = classify_body(content_type.as_deref(), &bytes);
        self.store_body(StoredBody {
            id: response_id.clone(),
            bytes,
            content_type: content_type.clone(),
            url: final_url.clone(),
        });

        Ok(HttpResponse {
            response_id,
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").to_string(),
            http_version,
            headers,
            content_type,
            body,
            size,
            timing: Timing {
                ttfb_ms: ttfb.as_secs_f64() * 1000.0,
                total_ms: total.as_secs_f64() * 1000.0,
            },
            redirected: final_url != prepared.url.as_str(),
            url: final_url,
            request_url: prepared.url.to_string(),
            streamed: sink.is_some(),
        })
    }

    fn store_body(&self, body: StoredBody) {
        let mut store = lock(&self.store);
        store.push_back(body);
        let mut total: usize = store.iter().map(|b| b.bytes.len()).sum();
        while store.len() > STORE_MAX_ENTRIES || (total > STORE_MAX_BYTES && store.len() > 1) {
            if let Some(old) = store.pop_front() {
                total -= old.bytes.len();
            }
        }
    }
}

fn is_event_stream(content_type: Option<&str>) -> bool {
    content_type
        .and_then(|ct| ct.split(';').next())
        .is_some_and(|ct| ct.trim().eq_ignore_ascii_case("text/event-stream"))
}

/// Runs a network step with an optional overall deadline.
async fn until<T>(
    deadline: Option<Instant>,
    timeout_ms: u64,
    fut: impl std::future::Future<Output = Result<T, reqwest::Error>>,
) -> AppResult<T> {
    let timed_out = || {
        AppError::Timeout(format!(
            "No complete response within {} s. Increase the timeout in the request's Settings tab if needed.",
            timeout_ms as f64 / 1000.0
        ))
    };
    match deadline {
        Some(d) => match tokio::time::timeout_at(d.into(), fut).await {
            Ok(r) => r.map_err(|e| classify(&e, timeout_ms)),
            Err(_) => Err(timed_out()),
        },
        None => fut.await.map_err(|e| classify(&e, timeout_ms)),
    }
}

// ---------------------------------------------------------------------------
// Request preparation
// ---------------------------------------------------------------------------

enum PreparedBody {
    None,
    Bytes(Vec<u8>),
    Multipart(Vec<MultipartField>),
}

struct Prepared {
    method: Method,
    url: Url,
    headers: HeaderMap,
    body: PreparedBody,
}

/// Substitutes variables, validates the method, URL and headers, and encodes
/// the body. Everything that can fail before the network does fails here.
fn prepare(req: &SendRequest, scopes: &[Scope]) -> AppResult<Prepared> {
    let mut vars = Resolver::new(scopes);

    let raw_url = vars.resolve(req.url.trim());
    let headers: Vec<(String, String)> = req
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| (vars.resolve(h.key.trim()), vars.resolve(&h.value)))
        .collect();

    let (body, default_type): (PreparedBody, Option<&str>) = match &req.body {
        Body::None => (PreparedBody::None, None),
        Body::Json { text } => (bytes_or_none(vars.resolve(text)), Some("application/json")),
        Body::Text { text } => (
            bytes_or_none(vars.resolve(text)),
            Some("text/plain; charset=utf-8"),
        ),
        Body::Xml { text } => (bytes_or_none(vars.resolve(text)), Some("application/xml")),
        Body::Graphql { query, variables } => {
            let query = vars.resolve(query);
            let variables = vars.resolve(variables);
            let mut payload = serde_json::Map::new();
            payload.insert("query".into(), serde_json::Value::String(query));
            if !variables.trim().is_empty() {
                let parsed: serde_json::Value = serde_json::from_str(&variables).map_err(|e| {
                    AppError::InvalidInput(format!("GraphQL variables aren't valid JSON: {e}"))
                })?;
                payload.insert("variables".into(), parsed);
            }
            (
                PreparedBody::Bytes(serde_json::to_vec(&payload).unwrap_or_default()),
                Some("application/json"),
            )
        }
        Body::FormUrlEncoded { fields } => {
            let pairs: Vec<(String, String)> = fields
                .iter()
                .filter(|f| f.enabled && !f.key.is_empty())
                .map(|f| (vars.resolve(&f.key), vars.resolve(&f.value)))
                .collect();
            (
                PreparedBody::Bytes(encode_form(&pairs).into_bytes()),
                Some("application/x-www-form-urlencoded"),
            )
        }
        Body::Multipart { fields } => {
            let fields = fields
                .iter()
                .filter(|f| f.enabled && !f.key.is_empty())
                .map(|f| MultipartField {
                    key: vars.resolve(&f.key),
                    value: vars.resolve(&f.value),
                    kind: f.kind,
                    enabled: true,
                })
                .collect();
            // reqwest sets Content-Type with the boundary itself.
            (PreparedBody::Multipart(fields), None)
        }
        Body::Binary { file } => {
            let file = file
                .as_deref()
                .filter(|f| !f.trim().is_empty())
                .ok_or_else(|| {
                    AppError::InvalidInput("Choose a file for the binary body.".into())
                })?;
            let path = vars.resolve(file);
            let bytes = std::fs::read(&path).map_err(|e| {
                AppError::InvalidInput(format!("Could not read body file {path}: {e}"))
            })?;
            (PreparedBody::Bytes(bytes), Some("application/octet-stream"))
        }
    };

    let unresolved = vars.into_unresolved();
    if !unresolved.is_empty() {
        return Err(AppError::UnresolvedVariables(unresolved));
    }

    let method_name = req.method.trim().to_ascii_uppercase();
    let method = Method::from_bytes(method_name.as_bytes()).map_err(|_| {
        AppError::InvalidInput(format!("\"{method_name}\" is not a valid HTTP method."))
    })?;

    let mut url = parse_url(&raw_url)?;
    for (key, value) in &req.extra_query {
        if !url.query_pairs().any(|(k, _)| k == key.as_str()) {
            url.query_pairs_mut().append_pair(key, value);
        }
    }

    let mut header_map = HeaderMap::new();
    for (key, value) in headers {
        let name = HeaderName::from_bytes(key.as_bytes())
            .map_err(|_| AppError::InvalidInput(format!("Invalid header name: \"{key}\"")))?;
        let value = HeaderValue::from_str(&value)
            .map_err(|_| AppError::InvalidInput(format!("Invalid value for header \"{key}\"")))?;
        header_map.append(name, value);
    }
    if matches!(body, PreparedBody::Multipart(_)) {
        // A user Content-Type would lack the multipart boundary.
        header_map.remove(CONTENT_TYPE);
    } else if let Some(ct) = default_type
        && !header_map.contains_key(CONTENT_TYPE)
        && !matches!(body, PreparedBody::None)
    {
        header_map.insert(CONTENT_TYPE, HeaderValue::from_static(ct));
    }
    for (key, value) in &req.extra_headers {
        let name = HeaderName::from_bytes(key.as_bytes())
            .map_err(|_| AppError::InvalidInput(format!("Invalid auth header name: \"{key}\"")))?;
        if !header_map.contains_key(&name) {
            let value = HeaderValue::from_str(value).map_err(|_| {
                AppError::InvalidInput(format!(
                    "The {key} value from authentication contains invalid characters."
                ))
            })?;
            header_map.insert(name, value);
        }
    }
    if !header_map.contains_key(USER_AGENT) {
        header_map.insert(USER_AGENT, HeaderValue::from_static(APP_USER_AGENT));
    }

    Ok(Prepared {
        method,
        url,
        headers: header_map,
        body,
    })
}

fn bytes_or_none(text: String) -> PreparedBody {
    if text.is_empty() {
        PreparedBody::None
    } else {
        PreparedBody::Bytes(text.into_bytes())
    }
}

/// Parses a URL, assuming `http://` when no scheme is given.
pub fn parse_url(raw: &str) -> AppResult<Url> {
    if raw.is_empty() {
        return Err(AppError::InvalidInput("Enter a URL.".into()));
    }
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let url = Url::parse(&with_scheme)
        .map_err(|e| AppError::InvalidInput(format!("Invalid URL \"{raw}\": {e}")))?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        other => Err(AppError::InvalidInput(format!(
            "Unsupported URL scheme \"{other}\". Use http or https."
        ))),
    }
}

/// `application/x-www-form-urlencoded` encoding (WHATWG URL standard).
pub fn encode_form(pairs: &[(String, String)]) -> String {
    fn enc(s: &str, out: &mut String) {
        for b in s.bytes() {
            match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                    out.push(b as char)
                }
                b' ' => out.push('+'),
                _ => out.push_str(&format!("%{b:02X}")),
            }
        }
    }
    let mut out = String::new();
    for (i, (k, v)) in pairs.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        enc(k, &mut out);
        out.push('=');
        enc(v, &mut out);
    }
    out
}

async fn build_multipart(fields: Vec<MultipartField>) -> AppResult<reqwest::multipart::Form> {
    let mut form = reqwest::multipart::Form::new();
    for field in fields {
        form = match field.kind {
            PartKind::Text => form.text(field.key, field.value),
            PartKind::File => {
                if field.value.trim().is_empty() {
                    return Err(AppError::InvalidInput(format!(
                        "Choose a file for multipart field \"{}\".",
                        field.key
                    )));
                }
                let part = reqwest::multipart::Part::file(Path::new(&field.value))
                    .await
                    .map_err(|e| {
                        AppError::InvalidInput(format!(
                            "Could not read file for field \"{}\" ({}): {e}",
                            field.key, field.value
                        ))
                    })?;
                form.part(field.key, part)
            }
        };
    }
    Ok(form)
}

// ---------------------------------------------------------------------------
// Responses and errors
// ---------------------------------------------------------------------------

fn is_textual_type(content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    let essence = ct.split(';').next().unwrap_or("").trim();
    essence.starts_with("text/")
        || essence.ends_with("+json")
        || essence.ends_with("+xml")
        || matches!(
            essence,
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/ecmascript"
                | "application/x-www-form-urlencoded"
                | "application/graphql"
                | "application/x-ndjson"
                | "application/yaml"
                | "application/x-yaml"
                | "application/sql"
                | "image/svg+xml"
        )
}

fn classify_body(content_type: Option<&str>, bytes: &[u8]) -> ResponseBody {
    if bytes.is_empty() {
        return ResponseBody::Empty;
    }
    let declared_text = content_type.map(is_textual_type);
    // Without a declared type, sniff: valid UTF-8 without NUL bytes is text.
    let looks_text = || !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok();
    let is_text = match declared_text {
        Some(true) => true,
        Some(false) => false,
        None => looks_text(),
    };
    if !is_text {
        return ResponseBody::Binary;
    }
    if bytes.len() > MAX_DISPLAY_BYTES {
        return ResponseBody::TooLarge;
    }
    ResponseBody::Text {
        text: String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// Joins an error with its sources ("a: b: c"), skipping repeated messages.
fn describe(err: &dyn std::error::Error) -> String {
    let mut parts: Vec<String> = vec![err.to_string()];
    let mut source = err.source();
    while let Some(s) = source {
        let msg = s.to_string();
        if !parts.iter().any(|p| p.contains(&msg)) {
            parts.push(msg);
        }
        source = s.source();
    }
    parts.join(": ")
}

fn classify(err: &reqwest::Error, timeout_ms: u64) -> AppError {
    let message = describe(err);
    if err.is_timeout() {
        return AppError::Timeout(format!(
            "No complete response within {} s. Increase the timeout in the request's Settings tab if needed.",
            timeout_ms as f64 / 1000.0
        ));
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("certificate") || lower.contains("tls") || lower.contains("handshake") {
        return AppError::Tls(message);
    }
    if err.is_connect() {
        return AppError::Connection(message);
    }
    if err.is_redirect() {
        return AppError::Http(format!(
            "Redirect error (more than {MAX_REDIRECTS} redirects?): {message}"
        ));
    }
    AppError::Http(message)
}

/// Suggests a file name for saving a response body.
pub fn suggested_file_name(url: &str, content_type: Option<&str>) -> String {
    let ext = match content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "application/json" => "json",
        "application/xml" | "text/xml" => "xml",
        "text/html" => "html",
        "text/csv" => "csv",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        ct if ct.starts_with("text/") => "txt",
        _ => "bin",
    };
    let last = Url::parse(url)
        .ok()
        .and_then(|u| u.path_segments()?.next_back().map(str::to_string))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "response".into());
    let safe: String = last
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.contains('.') {
        safe
    } else {
        format!("{safe}.{ext}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{body_string, header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn req(method: &str, url: String) -> SendRequest {
        SendRequest {
            request_id: uuid::Uuid::now_v7().to_string(),
            method: method.into(),
            url,
            headers: vec![],
            body: Body::None,
            settings: RequestSettings::default(),
            variables: vec![],
            auth: crate::auth::Auth::Inherit,
            scripts: Default::default(),
            name: String::new(),
            extra_headers: vec![],
            extra_query: vec![],
            stream: None,
        }
    }

    fn kv(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.into(),
            value: value.into(),
            enabled: true,
        }
    }

    #[tokio::test]
    async fn get_with_query_and_headers() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/orders"))
            .and(query_param("status", "open"))
            .and(header("x-trace", "abc"))
            .and(header("user-agent", APP_USER_AGENT))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(serde_json::json!({ "ok": true })),
            )
            .expect(1)
            .mount(&server)
            .await;

        let mut r = req("get", format!("{}/orders?status=open", server.uri()));
        r.headers = vec![
            kv("X-Trace", "abc"),
            KeyValue {
                key: "X-Off".into(),
                value: "1".into(),
                enabled: false,
            },
        ];
        let res = HttpEngine::new().send(r, &[]).await.unwrap();

        assert_eq!(res.status, 200);
        assert_eq!(res.status_text, "OK");
        assert!(matches!(&res.body, ResponseBody::Text { text } if text == r#"{"ok":true}"#));
        assert_eq!(res.size, 11);
        assert!(res.content_type.unwrap().starts_with("application/json"));
        assert!(res.timing.total_ms >= res.timing.ttfb_ms);
    }

    #[tokio::test]
    async fn json_body_gets_default_content_type_but_user_type_wins() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("content-type", "application/json"))
            .and(body_string(r#"{"a":1}"#))
            .respond_with(ResponseTemplate::new(201))
            .mount(&server)
            .await;
        Mock::given(method("PUT"))
            .and(header("content-type", "application/vnd.custom+json"))
            .respond_with(ResponseTemplate::new(204))
            .mount(&server)
            .await;

        let engine = HttpEngine::new();
        let mut post = req("POST", server.uri());
        post.body = Body::Json {
            text: r#"{"a":1}"#.into(),
        };
        assert_eq!(engine.send(post, &[]).await.unwrap().status, 201);

        let mut put = req("PUT", server.uri());
        put.body = Body::Json { text: "{}".into() };
        put.headers = vec![kv("Content-Type", "application/vnd.custom+json")];
        let res = engine.send(put, &[]).await.unwrap();
        assert_eq!(res.status, 204);
        assert!(matches!(res.body, ResponseBody::Empty));
    }

    #[tokio::test]
    async fn form_and_multipart_bodies() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/form"))
            .and(header("content-type", "application/x-www-form-urlencoded"))
            .and(body_string("name=Jane+Doe&tags=a%26b"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/upload"))
            .respond_with(|r: &wiremock::Request| {
                let ct = r
                    .headers
                    .get("content-type")
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_string();
                let body = String::from_utf8_lossy(&r.body).into_owned();
                let ok = ct.starts_with("multipart/form-data; boundary=")
                    && body.contains("name=\"note\"")
                    && body.contains("hello")
                    && body.contains("filename=\"upload.txt\"")
                    && body.contains("file contents");
                ResponseTemplate::new(if ok { 200 } else { 400 })
            })
            .mount(&server)
            .await;

        let engine = HttpEngine::new();
        let mut form = req("POST", format!("{}/form", server.uri()));
        form.body = Body::FormUrlEncoded {
            fields: vec![
                kv("name", "Jane Doe"),
                kv("tags", "a&b"),
                KeyValue {
                    key: "off".into(),
                    value: "x".into(),
                    enabled: false,
                },
            ],
        };
        assert_eq!(engine.send(form, &[]).await.unwrap().status, 200);

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("upload.txt");
        std::fs::write(&file, "file contents").unwrap();
        let mut upload = req("POST", format!("{}/upload", server.uri()));
        upload.headers = vec![kv("Content-Type", "text/plain")]; // must be ignored
        upload.body = Body::Multipart {
            fields: vec![
                MultipartField {
                    key: "note".into(),
                    value: "hello".into(),
                    kind: PartKind::Text,
                    enabled: true,
                },
                MultipartField {
                    key: "file".into(),
                    value: file.display().to_string(),
                    kind: PartKind::File,
                    enabled: true,
                },
            ],
        };
        assert_eq!(engine.send(upload, &[]).await.unwrap().status, 200);
    }

    #[tokio::test]
    async fn binary_body_from_file() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("content-type", "application/octet-stream"))
            .and(wiremock::matchers::body_bytes(vec![0u8, 1, 2, 255]))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![0u8, 159, 146, 150]))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data.bin");
        std::fs::write(&file, [0u8, 1, 2, 255]).unwrap();

        let engine = HttpEngine::new();
        let mut r = req("POST", server.uri());
        r.body = Body::Binary {
            file: Some(file.display().to_string()),
        };
        let res = engine.send(r, &[]).await.unwrap();
        assert_eq!(res.status, 200);
        assert!(matches!(res.body, ResponseBody::Binary));
        let (bytes, _, _) = engine.stored_body(&res.response_id).unwrap();
        assert_eq!(bytes, vec![0u8, 159, 146, 150]);
    }

    #[tokio::test]
    async fn custom_method_and_variables() {
        let server = MockServer::start().await;
        Mock::given(method("PROPFIND"))
            .and(path("/v2/items"))
            .respond_with(ResponseTemplate::new(207))
            .mount(&server)
            .await;
        let scopes = [Scope::from([
            ("base".to_string(), server.uri()),
            ("v".to_string(), "2".to_string()),
        ])];
        let r = req("PROPFIND", "{{base}}/v{{v}}/items".into());
        assert_eq!(
            HttpEngine::new().send(r, &scopes).await.unwrap().status,
            207
        );
    }

    #[tokio::test]
    async fn unresolved_variables_fail_before_sending() {
        let mut r = req("GET", "{{base_url}}/x".into());
        r.headers = vec![kv("Authorization", "Bearer {{token}}")];
        match HttpEngine::new().send(r, &[]).await {
            Err(AppError::UnresolvedVariables(v)) => assert_eq!(v, ["base_url", "token"]),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[tokio::test]
    async fn redirects_follow_by_default_and_can_be_disabled() {
        let server = MockServer::start().await;
        Mock::given(path("/old"))
            .respond_with(ResponseTemplate::new(302).insert_header("location", "/new"))
            .mount(&server)
            .await;
        Mock::given(path("/new"))
            .respond_with(ResponseTemplate::new(200).set_body_string("moved"))
            .mount(&server)
            .await;

        let engine = HttpEngine::new();
        let res = engine
            .send(req("GET", format!("{}/old", server.uri())), &[])
            .await
            .unwrap();
        assert_eq!(res.status, 200);
        assert!(res.redirected);
        assert!(res.url.ends_with("/new"));

        let mut no_follow = req("GET", format!("{}/old", server.uri()));
        no_follow.settings.follow_redirects = Some(false);
        let res = engine.send(no_follow, &[]).await.unwrap();
        assert_eq!(res.status, 302);
        assert!(!res.redirected);
    }

    #[tokio::test]
    async fn timeout_and_cancel() {
        let server = MockServer::start().await;
        Mock::given(path("/slow"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(5)))
            .mount(&server)
            .await;

        let engine = HttpEngine::new();
        let mut slow = req("GET", format!("{}/slow", server.uri()));
        slow.settings.timeout_ms = Some(200);
        assert!(matches!(
            engine.send(slow, &[]).await,
            Err(AppError::Timeout(_))
        ));

        let r = req("GET", format!("{}/slow", server.uri()));
        let id = r.request_id.clone();
        let started = Instant::now();
        let (result, cancelled) = tokio::join!(engine.send(r, &[]), async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            engine.cancel(&id)
        });
        assert!(cancelled);
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(!engine.cancel(&id), "entry removed after completion");
    }

    #[tokio::test]
    async fn connection_errors_are_classified() {
        // `.invalid` never resolves (RFC 6761), so this fails at DNS lookup. (A
        // closed local port is not portable: some firewalls silently drop the
        // connection attempt instead of refusing it.)
        let mut r = req("GET", "http://chapi-client-test.invalid/".into());
        r.settings.timeout_ms = Some(10_000);
        let err = HttpEngine::new().send(r, &[]).await.unwrap_err();
        assert!(matches!(err, AppError::Connection(_)), "{err:?}");
    }

    #[tokio::test]
    async fn auth_headers_and_query_are_verbatim_and_user_headers_win() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/a"))
            .and(query_param("api_key", "k {{x}}"))
            .and(header("authorization", "Bearer from-auth"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/b"))
            .and(header("authorization", "Mine"))
            .respond_with(ResponseTemplate::new(204))
            .mount(&server)
            .await;

        let engine = HttpEngine::new();
        let mut r = req("GET", format!("{}/a", server.uri()));
        r.extra_headers = vec![("Authorization".into(), "Bearer from-auth".into())];
        // Already resolved: "{{x}}" must not be treated as a variable again.
        r.extra_query = vec![("api_key".into(), "k {{x}}".into())];
        assert_eq!(engine.send(r, &[]).await.unwrap().status, 200);

        let mut r = req("GET", format!("{}/b", server.uri()));
        r.headers = vec![kv("Authorization", "Mine")];
        r.extra_headers = vec![("Authorization".into(), "Bearer from-auth".into())];
        assert_eq!(engine.send(r, &[]).await.unwrap().status, 204);
    }

    #[test]
    fn validation_errors() {
        let bad = |method: &str, url: &str| prepare(&req(method, url.into()), &[]).err().unwrap();
        assert!(matches!(bad("GET", ""), AppError::InvalidInput(_)));
        assert!(matches!(bad("GET", "ftp://x"), AppError::InvalidInput(_)));
        assert!(matches!(
            bad("BAD METHOD", "http://x"),
            AppError::InvalidInput(_)
        ));
        let mut r = req("GET", "http://x".into());
        r.headers = vec![kv("Bad Header", "v")];
        assert!(matches!(prepare(&r, &[]), Err(AppError::InvalidInput(_))));
    }

    #[test]
    fn url_without_scheme_defaults_to_http() {
        assert_eq!(
            parse_url("localhost:8080/a").unwrap().as_str(),
            "http://localhost:8080/a"
        );
    }

    #[test]
    fn body_classification() {
        assert!(matches!(classify_body(None, b""), ResponseBody::Empty));
        assert!(matches!(
            classify_body(Some("application/problem+json"), b"{}"),
            ResponseBody::Text { .. }
        ));
        assert!(matches!(
            classify_body(Some("image/png"), b"\x89PNG"),
            ResponseBody::Binary
        ));
        assert!(matches!(
            classify_body(None, b"plain"),
            ResponseBody::Text { .. }
        ));
        assert!(matches!(classify_body(None, b"a\0b"), ResponseBody::Binary));
        let big = vec![b'a'; MAX_DISPLAY_BYTES + 1];
        assert!(matches!(
            classify_body(Some("text/plain"), &big),
            ResponseBody::TooLarge
        ));
    }

    #[test]
    fn form_encoding() {
        let pairs = vec![
            ("a b".to_string(), "x=y&z".to_string()),
            ("é".to_string(), "*-._~".to_string()),
        ];
        assert_eq!(encode_form(&pairs), "a+b=x%3Dy%26z&%C3%A9=*-._%7E");
    }

    #[test]
    fn suggested_names() {
        assert_eq!(
            suggested_file_name(
                "https://x/api/orders",
                Some("application/json; charset=utf-8")
            ),
            "orders.json"
        );
        assert_eq!(
            suggested_file_name("https://x/files/report.pdf", Some("application/pdf")),
            "report.pdf"
        );
        assert_eq!(suggested_file_name("https://x/", None), "response.bin");
    }

    #[test]
    fn store_evicts_oldest() {
        let engine = HttpEngine::new();
        for i in 0..(STORE_MAX_ENTRIES + 5) {
            engine.store_body(StoredBody {
                id: i.to_string(),
                bytes: vec![1],
                content_type: None,
                url: String::new(),
            });
        }
        assert!(engine.stored_body("0").is_none());
        assert!(
            engine
                .stored_body(&(STORE_MAX_ENTRIES + 4).to_string())
                .is_some()
        );
    }

    #[tokio::test]
    async fn graphql_body_is_sent_as_json() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("content-type", "application/json"))
            .and(body_string(
                r#"{"query":"query($id: ID!) { user(id: $id) { name } }","variables":{"id":"7"}}"#,
            ))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;
        let mut r = req("post", server.uri());
        r.body = Body::Graphql {
            query: "query($id: ID!) { user(id: $id) { name } }".into(),
            variables: "{ \"id\": \"{{userId}}\" }".into(),
        };
        let scopes = vec![std::collections::HashMap::from([(
            "userId".to_string(),
            "7".to_string(),
        )])];
        assert_eq!(
            HttpEngine::new()
                .send(r.clone(), &scopes)
                .await
                .unwrap()
                .status,
            200
        );

        r.body = Body::Graphql {
            query: "{ a }".into(),
            variables: "{ nope".into(),
        };
        assert!(matches!(
            HttpEngine::new().send(r, &scopes).await,
            Err(AppError::InvalidInput(m)) if m.contains("GraphQL variables")
        ));
    }

    /// A server that sends an event stream in chunks, then waits.
    async fn sse_server(close_after: bool) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
            // "é" split across two writes checks UTF-8 handling.
            for chunk in [
                &b"event: tick\ndata: {\"n\":1}\n\n"[..],
                &b"data: caf\xc3"[..],
                &b"\xa9\n\n"[..],
            ] {
                sock.write_all(chunk).await.unwrap();
                sock.flush().await.unwrap();
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            if !close_after {
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
        format!("http://{addr}/events")
    }

    #[tokio::test]
    async fn event_streams_arrive_incrementally_and_can_be_stopped() {
        let url = sse_server(false).await;
        let engine = Arc::new(HttpEngine::new());
        let got = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink_got = got.clone();
        let mut r = req("get", url);
        r.settings.timeout_ms = Some(150); // only applies until the stream starts
        r.stream = Some(StreamSink(Arc::new(move |t| {
            sink_got.lock().unwrap().push(t)
        })));
        let id = r.request_id.clone();
        let e2 = engine.clone();
        let task = tokio::spawn(async move { e2.send(r, &[]).await });
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            got.lock().unwrap().concat(),
            "event: tick\ndata: {\"n\":1}\n\ndata: café\n\n"
        );
        assert!(got.lock().unwrap().len() >= 2, "delivered in pieces");
        assert!(engine.cancel(&id));
        let res = task.await.unwrap().unwrap();
        assert!(res.streamed);
        assert!(
            matches!(&res.body, ResponseBody::Text { text } if text.ends_with("data: café\n\n"))
        );
    }

    #[tokio::test]
    async fn event_streams_without_a_sink_are_buffered() {
        let url = sse_server(true).await;
        let res = HttpEngine::new().send(req("get", url), &[]).await.unwrap();
        assert!(!res.streamed);
        assert!(matches!(&res.body, ResponseBody::Text { text } if text.contains("data: café")));
    }
}
