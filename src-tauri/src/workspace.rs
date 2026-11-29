//! Workspace discovery, loading and initialization (plan §8).
//!
//! A workspace is a folder containing `api-client.json`. Each folder directly
//! under `collections/` is a collection (`_collection.json`); nested folders
//! carry `_folder.json`; each request is one `*.request.json` file.
//!
//! Loading is read-only and lenient: a malformed item becomes a warning and is
//! still shown, so one bad file never hides the rest of the workspace.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{read_json, to_pretty_json, write_atomic};

pub const MANIFEST_FILE: &str = "api-client.json";
pub const COLLECTIONS_DIR: &str = "collections";
pub const ENVIRONMENTS_DIR: &str = "environments";
pub const COLLECTION_META: &str = "_collection.json";
pub const FOLDER_META: &str = "_folder.json";
pub const REQUEST_SUFFIX: &str = ".request.json";
pub const LOCAL_OVERRIDE_PATTERN: &str = "*.local.json";
pub const JSON_ATTRIBUTES: &str = "*.json text eol=lf";

/// Highest collection format version this build understands.
pub const SUPPORTED_FORMAT_VERSION: u32 = 1;

/// Guards against pathological nesting.
const MAX_DEPTH: usize = 32;
const MAX_NAME_LEN: usize = 200;

// ---------------------------------------------------------------------------
// On-disk formats
// ---------------------------------------------------------------------------

/// `api-client.json` as written by this version.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManifestOut<'a> {
    format_version: u32,
    id: &'a str,
    name: &'a str,
}

/// `api-client.json` as read. Lenient: unknown fields are ignored and missing
/// optional fields are tolerated.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestIn {
    format_version: Option<u32>,
    id: Option<String>,
    name: Option<String>,
    description: Option<String>,
}

/// Common fields of `_collection.json`, `_folder.json` and `*.request.json`
/// that navigation needs. Everything else is left for later milestones.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemIn {
    format_version: Option<u32>,
    id: Option<String>,
    name: Option<String>,
    order: Option<i64>,
    method: Option<String>,
    url: Option<String>,
    protocol: Option<String>,
    /// Read leniently: a malformed list only hides the examples in the tree.
    examples: Option<serde_json::Value>,
}

// ---------------------------------------------------------------------------
// IPC model
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NodeKind {
    Collection,
    Folder,
    Request,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub kind: NodeKind,
    /// Stable ID from the file, if present.
    pub id: Option<String>,
    pub name: String,
    /// Path relative to the workspace root, using `/` separators. Unique within
    /// a workspace, so the UI uses it as the node key.
    pub path: String,
    pub order: Option<i64>,
    pub method: Option<String>,
    pub url: Option<String>,
    pub children: Vec<TreeNode>,
    /// A request's saved examples, in file order.
    pub examples: Vec<ExampleSummary>,
}

/// What the tree shows for a request's example.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExampleSummary {
    pub name: String,
    /// The saved response's status, if it has one.
    pub status: Option<u16>,
}

fn example_summaries(value: Option<&serde_json::Value>) -> Vec<ExampleSummary> {
    let Some(serde_json::Value::Array(items)) = value else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|v| v.as_object())
        .map(|m| ExampleSummary {
            name: m
                .get("name")
                .and_then(|n| n.as_str())
                .filter(|n| !n.trim().is_empty())
                .unwrap_or("Example")
                .to_string(),
            status: m
                .get("response")
                .and_then(|r| r.get("status"))
                .and_then(|s| s.as_u64())
                .and_then(|s| u16::try_from(s).ok()),
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWarning {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: Option<String>,
    pub name: String,
    pub description: Option<String>,
    /// Absolute path of the workspace folder.
    pub path: String,
    pub collections: Vec<TreeNode>,
    pub environments: Vec<crate::env::EnvSummary>,
    pub warnings: Vec<WorkspaceWarning>,
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

pub fn is_workspace(dir: &Path) -> bool {
    dir.join(MANIFEST_FILE).is_file()
}

pub fn load(dir: &Path) -> AppResult<Workspace> {
    if !dir.is_dir() {
        return Err(AppError::NotADirectory(dir.display().to_string()));
    }
    let manifest_path = dir.join(MANIFEST_FILE);
    if !manifest_path.is_file() {
        return Err(AppError::NotAWorkspace(dir.display().to_string()));
    }
    let manifest: ManifestIn = read_json(&manifest_path)?;
    let version = manifest.format_version.unwrap_or(SUPPORTED_FORMAT_VERSION);
    if version > SUPPORTED_FORMAT_VERSION {
        return Err(AppError::UnsupportedFormatVersion {
            found: version,
            supported: SUPPORTED_FORMAT_VERSION,
        });
    }

    let mut loader = Loader {
        root: dir.to_path_buf(),
        warnings: Vec::new(),
    };
    if manifest.id.is_none() {
        loader.warn(MANIFEST_FILE, "Workspace has no id.");
    }

    let collections_dir = dir.join(COLLECTIONS_DIR);
    let collections = if collections_dir.is_dir() {
        loader.load_children(&collections_dir, 0, ChildContext::CollectionsRoot)
    } else {
        Vec::new()
    };

    let (environments, env_warnings) = crate::env::list(dir);
    loader.warnings.extend(env_warnings);

    Ok(Workspace {
        id: manifest.id,
        name: manifest
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| folder_name(dir)),
        description: manifest.description,
        path: dir.display().to_string(),
        collections,
        environments,
        warnings: loader.warnings,
    })
}

#[derive(Clone, Copy)]
enum ChildContext {
    /// Directly under `collections/`: subfolders are collections, files ignored.
    CollectionsRoot,
    /// Inside a collection or folder: subfolders are folders, request files are requests.
    Container,
}

struct Loader {
    root: PathBuf,
    warnings: Vec<WorkspaceWarning>,
}

impl Loader {
    fn warn(&mut self, rel: &str, message: impl Into<String>) {
        self.warnings.push(WorkspaceWarning {
            path: rel.to_string(),
            message: message.into(),
        });
    }

    fn rel(&self, path: &Path) -> String {
        let rel = path.strip_prefix(&self.root).unwrap_or(path);
        rel.components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/")
    }

    fn load_children(&mut self, dir: &Path, depth: usize, ctx: ChildContext) -> Vec<TreeNode> {
        let rel_dir = self.rel(dir);
        if depth > MAX_DEPTH {
            self.warn(
                &rel_dir,
                format!("Folders nested deeper than {MAX_DEPTH} levels are not shown."),
            );
            return Vec::new();
        }
        let entries = match fs::read_dir(dir) {
            Ok(e) => e,
            Err(err) => {
                self.warn(&rel_dir, format!("Could not read folder: {err}"));
                return Vec::new();
            }
        };

        let mut nodes = Vec::new();
        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(err) => {
                    self.warn(&rel_dir, format!("Could not read folder entry: {err}"));
                    continue;
                }
            };
            let path = entry.path();
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if file_name.starts_with('.') {
                continue;
            }
            // `file_type` does not follow symlinks. Skipping them keeps loading
            // inside the workspace and avoids cycles.
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(err) => {
                    self.warn(
                        &self.rel(&path),
                        format!("Could not read entry type: {err}"),
                    );
                    continue;
                }
            };
            if file_type.is_symlink() {
                self.warn(&self.rel(&path), "Symbolic links are not followed.");
                continue;
            }

            if file_type.is_dir() {
                let (kind, meta_file) = match ctx {
                    ChildContext::CollectionsRoot => (NodeKind::Collection, COLLECTION_META),
                    ChildContext::Container => (NodeKind::Folder, FOLDER_META),
                };
                nodes.push(self.load_container(&path, &file_name, kind, meta_file, depth));
            } else if file_type.is_file()
                && matches!(ctx, ChildContext::Container)
                && let Some(stem) = file_name.strip_suffix(REQUEST_SUFFIX)
            {
                nodes.push(self.load_request(&path, stem));
            }
        }
        sort_nodes(&mut nodes);
        nodes
    }

    fn load_container(
        &mut self,
        dir: &Path,
        dir_name: &str,
        kind: NodeKind,
        meta_file: &str,
        depth: usize,
    ) -> TreeNode {
        let meta_path = dir.join(meta_file);
        let meta = if meta_path.is_file() {
            self.read_item(&meta_path)
        } else {
            self.warn(
                &self.rel(dir),
                format!("Missing {meta_file}; using the folder name."),
            );
            ItemIn::default()
        };
        let children = self.load_children(dir, depth + 1, ChildContext::Container);
        TreeNode {
            kind,
            id: meta.id,
            name: non_empty(meta.name).unwrap_or_else(|| dir_name.to_string()),
            path: self.rel(dir),
            order: meta.order,
            method: None,
            url: None,
            children,
            examples: Vec::new(),
        }
    }

    fn load_request(&mut self, path: &Path, stem: &str) -> TreeNode {
        let item = self.read_item(path);
        TreeNode {
            kind: NodeKind::Request,
            id: item.id,
            name: non_empty(item.name).unwrap_or_else(|| stem.to_string()),
            path: self.rel(path),
            order: item.order,
            // WebSocket requests show as "WS" in the tree.
            method: if item.protocol.as_deref() == Some("websocket") {
                Some("WS".into())
            } else {
                item.method.map(|m| m.to_ascii_uppercase())
            },
            url: item.url,
            children: Vec::new(),
            examples: example_summaries(item.examples.as_ref()),
        }
    }

    /// Reads an item file, turning any problem into a warning plus defaults.
    fn read_item(&mut self, path: &Path) -> ItemIn {
        let rel = self.rel(path);
        match read_json::<ItemIn>(path) {
            Ok(item) => {
                if let Some(v) = item.format_version
                    && v > SUPPORTED_FORMAT_VERSION
                {
                    self.warn(
                        &rel,
                        format!("Uses format version {v}; this app supports up to {SUPPORTED_FORMAT_VERSION}. Some details may be missing."),
                    );
                }
                if item.id.is_none() {
                    self.warn(&rel, "Missing id.");
                }
                item
            }
            Err(err) => {
                // The warning already carries the path, so keep only the cause.
                let message = match err {
                    AppError::Json { source, .. } => format!("Invalid JSON: {source}"),
                    other => other.to_string(),
                };
                self.warn(&rel, message);
                ItemIn::default()
            }
        }
    }
}

/// Plan §8.2: sort by `order`, then name (case-insensitive), then ID. Items
/// without an order go last.
fn sort_nodes(nodes: &mut [TreeNode]) {
    nodes.sort_by(|a, b| {
        a.order
            .unwrap_or(i64::MAX)
            .cmp(&b.order.unwrap_or(i64::MAX))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
            .then_with(|| a.path.cmp(&b.path))
    });
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|n| !n.trim().is_empty())
}

fn folder_name(dir: &Path) -> String {
    dir.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| dir.display().to_string())
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/// Turns an existing folder into a workspace: writes `api-client.json`,
/// creates `collections/` and `environments/`, and makes sure `.gitignore`
/// excludes per-user `*.local.json` overrides (plan §8.3).
pub fn init(dir: &Path, name: &str) -> AppResult<Workspace> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput(
            "Workspace name cannot be empty.".into(),
        ));
    }
    if name.chars().count() > MAX_NAME_LEN {
        return Err(AppError::InvalidInput(format!(
            "Workspace name must be at most {MAX_NAME_LEN} characters."
        )));
    }
    if !dir.is_dir() {
        return Err(AppError::NotADirectory(dir.display().to_string()));
    }
    if is_workspace(dir) {
        return Err(AppError::AlreadyAWorkspace(dir.display().to_string()));
    }

    let id = Uuid::now_v7().to_string();
    let manifest = ManifestOut {
        format_version: SUPPORTED_FORMAT_VERSION,
        id: &id,
        name,
    };
    fs::create_dir_all(dir.join(COLLECTIONS_DIR))?;
    fs::create_dir_all(dir.join(ENVIRONMENTS_DIR))?;
    ensure_line(
        &dir.join(".gitignore"),
        LOCAL_OVERRIDE_PATTERN,
        "# Per-user environment overrides (never commit)",
    )?;
    // Keep LF line endings in Git for every OS, so collections diff cleanly
    // even when someone has core.autocrlf enabled.
    ensure_line(
        &dir.join(".gitattributes"),
        JSON_ATTRIBUTES,
        "# API client files: always LF in the repository",
    )?;
    // Written last so a failure above never leaves a half-initialized workspace
    // that looks valid.
    write_atomic(&dir.join(MANIFEST_FILE), &to_pretty_json(&manifest)?)?;

    load(dir)
}

/// Appends `pattern` to a `.gitignore` unless an identical line already exists.
/// Existing content and line endings are preserved.
/// Appends `line` (with a comment above it) to a text file unless an
/// identical line already exists. Existing content and line endings are kept.
fn ensure_line(path: &Path, line: &str, comment: &str) -> AppResult<()> {
    let existing = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    if existing.lines().any(|l| l.trim() == line) {
        return Ok(());
    }
    let newline = if existing.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut next = existing.clone();
    if !next.is_empty() && !next.ends_with('\n') {
        next.push_str(newline);
    }
    next.push_str(comment);
    next.push_str(newline);
    next.push_str(line);
    next.push_str(newline);
    write_atomic(path, &next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, contents: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn sample_workspace() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        write(
            &r.join(MANIFEST_FILE),
            r#"{ "formatVersion": 1, "id": "ws-1", "name": "Orders API" }"#,
        );
        write(
            &r.join("collections/Orders/_collection.json"),
            r#"{ "id": "c-orders", "name": "Orders", "order": 2000 }"#,
        );
        write(
            &r.join("collections/Customers/_collection.json"),
            r#"{ "id": "c-cust", "name": "Customers", "order": 1000 }"#,
        );
        write(
            &r.join("collections/Orders/CreateOrder.request.json"),
            r#"{ "id": "r-create", "name": "Create Order", "order": 2000, "method": "post", "url": "{{base_url}}/api/orders",
                "examples": [{ "name": "Created", "response": { "status": 201 } }, { "name": "" }, "junk"] }"#,
        );
        write(
            &r.join("collections/Orders/GetOrders.request.json"),
            r#"{ "id": "r-get", "name": "Get Orders", "order": 1000, "method": "GET" }"#,
        );
        write(
            &r.join("collections/Orders/Admin/_folder.json"),
            r#"{ "id": "f-admin", "name": "Admin", "order": 3000 }"#,
        );
        write(
            &r.join("collections/Orders/Admin/CancelOrder.request.json"),
            r#"{ "id": "r-cancel", "name": "Cancel Order", "method": "DELETE" }"#,
        );
        write(&r.join("collections/Orders/notes.txt"), "ignored");
        write(&r.join("collections/.hidden/_collection.json"), "{}");
        dir
    }

    #[test]
    fn loads_tree_in_order() {
        let dir = sample_workspace();
        let ws = load(dir.path()).unwrap();

        assert_eq!(ws.id.as_deref(), Some("ws-1"));
        assert_eq!(ws.name, "Orders API");
        let names: Vec<_> = ws.collections.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Customers", "Orders"]);

        let orders = &ws.collections[1];
        assert_eq!(orders.kind, NodeKind::Collection);
        assert_eq!(orders.path, "collections/Orders");
        let children: Vec<_> = orders.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(children, ["Get Orders", "Create Order", "Admin"]);

        let create = &orders.children[1];
        assert_eq!(create.kind, NodeKind::Request);
        assert_eq!(create.method.as_deref(), Some("POST"));
        let examples: Vec<_> = create
            .examples
            .iter()
            .map(|e| (e.name.as_str(), e.status))
            .collect();
        assert_eq!(examples, [("Created", Some(201)), ("Example", None)]);
        assert_eq!(create.path, "collections/Orders/CreateOrder.request.json");

        let admin = &orders.children[2];
        assert_eq!(admin.kind, NodeKind::Folder);
        assert_eq!(admin.children[0].name, "Cancel Order");
        assert!(
            ws.warnings.is_empty(),
            "unexpected warnings: {:?}",
            ws.warnings
        );
    }

    #[test]
    fn unordered_items_sort_last_by_name() {
        let dir = sample_workspace();
        let r = dir.path();
        write(
            &r.join("collections/Orders/b.request.json"),
            r#"{ "id": "b", "name": "beta" }"#,
        );
        write(
            &r.join("collections/Orders/a.request.json"),
            r#"{ "id": "a", "name": "Alpha" }"#,
        );
        let ws = load(r).unwrap();
        let names: Vec<_> = ws.collections[1]
            .children
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(
            names,
            ["Get Orders", "Create Order", "Admin", "Alpha", "beta"]
        );
    }

    #[test]
    fn bad_items_become_warnings_not_errors() {
        let dir = sample_workspace();
        let r = dir.path();
        write(&r.join("collections/Orders/Broken.request.json"), "{ nope");
        write(
            &r.join("collections/NoMeta/Ping.request.json"),
            r#"{ "id": "p", "name": "Ping" }"#,
        );
        let ws = load(r).unwrap();

        let orders = ws.collections.iter().find(|c| c.name == "Orders").unwrap();
        assert!(orders.children.iter().any(|c| c.name == "Broken"));
        let no_meta = ws.collections.iter().find(|c| c.name == "NoMeta").unwrap();
        assert_eq!(no_meta.children[0].name, "Ping");

        let warned: Vec<_> = ws.warnings.iter().map(|w| w.path.as_str()).collect();
        assert!(warned.contains(&"collections/Orders/Broken.request.json"));
        assert!(warned.contains(&"collections/NoMeta"));
    }

    #[test]
    fn rejects_non_workspace_and_newer_format() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(load(dir.path()), Err(AppError::NotAWorkspace(_))));

        write(
            &dir.path().join(MANIFEST_FILE),
            r#"{ "formatVersion": 99, "name": "x" }"#,
        );
        assert!(matches!(
            load(dir.path()),
            Err(AppError::UnsupportedFormatVersion { found: 99, .. })
        ));

        assert!(matches!(
            load(&dir.path().join("missing")),
            Err(AppError::NotADirectory(_))
        ));
    }

    #[test]
    fn init_creates_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let ws = init(dir.path(), "  My API  ").unwrap();

        assert_eq!(ws.name, "My API");
        let id = ws.id.unwrap();
        assert_eq!(Uuid::parse_str(&id).unwrap().get_version_num(), 7);
        assert!(dir.path().join(COLLECTIONS_DIR).is_dir());
        assert!(dir.path().join(ENVIRONMENTS_DIR).is_dir());

        let manifest = fs::read_to_string(dir.path().join(MANIFEST_FILE)).unwrap();
        assert!(manifest.ends_with("}\n"));
        assert!(manifest.find("formatVersion").unwrap() < manifest.find("\"id\"").unwrap());

        let gitignore = fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gitignore.lines().any(|l| l == LOCAL_OVERRIDE_PATTERN));
        let attrs = fs::read_to_string(dir.path().join(".gitattributes")).unwrap();
        assert!(attrs.lines().any(|l| l == JSON_ATTRIBUTES));

        assert!(matches!(
            init(dir.path(), "Again"),
            Err(AppError::AlreadyAWorkspace(_))
        ));
    }

    #[test]
    fn init_validates_name() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            init(dir.path(), "   "),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            init(dir.path(), &"x".repeat(MAX_NAME_LEN + 1)),
            Err(AppError::InvalidInput(_))
        ));
        assert!(!is_workspace(dir.path()));
    }

    #[test]
    fn gitignore_is_appended_once_preserving_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".gitignore");
        fs::write(&path, "target\r\nnode_modules").unwrap();

        ensure_line(&path, LOCAL_OVERRIDE_PATTERN, "# c").unwrap();
        ensure_line(&path, LOCAL_OVERRIDE_PATTERN, "# c").unwrap();

        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("target\r\nnode_modules\r\n"));
        assert_eq!(text.matches(LOCAL_OVERRIDE_PATTERN).count(), 1);
        assert!(text.ends_with("*.local.json\r\n"));
    }
}
