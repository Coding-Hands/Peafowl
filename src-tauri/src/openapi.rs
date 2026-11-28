//! OpenAPI import support (plan §7). Parsing, validation and request
//! generation run in the UI's Web Worker; this module does the I/O:
//!
//! - The root spec file is chosen in a native dialog here, so the webview
//!   can't name arbitrary files. Each opened spec gets a session token, and
//!   relative `$ref` files can only be read from inside that spec's folder.
//! - Remote specs and remote `$ref`s are fetched only on explicit request
//!   (the UI asks the user first), http(s) only, with a size cap.
//! - The generated import plan is written by `interop.rs`.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use uuid::Uuid;

use crate::error::{AppError, AppResult};

const MAX_SPEC_BYTES: usize = 25 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
pub const SPEC_DIR: &str = "openapi";

#[derive(Default)]
pub struct SpecSessions {
    /// Token → folder of a spec the user opened.
    dirs: Mutex<HashMap<String, PathBuf>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedSpec {
    pub token: String,
    pub file_name: String,
    pub path: String,
    pub text: String,
}

pub(crate) fn read_text(path: &Path) -> AppResult<String> {
    let meta = fs::metadata(path)?;
    if meta.len() as usize > MAX_SPEC_BYTES {
        return Err(AppError::InvalidInput(format!(
            "{} is larger than {} MB.",
            path.display(),
            MAX_SPEC_BYTES / 1024 / 1024
        )));
    }
    let bytes = fs::read(path)?;
    String::from_utf8(bytes)
        .map_err(|_| AppError::InvalidInput(format!("{} is not UTF-8 text.", path.display())))
}

impl SpecSessions {
    pub fn open(&self, path: &Path) -> AppResult<OpenedSpec> {
        let text = read_text(path)?;
        let dir = fs::canonicalize(path.parent().unwrap_or(Path::new(".")))?;
        let token = Uuid::now_v7().to_string();
        self.dirs.lock().unwrap().insert(token.clone(), dir);
        Ok(OpenedSpec {
            token,
            file_name: path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            path: path.display().to_string(),
            text,
        })
    }

    /// Reads a file referenced by the spec, relative to the spec's folder.
    /// Refuses anything outside that folder (`..`, absolute paths, links).
    pub fn read_ref(&self, token: &str, rel: &str) -> AppResult<String> {
        let dir = self
            .dirs
            .lock()
            .unwrap()
            .get(token)
            .cloned()
            .ok_or_else(|| {
                AppError::InvalidInput("This spec is no longer open. Choose the file again.".into())
            })?;
        let rel = rel.split('#').next().unwrap_or("").trim_start_matches("./");
        let p = Path::new(rel);
        let outside = || {
            AppError::InvalidInput(format!(
                "The spec references \"{rel}\", which is outside its folder. Only files in the spec's folder (and below) can be referenced."
            ))
        };
        if rel.is_empty()
            || p.is_absolute()
            || p.components().any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(outside());
        }
        let full = fs::canonicalize(dir.join(p))?;
        if !full.starts_with(&dir) {
            return Err(outside());
        }
        read_text(&full)
    }
}

/// Fetches a spec (or a remote `$ref`) over http(s).
pub async fn fetch(url: &str) -> AppResult<String> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|e| AppError::InvalidInput(format!("Invalid URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::InvalidInput(
            "Only http and https URLs can be fetched.".into(),
        ));
    }
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .user_agent(concat!("CHAPIClient/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| AppError::Http(e.to_string()))?;
    let response = client
        .get(parsed)
        .header(
            "Accept",
            "application/yaml, application/json;q=0.9, */*;q=0.5",
        )
        .send()
        .await
        .map_err(|e| AppError::Connection(e.to_string()))?;
    let status = response.status();
    if !status.is_success() {
        return Err(AppError::Http(format!(
            "Fetching {url} failed with HTTP {status}."
        )));
    }
    if response
        .content_length()
        .is_some_and(|n| n as usize > MAX_SPEC_BYTES)
    {
        return Err(AppError::ResponseTooLarge(
            (MAX_SPEC_BYTES / 1024 / 1024) as u64,
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| AppError::Http(e.to_string()))?;
    if bytes.len() > MAX_SPEC_BYTES {
        return Err(AppError::ResponseTooLarge(
            (MAX_SPEC_BYTES / 1024 / 1024) as u64,
        ));
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|_| AppError::InvalidInput("The response is not UTF-8 text.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refs_stay_inside_the_spec_folder() {
        let dir = tempfile::tempdir().unwrap();
        let spec_dir = dir.path().join("spec");
        fs::create_dir_all(spec_dir.join("schemas")).unwrap();
        fs::write(spec_dir.join("api.yaml"), "openapi: 3.1.0").unwrap();
        fs::write(spec_dir.join("schemas/user.yaml"), "type: object").unwrap();
        fs::write(dir.path().join("secret.txt"), "nope").unwrap();

        let sessions = SpecSessions::default();
        let opened = sessions.open(&spec_dir.join("api.yaml")).unwrap();
        assert_eq!(opened.text, "openapi: 3.1.0");
        assert_eq!(
            sessions
                .read_ref(&opened.token, "./schemas/user.yaml#/x")
                .unwrap(),
            "type: object"
        );
        for bad in [
            "../secret.txt",
            "schemas/../../secret.txt",
            "/etc/passwd",
            "C:/Windows/win.ini",
            "",
        ] {
            assert!(sessions.read_ref(&opened.token, bad).is_err(), "{bad}");
        }
        assert!(
            sessions
                .read_ref("unknown-token", "schemas/user.yaml")
                .is_err()
        );
    }
}
