//! Import and export (plans §6.7 and §7). Format conversion (OpenAPI,
//! Postman, Bruno, cURL) runs in the UI; this module does the I/O:
//!
//! - Writes an import plan (a tree of folders and requests, plus optional
//!   environments) as a new collection. Everything gets fresh IDs.
//! - Collects a collection or folder (and optionally the environments) for
//!   export. Secret values are never included.
//! - Reads a Bruno collection folder chosen in the native dialog, and writes
//!   exported files into a new folder chosen the same way. Paths inside an
//!   export are validated: they can't escape the new folder.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::auth::Auth;
use crate::containers::CONTAINER_KEYS;
use crate::error::{AppError, AppResult};
use crate::fsutil::{
    file_stem_for, to_json, unique_child, write_atomic, write_merged, write_merged_raw,
};
use crate::model::{DisabledParam, KeyValue, Variable};
use crate::paths::to_rel;
use crate::request_doc::{
    Body, REQUEST_KEYS, RequestDoc, RequestExample, RequestSettings, Scripts, body_to_raw,
};
use crate::secrets::SecretStore;
use crate::workspace::{
    self, COLLECTION_META, COLLECTIONS_DIR, FOLDER_META, NodeKind, REQUEST_SUFFIX,
    SUPPORTED_FORMAT_VERSION, TreeNode,
};

/// Key under which import source metadata is kept (unknown to the editor, so
/// it is preserved as is).
const SOURCE_KEY: &str = "importedFrom";
const SPEC_DIR: &str = crate::openapi::SPEC_DIR;

// ---------------------------------------------------------------------------
// Import plan
// ---------------------------------------------------------------------------

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRequest {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub disabled_params: Vec<DisabledParam>,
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
    #[serde(default)]
    pub scripts: Scripts,
    #[serde(default)]
    pub settings: RequestSettings,
    /// Source operation identity, kept for spec sync (plan §7.5).
    #[serde(default)]
    pub openapi: Value,
    /// Source metadata (e.g. the Postman item ID).
    #[serde(default)]
    pub source: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFolder {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default)]
    pub variables: Vec<Variable>,
    /// Requests directly in this folder (written before `items`).
    #[serde(default)]
    pub requests: Vec<PlanRequest>,
    /// Subfolders and requests, in order.
    #[serde(default)]
    pub items: Vec<PlanItem>,
    #[serde(default)]
    pub source: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PlanItem {
    Folder(Box<PlanFolder>),
    Request(Box<PlanRequest>),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEnvVar {
    pub name: String,
    #[serde(default)]
    pub value: String,
    /// Stored in the OS credential store, never in the file.
    #[serde(default)]
    pub secret: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEnvironment {
    pub name: String,
    pub variables: Vec<PlanEnvVar>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPlan {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default)]
    pub variables: Vec<Variable>,
    /// Folders written first (OpenAPI tags).
    #[serde(default)]
    pub folders: Vec<PlanFolder>,
    /// Requests at the collection root, after `folders`.
    #[serde(default)]
    pub requests: Vec<PlanRequest>,
    /// Folders and requests in order, after the above.
    #[serde(default)]
    pub items: Vec<PlanItem>,
    #[serde(default)]
    pub environments: Vec<PlanEnvironment>,
    /// OpenAPI source information (title, versions, hash, copy path).
    #[serde(default)]
    pub openapi: Value,
    /// Other source metadata (format, original ID), stored on the collection.
    #[serde(default)]
    pub source: Value,
    /// Bundled spec to save under `openapi/` in the workspace, as (file name, text).
    #[serde(default)]
    pub spec_copy: Option<(String, String)>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub collection_path: String,
    pub environment_paths: Vec<String>,
    pub spec_path: Option<String>,
    pub requests: usize,
}

/// Container fields shared by collections and folders.
pub(crate) fn container_extra(
    description: &str,
    headers: &[KeyValue],
    auth: &Auth,
    variables: &[Variable],
    source: &Value,
) -> AppResult<Map<String, Value>> {
    let mut extra = Map::new();
    if !description.trim().is_empty() {
        extra.insert(
            "description".into(),
            Value::String(description.trim_end().into()),
        );
    }
    if !headers.is_empty() {
        extra.insert("headers".into(), to_json(&headers)?);
    }
    if let Some(auth) = crate::auth::to_disk(auth)? {
        extra.insert("authentication".into(), auth);
    }
    if !variables.is_empty() {
        extra.insert("variables".into(), to_json(&variables)?);
    }
    if !source.is_null() {
        extra.insert(SOURCE_KEY.into(), source.clone());
    }
    Ok(extra)
}

pub(crate) fn write_container(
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

pub(crate) fn write_request(dir: &Path, r: &PlanRequest, order: i64) -> AppResult<()> {
    let name = if r.name.trim().is_empty() {
        "Request"
    } else {
        r.name.trim()
    };
    let path = unique_child(dir, &file_stem_for(name), REQUEST_SUFFIX, None)?;
    let mut owned = Map::new();
    owned.insert(
        "formatVersion".into(),
        Value::from(SUPPORTED_FORMAT_VERSION),
    );
    owned.insert("id".into(), Value::String(Uuid::now_v7().to_string()));
    owned.insert("name".into(), Value::String(name.into()));
    owned.insert("order".into(), Value::from(order));
    if !r.description.trim().is_empty() {
        owned.insert(
            "description".into(),
            Value::String(r.description.trim_end().into()),
        );
    }
    let method = r.method.trim().to_ascii_uppercase();
    owned.insert(
        "method".into(),
        Value::String(if method.is_empty() {
            "GET".into()
        } else {
            method
        }),
    );
    owned.insert("url".into(), Value::String(r.url.clone()));
    if !r.disabled_params.is_empty() {
        owned.insert("disabledParams".into(), to_json(&r.disabled_params)?);
    }
    if !r.headers.is_empty() {
        owned.insert("headers".into(), to_json(&r.headers)?);
    }
    if let Some(auth) = crate::auth::to_disk(&r.auth)? {
        owned.insert("authentication".into(), auth);
    }
    let mut owned_raw = HashMap::new();
    if let Some(body) = body_to_raw(&r.body, None)? {
        owned_raw.insert("body".to_string(), body);
    }
    if !r.examples.is_empty() {
        owned_raw.insert(
            "examples".to_string(),
            crate::request_doc::examples_to_raw(&r.examples, None)?,
        );
    }
    if !r.variables.is_empty() {
        owned.insert("variables".into(), to_json(&r.variables)?);
    }
    if !r.scripts.is_empty() {
        owned.insert(
            "scripts".into(),
            crate::request_doc::scripts_to_disk(&r.scripts, None),
        );
    }
    if !r.settings.is_default() {
        owned.insert("settings".into(), to_json(&r.settings)?);
    }
    if !r.openapi.is_null() {
        owned.insert("openapi".into(), r.openapi.clone());
    }
    if !r.source.is_null() {
        owned.insert(SOURCE_KEY.into(), r.source.clone());
    }
    write_merged_raw(&path, &Map::new(), owned, owned_raw, &[], REQUEST_KEYS)
}

/// Writes a folder and everything in it; returns the number of requests.
fn write_folder(parent: &Path, folder: &PlanFolder, order: i64, depth: usize) -> AppResult<usize> {
    if depth > 32 {
        return Err(AppError::InvalidInput(
            "Folders are nested too deeply to import.".into(),
        ));
    }
    let name = if folder.name.trim().is_empty() {
        "Folder"
    } else {
        folder.name.trim()
    };
    let dir = unique_child(parent, &file_stem_for(name), "", None)?;
    fs::create_dir(&dir)?;
    let extra = container_extra(
        &folder.description,
        &folder.headers,
        &folder.auth,
        &folder.variables,
        &folder.source,
    )?;
    write_container(&dir, FOLDER_META, name, order, extra)?;
    write_items(&dir, &[], &folder.requests, &folder.items, depth + 1)
}

/// Writes folders, then requests, then mixed items, in that order.
fn write_items(
    dir: &Path,
    folders: &[PlanFolder],
    requests: &[PlanRequest],
    items: &[PlanItem],
    depth: usize,
) -> AppResult<usize> {
    let mut count = 0;
    let mut position = 0i64;
    for f in folders {
        position += 1000;
        count += write_folder(dir, f, position, depth)?;
    }
    for r in requests {
        position += 1000;
        write_request(dir, r, position)?;
        count += 1;
    }
    for item in items {
        position += 1000;
        match item {
            PlanItem::Folder(f) => count += write_folder(dir, f, position, depth)?,
            PlanItem::Request(r) => {
                write_request(dir, r, position)?;
                count += 1;
            }
        }
    }
    Ok(count)
}

/// Creates environments from an import. Secret values go to the credential
/// store. Names that already exist get a numbered file name.
pub fn import_environments(
    workspace: &Path,
    secrets: &SecretStore,
    environments: &[PlanEnvironment],
) -> AppResult<Vec<String>> {
    let mut paths = vec![];
    for env in environments {
        let name = if env.name.trim().is_empty() {
            "Imported"
        } else {
            env.name.trim()
        };
        let rel = crate::env::create(workspace, name)?;
        let vars: Vec<crate::env::EnvVariableSave> = env
            .variables
            .iter()
            .filter(|v| !v.name.trim().is_empty())
            .map(|v| crate::env::EnvVariableSave {
                name: v.name.trim().to_string(),
                original_name: None,
                value: if v.secret {
                    String::new()
                } else {
                    v.value.clone()
                },
                local_value: None,
                secret: v.secret,
                enabled: v.enabled,
                secret_value: if v.secret && !v.value.is_empty() {
                    crate::env::SecretUpdate::Set {
                        value: v.value.clone(),
                    }
                } else {
                    crate::env::SecretUpdate::Keep
                },
            })
            .collect();
        let doc = crate::env::save(workspace, secrets, &rel, name, &vars)?;
        paths.push(doc.path);
    }
    Ok(paths)
}

/// Writes an import plan as a new collection (plus optional environments and
/// a copy of an OpenAPI spec).
pub fn import(
    workspace: &Path,
    plan: &ImportPlan,
    secrets: &SecretStore,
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
    let mut extra = container_extra(
        &plan.description,
        &plan.headers,
        &plan.auth,
        &plan.variables,
        &plan.source,
    )?;
    if !openapi_meta.is_null() {
        extra.insert("openapi".into(), openapi_meta);
    }
    write_container(&collection, COLLECTION_META, name, order, extra)?;
    let requests = write_items(&collection, &plan.folders, &plan.requests, &plan.items, 0)?;
    let environment_paths = import_environments(workspace, secrets, &plan.environments)?;

    Ok(ImportResult {
        collection_path: to_rel(workspace, &collection),
        environment_paths,
        spec_path,
        requests,
    })
}

// ---------------------------------------------------------------------------
// Export data
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFolder {
    pub path: String,
    pub name: String,
    pub description: String,
    pub headers: Vec<KeyValue>,
    pub auth: Auth,
    pub variables: Vec<Variable>,
    pub items: Vec<ExportItem>,
    /// OpenAPI source metadata (collections imported from a spec).
    pub openapi: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ExportItem {
    Folder(Box<ExportFolder>),
    Request {
        path: String,
        doc: Box<RequestDoc>,
        /// The operation the request was generated from, if any.
        openapi: Value,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEnvVar {
    pub name: String,
    /// Shared value; always empty for secrets.
    pub value: String,
    pub secret: bool,
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEnvironment {
    pub name: String,
    pub variables: Vec<ExportEnvVar>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportData {
    /// "collection" or "folder".
    pub kind: String,
    pub root: ExportFolder,
    pub environments: Vec<ExportEnvironment>,
    /// Items that couldn't be read (path: reason).
    pub problems: Vec<String>,
    /// The saved copy of the OpenAPI spec the collection was imported from.
    pub spec_copy: Option<String>,
}

/// A key the editor doesn't model (e.g. `openapi`), read from an item's file.
pub(crate) fn raw_key(path: &Path, key: &str) -> Value {
    crate::fsutil::read_object(path)
        .ok()
        .and_then(|m| m.get(key).cloned())
        .unwrap_or(Value::Null)
}

/// Reads the spec copy named in a collection's `openapi.copy`, which must be
/// a file inside the workspace's `openapi/` folder.
pub(crate) fn read_spec_copy(workspace: &Path, meta: &Value) -> Option<String> {
    let rel = meta.get("copy")?.as_str()?;
    let p = Path::new(rel);
    if p.is_absolute() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    let dir = fs::canonicalize(workspace.join(SPEC_DIR)).ok()?;
    let full = fs::canonicalize(workspace.join(p)).ok()?;
    if !full.starts_with(&dir) {
        return None;
    }
    crate::openapi::read_text(&full).ok()
}

fn container_openapi(workspace: &Path, rel: &str) -> Value {
    match crate::paths::resolve_container(workspace, rel) {
        Ok((dir, kind)) => raw_key(&crate::containers::meta_path(&dir, kind), "openapi"),
        Err(_) => Value::Null,
    }
}

fn find<'a>(nodes: &'a [TreeNode], path: &str) -> Option<&'a TreeNode> {
    nodes.iter().find_map(|n| {
        if n.path == path {
            Some(n)
        } else {
            find(&n.children, path)
        }
    })
}

fn export_folder(
    workspace: &Path,
    node: &TreeNode,
    problems: &mut Vec<String>,
) -> AppResult<ExportFolder> {
    let doc = crate::containers::read_container(workspace, &node.path)?;
    let mut items = vec![];
    for child in &node.children {
        match child.kind {
            NodeKind::Request => match crate::request_doc::read(workspace, &child.path) {
                Ok(doc) => items.push(ExportItem::Request {
                    path: child.path.clone(),
                    doc: Box::new(doc),
                    openapi: crate::request_doc::resolve_request_path(workspace, &child.path)
                        .map(|p| raw_key(&p, "openapi"))
                        .unwrap_or(Value::Null),
                }),
                Err(e) => problems.push(format!("{}: {e}", child.path)),
            },
            _ => match export_folder(workspace, child, problems) {
                Ok(f) => items.push(ExportItem::Folder(Box::new(f))),
                Err(e) => problems.push(format!("{}: {e}", child.path)),
            },
        }
    }
    Ok(ExportFolder {
        path: node.path.clone(),
        name: doc.name,
        description: doc.description,
        headers: doc.headers,
        auth: doc.auth,
        variables: doc.variables,
        items,
        openapi: container_openapi(workspace, &node.path),
    })
}

/// Everything needed to export a collection or folder. Secret values are
/// never included; environment variables carry only their shared values.
pub fn export_data(
    workspace: &Path,
    secrets: &SecretStore,
    container_path: &str,
    include_environments: bool,
) -> AppResult<ExportData> {
    let ws = workspace::load(workspace)?;
    let node = find(&ws.collections, container_path)
        .filter(|n| n.kind != NodeKind::Request)
        .ok_or_else(|| {
            AppError::NotFound(format!("Collection or folder not found: {container_path}"))
        })?;
    let mut problems = vec![];
    let root = export_folder(workspace, node, &mut problems)?;
    let mut environments = vec![];
    if include_environments {
        for summary in &ws.environments {
            match crate::env::read(workspace, secrets, &summary.path) {
                Ok(doc) => environments.push(ExportEnvironment {
                    name: doc.name,
                    variables: doc
                        .variables
                        .into_iter()
                        .map(|v| ExportEnvVar {
                            name: v.name,
                            value: if v.secret { String::new() } else { v.value },
                            secret: v.secret,
                            enabled: v.enabled,
                        })
                        .collect(),
                }),
                Err(e) => problems.push(format!("{}: {e}", summary.path)),
            }
        }
    }
    let spec_copy = if node.kind == NodeKind::Collection {
        read_spec_copy(workspace, &root.openapi)
    } else {
        None
    };
    Ok(ExportData {
        spec_copy,
        kind: if node.kind == NodeKind::Collection {
            "collection".into()
        } else {
            "folder".into()
        },
        root,
        environments,
        problems,
    })
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const MAX_FOLDER_FILES: usize = 5000;
const MAX_FOLDER_BYTES: u64 = 50 * 1024 * 1024;
const MAX_FOLDER_DEPTH: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    /// Relative path with `/` separators.
    pub path: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFolder {
    pub folder_name: String,
    pub path: String,
    pub files: Vec<TextFile>,
}

/// Reads a Bruno collection: `bruno.json` and every `.bru` file below it
/// (hidden folders and `node_modules` are skipped; links aren't followed).
pub fn read_bruno_folder(dir: &Path) -> AppResult<OpenedFolder> {
    if !dir.join("bruno.json").is_file() {
        return Err(AppError::InvalidInput(
            "This folder isn't a Bruno collection (it has no bruno.json). Choose the collection's root folder.".into(),
        ));
    }
    let mut files = vec![];
    let mut total = 0u64;
    walk(dir, dir, 0, &mut files, &mut total)?;
    files.sort_by(|a: &TextFile, b| a.path.cmp(&b.path));
    Ok(OpenedFolder {
        folder_name: dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: dir.display().to_string(),
        files,
    })
}

fn walk(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<TextFile>,
    total: &mut u64,
) -> AppResult<()> {
    if depth > MAX_FOLDER_DEPTH {
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)?.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            if !name.starts_with('.') && name != "node_modules" {
                walk(root, &path, depth + 1, out, total)?;
            }
            continue;
        }
        let wanted = name.ends_with(".bru") || (depth == 0 && name == "bruno.json");
        if !wanted {
            continue;
        }
        if out.len() >= MAX_FOLDER_FILES {
            return Err(AppError::InvalidInput(format!(
                "The collection has more than {MAX_FOLDER_FILES} files."
            )));
        }
        *total += entry.metadata()?.len();
        if *total > MAX_FOLDER_BYTES {
            return Err(AppError::InvalidInput(format!(
                "The collection is larger than {} MB.",
                MAX_FOLDER_BYTES / 1024 / 1024
            )));
        }
        let text = String::from_utf8(fs::read(&path)?).map_err(|_| {
            AppError::InvalidInput(format!("{} is not UTF-8 text.", path.display()))
        })?;
        out.push(TextFile {
            path: path
                .strip_prefix(root)
                .unwrap_or(&path)
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/"),
            text,
        });
    }
    Ok(())
}

/// Validates a relative path from the UI: plain names only, no `..`, no
/// absolute paths or drive prefixes.
fn safe_rel(rel: &str) -> AppResult<PathBuf> {
    let p = Path::new(rel);
    let bad = rel.trim().is_empty()
        || p.is_absolute()
        || rel.contains('\\')
        || rel.contains(':')
        || p.components().any(|c| !matches!(c, Component::Normal(_)));
    if bad {
        return Err(AppError::InvalidInput(format!(
            "Invalid file path in export: {rel}"
        )));
    }
    Ok(p.to_path_buf())
}

/// Writes exported files into a new folder `name` under `parent` (numbered if
/// it already exists). Returns the folder created.
pub fn write_folder_files(parent: &Path, name: &str, files: &[TextFile]) -> AppResult<PathBuf> {
    let rels = files
        .iter()
        .map(|f| safe_rel(&f.path))
        .collect::<AppResult<Vec<_>>>()?;
    let dir = unique_child(parent, &file_stem_for(name), "", None)?;
    fs::create_dir_all(&dir)?;
    for (rel, file) in rels.iter().zip(files) {
        write_atomic(&dir.join(rel), &file.text)?;
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{MemoryBackend, StorageMode};
    use serde_json::json;

    fn workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("api-client.json"),
            r#"{ "formatVersion": 1, "id": "w", "name": "W" }"#,
        )
        .unwrap();
        dir
    }

    fn secrets() -> SecretStore {
        SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session)
    }

    fn req(name: &str) -> PlanRequest {
        serde_json::from_value(json!({
            "name": name, "method": "post", "url": "{{baseUrl}}/orders/{{orderId}}",
            "description": "Does things",
            "disabledParams": [{ "key": "trace", "value": "1", "index": 0 }],
            "headers": [{ "key": "X-Req", "value": "1" }],
            "body": { "type": "json", "text": "{\"a\":1}" },
            "variables": [{ "name": "orderId", "value": "42" }],
            "examples": [{ "name": "small", "summary": "Small", "body": { "type": "json", "text": "{\"a\":2}" } }],
            "openapi": { "operationId": "createOrder", "method": "post", "path": "/orders/{orderId}" }
        }))
        .unwrap()
    }

    #[test]
    fn openapi_style_plan() {
        let dir = workspace();
        let ws = dir.path();
        let plan: ImportPlan = serde_json::from_value(json!({
            "name": "Orders API", "description": "From spec",
            "auth": { "type": "bearer", "token": "{{token}}" },
            "variables": [{ "name": "baseUrl", "value": "https://api.example.com" }],
            "folders": [{ "name": "Orders", "description": "Order ops", "requests": [] }],
            "environments": [{ "name": "Production", "variables": [{ "name": "baseUrl", "value": "https://api.example.com" }] }],
            "openapi": { "title": "Orders", "version": "1.2.0", "specVersion": "3.1.0", "hash": "abc" },
            "specCopy": ["orders.yaml", "openapi: 3.1.0\n"]
        }))
        .unwrap();
        let mut plan = plan;
        plan.folders[0].requests = vec![req("Create order"), req("Create order")];
        plan.requests = vec![req("Health")];
        let res = import(ws, &plan, &secrets()).unwrap();
        assert_eq!(res.collection_path, "collections/Orders API");
        assert_eq!(res.requests, 3);
        assert_eq!(res.spec_path.as_deref(), Some("openapi/orders.yaml"));
        assert_eq!(res.environment_paths, ["environments/Production.json"]);

        let w = workspace::load(ws).unwrap();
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
        let doc = crate::request_doc::read(
            ws,
            "collections/Orders API/Orders/Create order.request.json",
        )
        .unwrap();
        assert_eq!(doc.method, "POST");
        assert_eq!(doc.examples.len(), 1);
        assert_eq!(doc.variables[0].name, "orderId");
        assert_eq!(doc.disabled_params[0].key, "trace");
    }

    #[test]
    fn nested_items_scripts_headers_and_secrets() {
        let dir = workspace();
        let ws = dir.path();
        let store = secrets();
        let plan: ImportPlan = serde_json::from_value(json!({
            "name": "Shop",
            "headers": [{ "key": "X-Team", "value": "core" }],
            "source": { "format": "postman", "id": "abc" },
            "items": [
                { "kind": "request", "name": "Login", "method": "POST", "url": "{{baseUrl}}/login",
                  "scripts": { "preRequest": "", "postResponse": "vars.set('t', res.json().t);" },
                  "settings": { "followRedirects": false },
                  "source": { "format": "postman", "id": "r1" } },
                { "kind": "folder", "name": "Admin", "auth": { "type": "basic", "username": "a", "password": "{{pw}}" },
                  "variables": [{ "name": "x", "value": "1" }],
                  "items": [
                    { "kind": "folder", "name": "Deep", "items": [
                        { "kind": "request", "name": "Wipe", "method": "delete", "url": "/wipe" } ] } ] }
            ],
            "environments": [{ "name": "Dev", "variables": [
                { "name": "baseUrl", "value": "http://localhost" },
                { "name": "pw", "value": "hunter2", "secret": true } ] }]
        }))
        .unwrap();
        let res = import(ws, &plan, &store).unwrap();
        assert_eq!(res.requests, 2);

        let w = workspace::load(ws).unwrap();
        assert!(w.warnings.is_empty(), "{:?}", w.warnings);
        let coll = &w.collections[0];
        assert_eq!(
            coll.children
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            ["Login", "Admin"]
        );
        assert_eq!(coll.children[1].children[0].children[0].name, "Wipe");

        let login = crate::request_doc::read(ws, "collections/Shop/Login.request.json").unwrap();
        assert!(login.scripts.post_response.contains("vars.set"));
        assert_eq!(login.settings.follow_redirects, Some(false));
        let admin = crate::containers::read_container(ws, "collections/Shop/Admin").unwrap();
        assert!(matches!(admin.auth, Auth::Basic { .. }));
        let meta: Value = serde_json::from_str(
            &fs::read_to_string(ws.join("collections/Shop/_collection.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(meta["importedFrom"]["format"], "postman");
        assert_eq!(meta["headers"][0]["key"], "X-Team");

        // The secret went to the credential store, not the file.
        let env_file = fs::read_to_string(ws.join("environments/Dev.json")).unwrap();
        assert!(!env_file.contains("hunter2"));
        let (_, values) =
            crate::env::effective_values(ws, &store, "environments/Dev.json").unwrap();
        assert_eq!(
            values.iter().find(|v| v.name == "pw").unwrap().value,
            "hunter2"
        );

        // Export reads it all back, without the secret value.
        let data = export_data(ws, &store, "collections/Shop", true).unwrap();
        assert_eq!(data.kind, "collection");
        assert_eq!(data.root.headers[0].key, "X-Team");
        assert_eq!(data.root.items.len(), 2);
        assert!(matches!(&data.root.items[1], ExportItem::Folder(f) if f.items.len() == 1));
        let pw = data.environments[0]
            .variables
            .iter()
            .find(|v| v.name == "pw")
            .unwrap();
        assert!(pw.secret && pw.value.is_empty());
        let json = serde_json::to_string(&data).unwrap();
        assert!(!json.contains("hunter2"));

        let folder = export_data(ws, &store, "collections/Shop/Admin", false).unwrap();
        assert_eq!(folder.kind, "folder");
        assert!(folder.environments.is_empty());
        assert!(export_data(ws, &store, "collections/Shop/Login.request.json", false).is_err());
    }

    #[test]
    fn bruno_folder_reading() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("My API");
        fs::create_dir_all(root.join("users/.hidden")).unwrap();
        fs::create_dir_all(root.join("node_modules/x")).unwrap();
        fs::write(
            root.join("bruno.json"),
            r#"{"version":"1","name":"My API"}"#,
        )
        .unwrap();
        fs::write(
            root.join("users/Get users.bru"),
            "meta {\n  name: Get users\n}\n",
        )
        .unwrap();
        fs::write(root.join("users/.hidden/x.bru"), "x").unwrap();
        fs::write(root.join("node_modules/x/y.bru"), "x").unwrap();
        fs::write(root.join("notes.txt"), "x").unwrap();
        let opened = read_bruno_folder(&root).unwrap();
        assert_eq!(opened.folder_name, "My API");
        assert_eq!(
            opened
                .files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["bruno.json", "users/Get users.bru"]
        );
        assert!(
            read_bruno_folder(&root.join("users")).is_err(),
            "no bruno.json"
        );
    }

    #[test]
    fn export_folder_writing_is_contained() {
        let dir = tempfile::tempdir().unwrap();
        let files = vec![
            TextFile {
                path: "bruno.json".into(),
                text: "{}".into(),
            },
            TextFile {
                path: "a/b/c.bru".into(),
                text: "x".into(),
            },
        ];
        let out = write_folder_files(dir.path(), "My API", &files).unwrap();
        assert_eq!(fs::read_to_string(out.join("a/b/c.bru")).unwrap(), "x");
        let again = write_folder_files(dir.path(), "My API", &files).unwrap();
        assert_ne!(out, again, "existing folder isn't overwritten");
        for bad in [
            "../x.bru",
            "/etc/x",
            "C:/x.bru",
            "a/../../x",
            "a\\..\\x",
            "",
        ] {
            let files = vec![TextFile {
                path: bad.into(),
                text: "x".into(),
            }];
            assert!(
                write_folder_files(dir.path(), "Bad", &files).is_err(),
                "{bad}"
            );
        }
        assert!(
            !dir.path().join("Bad").exists(),
            "nothing written when a path is invalid"
        );
    }
}
