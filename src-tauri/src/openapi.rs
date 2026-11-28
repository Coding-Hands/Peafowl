//! OpenAPI import support (plan §7). Parsing, validation and request
//! generation run in the UI's Web Worker; this module does the I/O:
//!
//! - The root spec file is chosen in a native dialog here, so the webview
//!   can't name arbitrary files. Each opened spec gets a session token, and
//!   relative `$ref` files can only be read from inside that spec's folder.
//! - Remote specs and remote `$ref`s are fetched only on explicit request
//!   (the UI asks the user first), http(s) only, with a size cap.
//! - The generated import plan is written as a normal collection.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::auth::Auth;
use crate::containers::CONTAINER_KEYS;
use crate::error::{AppError, AppResult};
use crate::fsutil::{file_stem_for, to_json, unique_child, write_atomic, write_merged};
use crate::model::{KeyValue, Variable};
use crate::paths::to_rel;
use crate::request_doc::{Body, REQUEST_KEYS, RequestExample, body_to_disk};
use crate::workspace::{
    COLLECTION_META, COLLECTIONS_DIR, FOLDER_META, REQUEST_SUFFIX, SUPPORTED_FORMAT_VERSION,
};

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

fn read_text(path: &Path) -> AppResult<String> {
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
// Import plan
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRequest {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub body: Body,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default)]
    pub variables: Vec<Variable>,
    #[serde(default)]
    pub examples: Vec<RequestExample>,
    /// Source operation identity, kept for spec sync (plan §7.5).
    #[serde(default)]
    pub openapi: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFolder {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub requests: Vec<PlanRequest>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEnvironment {
    pub name: String,
    pub variables: Vec<Variable>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlan {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default)]
    pub variables: Vec<Variable>,
    #[serde(default)]
    pub folders: Vec<PlanFolder>,
    /// Operations without a tag, at the collection root.
    #[serde(default)]
    pub requests: Vec<PlanRequest>,
    #[serde(default)]
    pub environments: Vec<PlanEnvironment>,
    /// Source information (title, versions, hash, copy path), stored on the collection.
    #[serde(default)]
    pub openapi: Value,
    /// Bundled spec to save under `openapi/` in the workspace, as (file name, text).
    #[serde(default)]
    pub spec_copy: Option<(String, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub collection_path: String,
    pub environment_paths: Vec<String>,
    pub spec_path: Option<String>,
    pub requests: usize,
}

fn write_container(
    dir: &Path,
    meta_file: &str,
    name: &str,
    order: i64,
    extra: Map<String, Value>,
) -> AppResult<()> {
    let mut owned = Map::new();
    owned.insert(
        "formatVersion".into(),
        Value::from(SUPPORTED_FORMAT_VERSION),
    );
    owned.insert("id".into(), Value::String(Uuid::now_v7().to_string()));
    owned.insert("name".into(), Value::String(name.into()));
    owned.insert("order".into(), Value::from(order));
    owned.extend(extra);
    write_merged(
        &dir.join(meta_file),
        &Map::new(),
        owned,
        &[],
        CONTAINER_KEYS,
    )
}

fn write_request(dir: &Path, r: &PlanRequest, order: i64) -> AppResult<()> {
    let path = unique_child(dir, &file_stem_for(&r.name), REQUEST_SUFFIX, None)?;
    let mut owned = Map::new();
    owned.insert(
        "formatVersion".into(),
        Value::from(SUPPORTED_FORMAT_VERSION),
    );
    owned.insert("id".into(), Value::String(Uuid::now_v7().to_string()));
    owned.insert("name".into(), Value::String(r.name.trim().into()));
    owned.insert("order".into(), Value::from(order));
    if !r.description.trim().is_empty() {
        owned.insert(
            "description".into(),
            Value::String(r.description.trim_end().into()),
        );
    }
    owned.insert(
        "method".into(),
        Value::String(r.method.to_ascii_uppercase()),
    );
    owned.insert("url".into(), Value::String(r.url.clone()));
    if !r.headers.is_empty() {
        owned.insert("headers".into(), to_json(&r.headers)?);
    }
    if let Some(auth) = crate::auth::to_disk(&r.auth)? {
        owned.insert("authentication".into(), auth);
    }
    if let Some(body) = body_to_disk(&r.body)? {
        owned.insert("body".into(), body);
    }
    if !r.examples.is_empty() {
        owned.insert(
            "examples".into(),
            crate::request_doc::examples_to_disk(&r.examples)?,
        );
    }
    if !r.variables.is_empty() {
        owned.insert("variables".into(), to_json(&r.variables)?);
    }
    if !r.openapi.is_null() {
        owned.insert("openapi".into(), r.openapi.clone());
    }
    write_merged(&path, &Map::new(), owned, &[], REQUEST_KEYS)
}

/// Writes an import plan as a new collection (plus optional environments and
/// a copy of the spec). Everything is created fresh, with new IDs.
pub fn import(
    workspace: &Path,
    plan: &ImportPlan,
    secrets: &crate::secrets::SecretStore,
) -> AppResult<ImportResult> {
    let name = plan.name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput(
            "Collection name cannot be empty.".into(),
        ));
    }
    let root = workspace.join(COLLECTIONS_DIR);
    fs::create_dir_all(&root)?;

    let mut spec_path = None;
    let mut openapi_meta = plan.openapi.clone();
    if let Some((file_name, text)) = &plan.spec_copy {
        let dir = workspace.join(SPEC_DIR);
        let stem = file_stem_for(
            file_name
                .rsplit_once('.')
                .map_or(file_name.as_str(), |(s, _)| s),
        );
        let ext = if file_name.ends_with(".json") {
            ".json"
        } else {
            ".yaml"
        };
        let path = unique_child(&dir, &stem, ext, None)?;
        write_atomic(&path, text)?;
        let rel = to_rel(workspace, &path);
        if let Value::Object(m) = &mut openapi_meta {
            m.insert("copy".into(), Value::String(rel.clone()));
        }
        spec_path = Some(rel);
    }

    let collection = unique_child(&root, &file_stem_for(name), "", None)?;
    fs::create_dir(&collection)?;
    let order = crate::items::next_order_in(&root, true)?;
    let mut extra = Map::new();
    if !plan.description.trim().is_empty() {
        extra.insert(
            "description".into(),
            Value::String(plan.description.trim_end().into()),
        );
    }
    if let Some(auth) = crate::auth::to_disk(&plan.auth)? {
        extra.insert("authentication".into(), auth);
    }
    if !plan.variables.is_empty() {
        extra.insert("variables".into(), to_json(&plan.variables)?);
    }
    if !openapi_meta.is_null() {
        extra.insert("openapi".into(), openapi_meta);
    }
    write_container(&collection, COLLECTION_META, name, order, extra)?;

    let mut count = 0;
    let mut position = 0i64;
    for folder in &plan.folders {
        position += 1000;
        let dir = unique_child(&collection, &file_stem_for(&folder.name), "", None)?;
        fs::create_dir(&dir)?;
        let mut extra = Map::new();
        if !folder.description.trim().is_empty() {
            extra.insert(
                "description".into(),
                Value::String(folder.description.trim_end().into()),
            );
        }
        write_container(&dir, FOLDER_META, folder.name.trim(), position, extra)?;
        for (i, r) in folder.requests.iter().enumerate() {
            write_request(&dir, r, (i as i64 + 1) * 1000)?;
            count += 1;
        }
    }
    for r in &plan.requests {
        position += 1000;
        write_request(&collection, r, position)?;
        count += 1;
    }

    let mut environment_paths = vec![];
    for env in &plan.environments {
        let rel = crate::env::create(workspace, &env.name)?;
        let vars: Vec<crate::env::EnvVariableSave> = env
            .variables
            .iter()
            .map(|v| crate::env::EnvVariableSave {
                name: v.name.clone(),
                original_name: None,
                value: v.value.clone(),
                local_value: None,
                secret: false,
                enabled: true,
                secret_value: crate::env::SecretUpdate::Keep,
            })
            .collect();
        let doc = crate::env::save(workspace, secrets, &rel, &env.name, &vars)?;
        environment_paths.push(doc.path);
    }

    Ok(ImportResult {
        collection_path: to_rel(workspace, &collection),
        environment_paths,
        spec_path,
        requests: count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{MemoryBackend, SecretStore, StorageMode};
    use serde_json::json;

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
    fn import_writes_a_collection() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::write(
            ws.join("api-client.json"),
            r#"{ "formatVersion": 1, "id": "w", "name": "W" }"#,
        )
        .unwrap();
        let req = |name: &str| PlanRequest {
            name: name.into(),
            description: "Does things".into(),
            method: "post".into(),
            url: "{{baseUrl}}/orders/{{orderId}}".into(),
            headers: vec![KeyValue {
                key: "X-Req".into(),
                value: "1".into(),
                enabled: true,
            }],
            body: Body::Json {
                text: "{\"a\":1}".into(),
            },
            auth: Auth::Inherit,
            variables: vec![Variable {
                name: "orderId".into(),
                value: "42".into(),
                enabled: true,
            }],
            examples: vec![RequestExample {
                name: "small".into(),
                summary: "Small".into(),
                body: Body::Json {
                    text: "{\"a\":2}".into(),
                },
            }],
            openapi: json!({ "operationId": "createOrder", "method": "post", "path": "/orders/{orderId}" }),
        };
        let plan = ImportPlan {
            name: "Orders API".into(),
            description: "From spec".into(),
            auth: Auth::Bearer {
                token: "{{token}}".into(),
                prefix: String::new(),
            },
            variables: vec![Variable {
                name: "baseUrl".into(),
                value: "https://api.example.com".into(),
                enabled: true,
            }],
            folders: vec![PlanFolder {
                name: "Orders".into(),
                description: "Order ops".into(),
                requests: vec![req("Create order"), req("Create order")],
            }],
            requests: vec![req("Health")],
            environments: vec![PlanEnvironment {
                name: "Production".into(),
                variables: vec![Variable {
                    name: "baseUrl".into(),
                    value: "https://api.example.com".into(),
                    enabled: true,
                }],
            }],
            openapi: json!({ "title": "Orders", "version": "1.2.0", "specVersion": "3.1.0", "hash": "abc" }),
            spec_copy: Some(("orders.yaml".into(), "openapi: 3.1.0\n".into())),
        };
        let secrets =
            SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session);
        let res = import(ws, &plan, &secrets).unwrap();
        assert_eq!(res.collection_path, "collections/Orders API");
        assert_eq!(res.requests, 3);
        assert_eq!(res.spec_path.as_deref(), Some("openapi/orders.yaml"));
        assert_eq!(res.environment_paths, ["environments/Production.json"]);

        let w = crate::workspace::load(ws).unwrap();
        assert!(w.warnings.is_empty(), "{:?}", w.warnings);
        let coll = &w.collections[0];
        assert_eq!(
            coll.children
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            ["Orders", "Health"]
        );
        assert_eq!(
            coll.children[0].children.len(),
            2,
            "duplicate names get distinct files"
        );

        let meta: Value = serde_json::from_str(
            &fs::read_to_string(ws.join("collections/Orders API/_collection.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(meta["openapi"]["copy"], "openapi/orders.yaml");
        assert_eq!(meta["authentication"]["type"], "bearer");

        // The generated request opens in the editor with its examples.
        let doc = crate::request_doc::read(
            ws,
            "collections/Orders API/Orders/Create order.request.json",
        )
        .unwrap();
        assert_eq!(doc.method, "POST");
        assert_eq!(doc.examples.len(), 1);
        assert_eq!(doc.variables[0].name, "orderId");
        let raw: Value = serde_json::from_str(
            &fs::read_to_string(ws.join("collections/Orders API/Orders/Create order.request.json"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(raw["openapi"]["operationId"], "createOrder");
    }
}
