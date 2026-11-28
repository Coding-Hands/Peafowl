//! OAuth 2.0 tokens (plan §6.3).
//!
//! - Client credentials: fetched (and re-fetched when expired) automatically.
//! - Authorization code with PKCE (RFC 7636): opens the system browser and
//!   receives the redirect on a loopback address (RFC 8252 §7.3), so no
//!   embedded web view ever sees the user's password.
//! - Tokens are stored in the OS credential store, keyed by workspace,
//!   environment and the token endpoint/client/scope, and refreshed with the
//!   refresh token when they expire.

use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::auth::{ClientAuth, GrantType, OAuth2Config, with_prefix};
use crate::error::{AppError, AppResult};
use crate::http::encode_form;
use crate::secrets::SecretStore;
use crate::vars::Resolver;

/// Treat tokens as expired this long before they actually expire.
const EXPIRY_MARGIN_SECS: u64 = 30;
const BROWSER_TIMEOUT: Duration = Duration::from_secs(300);
const TOKEN_TIMEOUT: Duration = Duration::from_secs(30);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn err(msg: impl Into<String>) -> AppError {
    AppError::Auth(msg.into())
}

/// An OAuth configuration with every variable substituted.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub grant_type: GrantType,
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: String,
    pub scope: String,
    pub audience: String,
    pub use_pkce: bool,
    pub redirect_uri: String,
    pub client_auth: ClientAuth,
    pub token_prefix: String,
}

pub fn resolve(cfg: &OAuth2Config, vars: &mut Resolver) -> Resolved {
    let mut r = |s: &str| vars.resolve(s).trim().to_string();
    Resolved {
        grant_type: cfg.grant_type,
        auth_url: r(&cfg.auth_url),
        token_url: r(&cfg.token_url),
        client_id: r(&cfg.client_id),
        client_secret: r(&cfg.client_secret),
        scope: r(&cfg.scope),
        audience: r(&cfg.audience),
        use_pkce: cfg.use_pkce,
        redirect_uri: r(&cfg.redirect_uri),
        client_auth: cfg.client_auth,
        token_prefix: r(&cfg.token_prefix),
    }
}

/// FNV-1a: a small hash that is stable across Rust versions (unlike
/// `DefaultHasher`), used to name stored tokens.
fn fnv1a(text: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in text.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Credential-store key for a token. The same endpoint, client and scope in
/// the same environment share a token, wherever the auth is defined.
pub fn token_key(workspace_id: &str, env_id: Option<&str>, r: &Resolved) -> String {
    let identity = format!(
        "{:?}|{}|{}|{}|{}",
        r.grant_type, r.token_url, r.client_id, r.scope, r.audience
    );
    format!(
        "{workspace_id}/oauth/{}/{:016x}",
        env_id.unwrap_or("-"),
        fnv1a(&identity)
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StoredToken {
    access_token: String,
    #[serde(default)]
    token_type: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    /// Unix seconds.
    #[serde(default)]
    expires_at: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

impl StoredToken {
    fn is_fresh(&self) -> bool {
        self.expires_at
            .is_none_or(|at| at > now() + EXPIRY_MARGIN_SECS)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatus {
    pub has_token: bool,
    /// Unix seconds.
    pub expires_at: Option<u64>,
    pub expired: bool,
    pub refreshable: bool,
    pub scope: Option<String>,
}

fn load(secrets: &SecretStore, key: &str) -> AppResult<Option<StoredToken>> {
    Ok(secrets
        .get(key)?
        .and_then(|json| serde_json::from_str::<StoredToken>(&json).ok()))
}

fn save(secrets: &SecretStore, key: &str, token: &StoredToken) -> AppResult<()> {
    let json = serde_json::to_string(token).map_err(|e| err(e.to_string()))?;
    secrets.set(key, &json)
}

pub fn status(secrets: &SecretStore, key: &str) -> AppResult<TokenStatus> {
    Ok(match load(secrets, key)? {
        Some(t) => TokenStatus {
            has_token: true,
            expires_at: t.expires_at,
            expired: !t.is_fresh(),
            refreshable: t.refresh_token.is_some(),
            scope: t.scope,
        },
        None => TokenStatus {
            has_token: false,
            expires_at: None,
            expired: false,
            refreshable: false,
            scope: None,
        },
    })
}

pub fn clear(secrets: &SecretStore, key: &str) -> AppResult<()> {
    secrets.delete(key)
}

fn random_token(bytes: usize) -> AppResult<String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|e| err(format!("No secure random source: {e}")))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// RFC 7636 S256 code challenge.
pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn require_http_url(label: &str, raw: &str) -> AppResult<Url> {
    if raw.is_empty() {
        return Err(err(format!("The {label} is empty.")));
    }
    let url = Url::parse(raw).map_err(|e| err(format!("Invalid {label} \"{raw}\": {e}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(err(format!("The {label} must be an http or https URL.")));
    }
    Ok(url)
}

/// Opens a URL in the user's browser. Injected so tests can act as the browser.
pub type Opener = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

#[derive(Default)]
pub struct OAuthManager {
    /// Cancels the authorization flow currently waiting for the browser.
    pending: Mutex<Option<oneshot::Sender<()>>>,
}

impl OAuthManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) -> bool {
        self.pending
            .lock()
            .unwrap()
            .take()
            .is_some_and(|tx| tx.send(()).is_ok())
    }

    /// A usable access token as an `Authorization` header value. Refreshes an
    /// expired token, and fetches client-credentials tokens on demand.
    /// Authorization-code tokens are never fetched implicitly: that needs the
    /// user, so it is an explicit action in the UI.
    pub async fn authorization_header(
        &self,
        secrets: &SecretStore,
        key: &str,
        r: &Resolved,
    ) -> AppResult<String> {
        let token = match load(secrets, key)? {
            Some(t) if t.is_fresh() => t,
            Some(t) if t.refresh_token.is_some() => match self.refresh(r, &t).await {
                Ok(fresh) => {
                    save(secrets, key, &fresh)?;
                    fresh
                }
                // A client can always get a fresh token instead.
                Err(_) if r.grant_type == GrantType::ClientCredentials => {
                    self.fetch_and_store(secrets, key, r).await?
                }
                Err(e) => {
                    return Err(err(format!(
                        "The access token expired and could not be refreshed: {e}"
                    )));
                }
            },
            _ if r.grant_type == GrantType::ClientCredentials => {
                self.fetch_and_store(secrets, key, r).await?
            }
            Some(_) => {
                return Err(err(
                    "The access token has expired. Use \"Get new access token\" in the Auth tab.",
                ));
            }
            None => {
                return Err(err(
                    "No access token yet. Use \"Get new access token\" in the Auth tab.",
                ));
            }
        };
        Ok(with_prefix(&r.token_prefix, &token.access_token))
    }

    async fn fetch_and_store(
        &self,
        secrets: &SecretStore,
        key: &str,
        r: &Resolved,
    ) -> AppResult<StoredToken> {
        let token = self.client_credentials(r).await?;
        save(secrets, key, &token)?;
        Ok(token)
    }

    /// Explicitly gets a new token (the "Get new access token" button).
    pub async fn get_new_token(
        &self,
        secrets: &SecretStore,
        key: &str,
        r: &Resolved,
        opener: Opener,
    ) -> AppResult<TokenStatus> {
        let token = match r.grant_type {
            GrantType::ClientCredentials => self.client_credentials(r).await?,
            GrantType::AuthorizationCode => self.authorization_code(r, opener).await?,
        };
        save(secrets, key, &token)?;
        status(secrets, key)
    }

    async fn client_credentials(&self, r: &Resolved) -> AppResult<StoredToken> {
        let mut params = vec![("grant_type", "client_credentials".to_string())];
        if !r.scope.is_empty() {
            params.push(("scope", r.scope.clone()));
        }
        if !r.audience.is_empty() {
            params.push(("audience", r.audience.clone()));
        }
        token_request(r, params).await
    }

    async fn refresh(&self, r: &Resolved, old: &StoredToken) -> AppResult<StoredToken> {
        let refresh_token = old.refresh_token.clone().unwrap_or_default();
        let mut params = vec![
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", refresh_token.clone()),
        ];
        if !r.scope.is_empty() {
            params.push(("scope", r.scope.clone()));
        }
        let mut token = token_request(r, params).await?;
        // Servers may omit the refresh token when it doesn't rotate.
        if token.refresh_token.is_none() {
            token.refresh_token = Some(refresh_token);
        }
        Ok(token)
    }

    async fn authorization_code(&self, r: &Resolved, opener: Opener) -> AppResult<StoredToken> {
        let mut auth_url = require_http_url("authorization URL", &r.auth_url)?;
        let (listener, redirect_uri, callback_path) = bind_loopback(&r.redirect_uri).await?;
        let state = random_token(32)?;
        let verifier = random_token(32)?;

        {
            let mut q = auth_url.query_pairs_mut();
            q.append_pair("response_type", "code")
                .append_pair("client_id", &r.client_id)
                .append_pair("redirect_uri", &redirect_uri)
                .append_pair("state", &state);
            if !r.scope.is_empty() {
                q.append_pair("scope", &r.scope);
            }
            if !r.audience.is_empty() {
                q.append_pair("audience", &r.audience);
            }
            if r.use_pkce {
                q.append_pair("code_challenge", &pkce_challenge(&verifier))
                    .append_pair("code_challenge_method", "S256");
            }
        }

        let (tx, rx) = oneshot::channel();
        *self.pending.lock().unwrap() = Some(tx);
        opener(auth_url.as_str()).map_err(|e| err(format!("Could not open the browser: {e}")))?;

        let code = tokio::select! {
            result = wait_for_callback(listener, &callback_path, &state) => result,
            _ = rx => Err(AppError::Cancelled),
            _ = tokio::time::sleep(BROWSER_TIMEOUT) => Err(err("Timed out waiting for the browser sign-in (5 minutes).")),
        };
        self.pending.lock().unwrap().take();
        let code = code?;

        let mut params = vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code),
            ("redirect_uri", redirect_uri),
        ];
        if r.use_pkce {
            params.push(("code_verifier", verifier));
        }
        token_request(r, params).await
    }
}

/// Binds the redirect listener: the configured loopback URI, or
/// `http://127.0.0.1:<free port>/callback`.
async fn bind_loopback(configured: &str) -> AppResult<(TcpListener, String, String)> {
    if configured.is_empty() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        return Ok((
            listener,
            format!("http://127.0.0.1:{port}/callback"),
            "/callback".into(),
        ));
    }
    let url = Url::parse(configured).map_err(|e| err(format!("Invalid redirect URI: {e}")))?;
    let host = url.host_str().unwrap_or_default();
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    if url.scheme() != "http" || !loopback {
        return Err(err(
            "The redirect URI must be a loopback address such as http://127.0.0.1:8080/callback (or leave it empty to choose one automatically).",
        ));
    }
    let port = url.port().ok_or_else(|| {
        err("The redirect URI needs an explicit port, e.g. http://localhost:8080/callback.")
    })?;
    let bind_host = if host == "[::1]" { "::1" } else { "127.0.0.1" };
    let listener = TcpListener::bind((bind_host, port))
        .await
        .map_err(|e| err(format!("Could not listen on {configured}: {e}")))?;
    Ok((listener, configured.to_string(), url.path().to_string()))
}

const PAGE_OK: &str = "Signed in. You can close this tab and return to CHAPI Client.";

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Waits for the browser to hit the redirect URI and returns the code.
async fn wait_for_callback(
    listener: TcpListener,
    path: &str,
    expected_state: &str,
) -> AppResult<String> {
    loop {
        let (mut stream, _) = listener.accept().await?;
        let mut buf = vec![0u8; 8192];
        let mut len = 0;
        // Read until the end of the request head (or the buffer is full).
        while len < buf.len() {
            let n =
                match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf[len..]))
                    .await
                {
                    Ok(Ok(n)) => n,
                    _ => 0,
                };
            if n == 0 {
                break;
            }
            len += n;
            if buf[..len].windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        let head = String::from_utf8_lossy(&buf[..len]);
        let target = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("/");
        let url = Url::parse(&format!("http://loopback{target}")).ok();
        let reply = |status: &str, message: &str| {
            let body = format!(
                "<!doctype html><meta charset=utf-8><title>CHAPI Client</title><body style=\"font-family:system-ui;margin:3rem\"><p>{}</p>",
                html_escape(message)
            );
            format!(
                "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
                body.len()
            )
        };
        let Some(url) = url.filter(|u| u.path() == path) else {
            let _ = stream
                .write_all(reply("404 Not Found", "Not found.").as_bytes())
                .await;
            continue; // e.g. /favicon.ico
        };
        let param = |name: &str| {
            url.query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.into_owned())
        };

        let result = if let Some(error) = param("error") {
            let desc = param("error_description")
                .map(|d| format!(": {d}"))
                .unwrap_or_default();
            Err(err(format!("Authorization was denied ({error}{desc}).")))
        } else if param("state").as_deref() != Some(expected_state) {
            Err(err(
                "The sign-in response did not match this request (state mismatch). Try again.",
            ))
        } else if let Some(code) = param("code") {
            Ok(code)
        } else {
            Err(err("The sign-in response had no authorization code."))
        };
        let page = match &result {
            Ok(_) => reply("200 OK", PAGE_OK),
            Err(e) => reply("400 Bad Request", &format!("Sign-in failed: {e}")),
        };
        let _ = stream.write_all(page.as_bytes()).await;
        let _ = stream.shutdown().await;
        return result;
    }
}

/// POSTs to the token endpoint and parses the token response (JSON, or
/// form-encoded as some providers return).
async fn token_request(r: &Resolved, mut params: Vec<(&str, String)>) -> AppResult<StoredToken> {
    let url = require_http_url("token URL", &r.token_url)?;
    if r.client_id.is_empty() {
        return Err(err("The client ID is empty."));
    }
    let client = reqwest::Client::builder()
        .timeout(TOKEN_TIMEOUT)
        .user_agent(concat!("CHAPIClient/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| err(e.to_string()))?;
    let mut req = client.post(url).header("Accept", "application/json");
    match r.client_auth {
        ClientAuth::Body => {
            params.push(("client_id", r.client_id.clone()));
            if !r.client_secret.is_empty() {
                params.push(("client_secret", r.client_secret.clone()));
            }
        }
        ClientAuth::Basic => {
            // RFC 6749 §2.3.1: form-encode both parts before Base64.
            let enc = |s: &str| {
                encode_form(&[(s.to_string(), String::new())])
                    .trim_end_matches('=')
                    .to_string()
            };
            let creds = STANDARD.encode(format!("{}:{}", enc(&r.client_id), enc(&r.client_secret)));
            req = req.header("Authorization", format!("Basic {creds}"));
        }
    }
    let body: Vec<(String, String)> = params
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
    let response = req
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(encode_form(&body))
        .send()
        .await
        .map_err(|e| err(format!("Could not reach the token endpoint: {e}")))?;
    let status = response.status();
    let is_form = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.contains("x-www-form-urlencoded"));
    let text = response.text().await.map_err(|e| err(e.to_string()))?;
    // Some providers answer form-encoded (or mislabel the type), so fall
    // back to form parsing whenever the body isn't a JSON object.
    let fields: serde_json::Map<String, Value> = match serde_json::from_str(&text) {
        Ok(map) if !is_form => map,
        _ => url::form_urlencoded_parse(&text),
    };
    let field = |k: &str| fields.get(k).and_then(Value::as_str).map(str::to_string);

    if !status.is_success() || field("error").is_some() {
        let detail = match (field("error"), field("error_description")) {
            (Some(e), Some(d)) => format!("{e}: {d}"),
            (Some(e), None) => e,
            _ => format!(
                "HTTP {status}: {}",
                text.chars().take(300).collect::<String>()
            ),
        };
        return Err(err(format!(
            "The token endpoint refused the request ({detail})."
        )));
    }
    let access_token =
        field("access_token").ok_or_else(|| err("The token response had no access_token."))?;
    let expires_in = fields
        .get("expires_in")
        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
    Ok(StoredToken {
        access_token,
        token_type: field("token_type"),
        refresh_token: field("refresh_token"),
        expires_at: expires_in.map(|s| now() + s),
        scope: field("scope"),
    })
}

/// Tiny form-urlencoded parser for token responses.
mod url {
    use serde_json::{Map, Value};

    fn decode(s: &str) -> String {
        let bytes = s.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'+' => out.push(b' '),
                b'%' if i + 2 < bytes.len() => {
                    let hex = |b: u8| (b as char).to_digit(16);
                    match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                        (Some(h), Some(l)) => {
                            out.push((h * 16 + l) as u8);
                            i += 2;
                        }
                        _ => out.push(b'%'),
                    }
                }
                b => out.push(b),
            }
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    pub fn form_urlencoded_parse(text: &str) -> Map<String, Value> {
        text.split('&')
            .filter(|p| !p.is_empty())
            .map(|p| {
                let (k, v) = p.split_once('=').unwrap_or((p, ""));
                (decode(k), Value::String(decode(v)))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{MemoryBackend, StorageMode};
    use wiremock::matchers::{body_string_contains, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn store() -> SecretStore {
        SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session)
    }

    fn resolved(server: &MockServer, grant: GrantType) -> Resolved {
        Resolved {
            grant_type: grant,
            auth_url: format!("{}/authorize", server.uri()),
            token_url: format!("{}/token", server.uri()),
            client_id: "app".into(),
            client_secret: "s3cret".into(),
            scope: "read write".into(),
            audience: String::new(),
            use_pkce: true,
            redirect_uri: String::new(),
            client_auth: ClientAuth::Body,
            token_prefix: String::new(),
        }
    }

    #[test]
    fn pkce_matches_rfc7636_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn token_keys_are_stable_and_distinct() {
        let r = Resolved {
            grant_type: GrantType::ClientCredentials,
            auth_url: String::new(),
            token_url: "https://idp/token".into(),
            client_id: "a".into(),
            client_secret: String::new(),
            scope: "x".into(),
            audience: String::new(),
            use_pkce: true,
            redirect_uri: String::new(),
            client_auth: ClientAuth::Body,
            token_prefix: String::new(),
        };
        let k = token_key("ws", Some("env"), &r);
        assert_eq!(k, token_key("ws", Some("env"), &r.clone()));
        assert_ne!(k, token_key("ws", None, &r));
        assert_ne!(
            k,
            token_key(
                "ws",
                Some("env"),
                &Resolved {
                    scope: "y".into(),
                    ..r
                }
            )
        );
    }

    #[test]
    fn form_responses_parse() {
        let m = url::form_urlencoded_parse("access_token=a%2Bb&scope=read+write&token_type=bearer");
        assert_eq!(m["access_token"], "a+b");
        assert_eq!(m["scope"], "read write");
    }

    #[tokio::test]
    async fn client_credentials_fetch_cache_and_refetch() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(header("content-type", "application/x-www-form-urlencoded"))
            .and(body_string_contains("grant_type=client_credentials"))
            .and(body_string_contains("client_id=app"))
            .and(body_string_contains("client_secret=s3cret"))
            .and(body_string_contains("scope=read+write"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "tok-1", "token_type": "Bearer", "expires_in": 3600
            })))
            .expect(1)
            .mount(&server)
            .await;
        let secrets = store();
        let r = resolved(&server, GrantType::ClientCredentials);
        let m = OAuthManager::new();
        assert_eq!(
            m.authorization_header(&secrets, "k", &r).await.unwrap(),
            "Bearer tok-1"
        );
        // Cached: no second request.
        assert_eq!(
            m.authorization_header(&secrets, "k", &r).await.unwrap(),
            "Bearer tok-1"
        );
        let st = status(&secrets, "k").unwrap();
        assert!(st.has_token && !st.expired && st.expires_at.is_some());
    }

    #[tokio::test]
    async fn expired_token_is_refreshed_and_keeps_refresh_token() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(body_string_contains("grant_type=refresh_token"))
            .and(body_string_contains("refresh_token=r-1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "tok-2", "expires_in": 60
            })))
            .expect(1)
            .mount(&server)
            .await;
        let secrets = store();
        save(
            &secrets,
            "k",
            &StoredToken {
                access_token: "old".into(),
                token_type: None,
                refresh_token: Some("r-1".into()),
                expires_at: Some(now() - 10),
                scope: None,
            },
        )
        .unwrap();
        let r = resolved(&server, GrantType::AuthorizationCode);
        let header = OAuthManager::new()
            .authorization_header(&secrets, "k", &r)
            .await
            .unwrap();
        assert_eq!(header, "Bearer tok-2");
        assert_eq!(
            load(&secrets, "k")
                .unwrap()
                .unwrap()
                .refresh_token
                .as_deref(),
            Some("r-1")
        );
    }

    #[tokio::test]
    async fn authorization_code_needs_explicit_sign_in_and_errors_are_readable() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({
                "error": "invalid_client", "error_description": "Client authentication failed"
            })))
            .mount(&server)
            .await;
        let secrets = store();
        let m = OAuthManager::new();
        let ac = resolved(&server, GrantType::AuthorizationCode);
        assert!(
            matches!(m.authorization_header(&secrets, "k", &ac).await, Err(AppError::Auth(msg)) if msg.contains("Get new access token"))
        );
        let cc = resolved(&server, GrantType::ClientCredentials);
        match m.authorization_header(&secrets, "k", &cc).await {
            Err(AppError::Auth(msg)) => assert!(
                msg.contains("invalid_client: Client authentication failed"),
                "{msg}"
            ),
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn client_auth_basic_encodes_credentials() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(header(
                "authorization",
                format!("Basic {}", STANDARD.encode("app:s3cret")).as_str(),
            ))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "application/x-www-form-urlencoded")
                    .set_body_string("access_token=form-tok&token_type=bearer"),
            )
            .mount(&server)
            .await;
        let secrets = store();
        let r = Resolved {
            client_auth: ClientAuth::Basic,
            ..resolved(&server, GrantType::ClientCredentials)
        };
        assert_eq!(
            OAuthManager::new()
                .authorization_header(&secrets, "k", &r)
                .await
                .unwrap(),
            "Bearer form-tok"
        );
    }

    /// Plays the browser: follows the authorization URL's redirect back to
    /// the app's loopback listener.
    fn fake_browser(code: &'static str, tamper_state: bool) -> Opener {
        Box::new(move |auth_url: &str| {
            let url = Url::parse(auth_url).map_err(|e| e.to_string())?;
            let get = |k: &str| {
                url.query_pairs()
                    .find(|(n, _)| n == k)
                    .map(|(_, v)| v.into_owned())
                    .unwrap()
            };
            assert_eq!(get("response_type"), "code");
            assert_eq!(get("code_challenge_method"), "S256");
            let mut redirect = Url::parse(&get("redirect_uri")).unwrap();
            let state = if tamper_state {
                "evil".to_string()
            } else {
                get("state")
            };
            redirect
                .query_pairs_mut()
                .append_pair("code", code)
                .append_pair("state", &state);
            tokio::spawn(async move {
                // A favicon request first, which must be ignored.
                let base = format!("{}://{}", redirect.scheme(), redirect.host_str().unwrap());
                let port = redirect.port().unwrap();
                let _ = reqwest::get(format!("{base}:{port}/favicon.ico")).await;
                let page = reqwest::get(redirect).await.unwrap().text().await.unwrap();
                assert!(page.contains("Signed in") || page.contains("Sign-in failed"));
            });
            Ok(())
        })
    }

    #[tokio::test]
    async fn authorization_code_with_pkce_end_to_end() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(body_string_contains("grant_type=authorization_code"))
            .and(body_string_contains("code=the-code"))
            .and(body_string_contains("code_verifier="))
            .and(body_string_contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "user-tok", "refresh_token": "r", "expires_in": 3600, "scope": "read"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let secrets = store();
        let r = resolved(&server, GrantType::AuthorizationCode);
        let st = OAuthManager::new()
            .get_new_token(&secrets, "k", &r, fake_browser("the-code", false))
            .await
            .unwrap();
        assert!(st.has_token && st.refreshable);
        assert_eq!(st.scope.as_deref(), Some("read"));
    }

    #[tokio::test]
    async fn authorization_code_rejects_state_mismatch() {
        let server = MockServer::start().await;
        let secrets = store();
        let r = resolved(&server, GrantType::AuthorizationCode);
        let res = OAuthManager::new()
            .get_new_token(&secrets, "k", &r, fake_browser("c", true))
            .await;
        assert!(matches!(res, Err(AppError::Auth(m)) if m.contains("state mismatch")));
    }

    #[tokio::test]
    async fn authorization_code_can_be_cancelled() {
        let server = MockServer::start().await;
        let secrets = store();
        let r = resolved(&server, GrantType::AuthorizationCode);
        let m = OAuthManager::new();
        let (res, cancelled) = tokio::join!(
            m.get_new_token(&secrets, "k", &r, Box::new(|_| Ok(()))),
            async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                m.cancel()
            }
        );
        assert!(cancelled);
        assert!(matches!(res, Err(AppError::Cancelled)));
    }

    #[tokio::test]
    async fn redirect_uri_must_be_loopback() {
        for bad in [
            "https://example.com/cb",
            "myapp://cb",
            "http://127.0.0.1/cb",
        ] {
            assert!(bind_loopback(bad).await.is_err(), "{bad}");
        }
        let (_l, uri, path) = bind_loopback("").await.unwrap();
        assert!(uri.starts_with("http://127.0.0.1:") && path == "/callback");
    }
}
