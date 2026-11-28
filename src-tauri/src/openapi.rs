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

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{file_stem_for, read_object, unique_child, write_atomic, write_merged};
use crate::interop::{PlanRequest, raw_key, read_spec_copy};
use crate::paths::{ItemKind, resolve_container, to_rel};
use crate::workspace::{COLLECTION_META, FOLDER_META, NodeKind, TreeNode};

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

// ---------------------------------------------------------------------------
// Spec synchronization (plan §7.5)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    pub path: String,
    pub name: String,
    /// Name of the folder directly under the collection that holds it.
    pub folder: Option<String>,
    /// The operation the request was generated from (null if none).
    pub openapi: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncInfo {
    pub name: String,
    /// The collection's OpenAPI source metadata (null if not imported from a spec).
    pub openapi: Value,
    /// The saved copy of the spec, used as the base for comparison.
    pub spec_copy: Option<String>,
    pub requests: Vec<SyncRequest>,
}

fn collect_requests(
    workspace: &Path,
    node: &TreeNode,
    top: Option<&str>,
    out: &mut Vec<SyncRequest>,
) {
    for child in &node.children {
        match child.kind {
            NodeKind::Request => {
                let openapi = crate::request_doc::resolve_request_path(workspace, &child.path)
                    .map(|p| raw_key(&p, "openapi"))
                    .unwrap_or(Value::Null);
                out.push(SyncRequest {
                    path: child.path.clone(),
                    name: child.name.clone(),
                    folder: top.map(str::to_string),
                    openapi,
                });
            }
            _ => collect_requests(workspace, child, Some(top.unwrap_or(&child.name)), out),
        }
    }
}

fn collection_node<'a>(nodes: &'a [TreeNode], path: &str) -> AppResult<&'a TreeNode> {
    nodes
        .iter()
        .find(|n| n.path == path && n.kind == NodeKind::Collection)
        .ok_or_else(|| AppError::NotFound(format!("Collection not found: {path}")))
}

pub fn sync_info(workspace: &Path, collection: &str) -> AppResult<SyncInfo> {
    let ws = crate::workspace::load(workspace)?;
    let node = collection_node(&ws.collections, collection)?;
    let (dir, kind) = resolve_container(workspace, collection)?;
    let openapi = raw_key(&crate::containers::meta_path(&dir, kind), "openapi");
    let mut requests = vec![];
    collect_requests(workspace, node, None, &mut requests);
    Ok(SyncInfo {
        name: node.name.clone(),
        spec_copy: read_spec_copy(workspace, &openapi),
        openapi,
        requests,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAdd {
    /// Folder (directly under the collection) to add to; created if missing.
    pub folder: Option<String>,
    pub request: PlanRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncMeta {
    pub path: String,
    pub openapi: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncApply {
    #[serde(default)]
    pub add: Vec<SyncAdd>,
    /// New operation identity for updated requests.
    #[serde(default)]
    pub request_meta: Vec<SyncMeta>,
    /// New collection source metadata (version, hash...).
    pub openapi: Value,
    /// New spec copy as (file name, text).
    pub spec_copy: Option<(String, String)>,
}

fn set_key(path: &Path, key: &str, value: Value, canonical: &[&str]) -> AppResult<()> {
    let existing = read_object(path)?;
    let mut owned = Map::new();
    owned.insert(key.to_string(), value);
    write_merged(path, &existing, owned, &[], canonical)
}

/// Applies a reviewed spec update: adds requests, records new operation
/// identities and source metadata, and replaces the spec copy. Request
/// content updates are saved separately (through the normal save path).
pub fn sync_apply(workspace: &Path, collection: &str, apply: &SyncApply) -> AppResult<usize> {
    let (dir, kind) = resolve_container(workspace, collection)?;
    if kind != ItemKind::Collection {
        return Err(AppError::InvalidInput(
            "Only collections can be synced with a spec.".into(),
        ));
    }
    let mut added = 0;
    for a in &apply.add {
        let target = match a.folder.as_deref().map(str::trim).filter(|f| !f.is_empty()) {
            None => dir.clone(),
            Some(name) => {
                let existing = fs::read_dir(&dir)?
                    .filter_map(Result::ok)
                    .map(|e| e.path())
                    .filter(|p| p.join(FOLDER_META).is_file())
                    .find(|p| {
                        crate::containers::read_container_dir(p, ItemKind::Folder)
                            .is_ok_and(|d| d.name == name)
                    });
                match existing {
                    Some(p) => p,
                    None => {
                        let p = unique_child(&dir, &file_stem_for(name), "", None)?;
                        fs::create_dir(&p)?;
                        let order = crate::items::next_order_in(&dir, false)?;
                        crate::interop::write_container(&p, FOLDER_META, name, order, Map::new())?;
                        p
                    }
                }
            }
        };
        let order = crate::items::next_order_in(&target, false)?;
        crate::interop::write_request(&target, &a.request, order)?;
        added += 1;
    }
    for m in &apply.request_meta {
        let path = crate::request_doc::resolve_request_path(workspace, &m.path)?;
        set_key(
            &path,
            "openapi",
            m.openapi.clone(),
            crate::request_doc::REQUEST_KEYS,
        )?;
    }
    let mut meta = apply.openapi.clone();
    if let Some((file_name, text)) = &apply.spec_copy {
        let old = raw_key(&dir.join(COLLECTION_META), "openapi");
        let ext = if file_name.ends_with(".json") {
            ".json"
        } else {
            ".yaml"
        };
        // Overwrite the existing copy (so Git shows the spec diff) when the
        // format matches; otherwise write a new file.
        let path = match old.get("copy").and_then(Value::as_str) {
            Some(rel) if rel.ends_with(ext) && read_spec_copy(workspace, &old).is_some() => {
                workspace.join(rel)
            }
            _ => {
                let stem = file_stem_for(
                    file_name
                        .rsplit_once('.')
                        .map_or(file_name.as_str(), |(s, _)| s),
                );
                unique_child(&workspace.join(SPEC_DIR), &stem, ext, None)?
            }
        };
        write_atomic(&path, text)?;
        if let Value::Object(m) = &mut meta {
            m.insert("copy".into(), Value::String(to_rel(workspace, &path)));
        }
    }
    set_key(
        &dir.join(COLLECTION_META),
        "openapi",
        meta,
        crate::containers::CONTAINER_KEYS,
    )?;
    Ok(added)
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

    #[test]
    fn sync_info_and_apply() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::write(
            ws.join("api-client.json"),
            r#"{ "formatVersion": 1, "id": "w", "name": "W" }"#,
        )
        .unwrap();
        let plan: crate::interop::ImportPlan = serde_json::from_value(serde_json::json!({
            "name": "Orders API",
            "folders": [{ "name": "Orders", "requests": [
                { "name": "Get order", "method": "GET", "url": "{{baseUrl}}/orders/{{id}}",
                  "openapi": { "operationId": "getOrder", "method": "get", "path": "/orders/{id}" } } ] }],
            "openapi": { "version": "1.0.0", "sha256": "aaa" },
            "specCopy": ["orders.yaml", "openapi: 3.1.0\ninfo: { title: O, version: 1.0.0 }\n"]
        }))
        .unwrap();
        let secrets = crate::secrets::SecretStore::with_backend(
            Box::new(crate::secrets::MemoryBackend::default()),
            crate::secrets::StorageMode::Session,
        );
        crate::interop::import(ws, &plan, &secrets).unwrap();

        let info = sync_info(ws, "collections/Orders API").unwrap();
        assert_eq!(info.openapi["copy"], "openapi/orders.yaml");
        assert!(
            info.spec_copy
                .as_deref()
                .unwrap()
                .contains("version: 1.0.0")
        );
        assert_eq!(info.requests.len(), 1);
        assert_eq!(info.requests[0].folder.as_deref(), Some("Orders"));
        assert_eq!(info.requests[0].openapi["operationId"], "getOrder");

        let apply: SyncApply = serde_json::from_value(serde_json::json!({
            "add": [
                { "folder": "Orders", "request": { "name": "Delete order", "method": "DELETE", "url": "{{baseUrl}}/orders/{{id}}",
                  "openapi": { "operationId": "deleteOrder", "method": "delete", "path": "/orders/{id}" } } },
                { "folder": "Billing", "request": { "name": "Invoice", "method": "GET", "url": "{{baseUrl}}/invoices" } }
            ],
            "requestMeta": [{ "path": info.requests[0].path, "openapi": { "operationId": "getOrder", "method": "get", "path": "/v2/orders/{id}" } }],
            "openapi": { "version": "2.0.0", "sha256": "bbb", "copy": "ignored" },
            "specCopy": ["orders.yaml", "openapi: 3.1.0\ninfo: { title: O, version: 2.0.0 }\n"]
        }))
        .unwrap();
        assert_eq!(sync_apply(ws, "collections/Orders API", &apply).unwrap(), 2);
        let info = sync_info(ws, "collections/Orders API").unwrap();
        assert_eq!(info.openapi["version"], "2.0.0");
        assert_eq!(
            info.openapi["copy"], "openapi/orders.yaml",
            "copy overwritten in place"
        );
        assert!(info.spec_copy.unwrap().contains("version: 2.0.0"));
        assert_eq!(info.requests.len(), 3);
        let get = info
            .requests
            .iter()
            .find(|r| r.name == "Get order")
            .unwrap();
        assert_eq!(get.openapi["path"], "/v2/orders/{id}");
        let names: Vec<_> = info
            .requests
            .iter()
            .map(|r| (r.folder.clone().unwrap_or_default(), r.name.clone()))
            .collect();
        assert!(names.contains(&("Orders".into(), "Delete order".into())));
        assert!(names.contains(&("Billing".into(), "Invoice".into())));
        let w = crate::workspace::load(ws).unwrap();
        assert!(w.warnings.is_empty(), "{:?}", w.warnings);
        assert!(sync_apply(ws, "collections/Orders API/Orders", &apply).is_err());
    }

    #[test]
    fn spec_copy_must_stay_in_the_openapi_folder() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("openapi")).unwrap();
        fs::write(ws.join("openapi/a.yaml"), "x").unwrap();
        fs::write(ws.join("secret.txt"), "s").unwrap();
        assert_eq!(
            read_spec_copy(ws, &serde_json::json!({ "copy": "openapi/a.yaml" })).as_deref(),
            Some("x")
        );
        for bad in ["secret.txt", "openapi/../secret.txt", "/etc/passwd"] {
            assert!(
                read_spec_copy(ws, &serde_json::json!({ "copy": bad })).is_none(),
                "{bad}"
            );
        }
    }
}
