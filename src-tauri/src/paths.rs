//! Validation of workspace-relative paths received over IPC.
//!
//! Every path the UI sends is checked to stay inside the workspace's
//! `collections/` folder, both lexically (no `..`, no absolute paths) and
//! after resolving symlinks and junctions.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{AppError, AppResult};
use crate::workspace::{COLLECTIONS_DIR, REQUEST_SUFFIX};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Collection,
    Folder,
    Request,
}

fn invalid(rel: &str) -> AppError {
    AppError::InvalidInput(format!(
        "Not a valid item path inside this workspace: {rel}"
    ))
}

/// Checks a relative path lexically and returns its components.
fn components(rel: &str) -> AppResult<Vec<String>> {
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err(invalid(rel));
    }
    let mut parts = vec![];
    for c in path.components() {
        match c {
            Component::Normal(p) => parts.push(p.to_string_lossy().into_owned()),
            _ => return Err(invalid(rel)),
        }
    }
    if parts.first().map(String::as_str) != Some(COLLECTIONS_DIR) || parts.len() < 2 {
        return Err(invalid(rel));
    }
    Ok(parts)
}

/// Resolves an existing collection, folder or request path and reports its kind.
pub fn resolve_item(workspace: &Path, rel: &str) -> AppResult<(PathBuf, ItemKind)> {
    let parts = components(rel)?;
    let full = workspace.join(rel);
    let root = fs::canonicalize(workspace.join(COLLECTIONS_DIR))?;
    let real = fs::canonicalize(&full).map_err(|_| {
        AppError::NotFound(format!("{rel} no longer exists. Reload the workspace."))
    })?;
    if !real.starts_with(&root) || real == root {
        return Err(invalid(rel));
    }
    let meta = fs::symlink_metadata(&full)?;
    if meta.file_type().is_symlink() {
        return Err(invalid(rel));
    }
    let kind = if meta.is_dir() {
        if parts.len() == 2 {
            ItemKind::Collection
        } else {
            ItemKind::Folder
        }
    } else if rel.ends_with(REQUEST_SUFFIX) {
        ItemKind::Request
    } else {
        return Err(invalid(rel));
    };
    Ok((full, kind))
}

pub fn resolve_request_path(workspace: &Path, rel: &str) -> AppResult<PathBuf> {
    match resolve_item(workspace, rel)? {
        (path, ItemKind::Request) => Ok(path),
        _ => Err(invalid(rel)),
    }
}

pub fn resolve_container(workspace: &Path, rel: &str) -> AppResult<(PathBuf, ItemKind)> {
    match resolve_item(workspace, rel)? {
        (_, ItemKind::Request) => Err(invalid(rel)),
        other => Ok(other),
    }
}

/// Workspace-relative path with `/` separators.
pub fn to_rel(workspace: &Path, path: &Path) -> String {
    path.strip_prefix(workspace)
        .unwrap_or(path)
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// The containers (collection, then folders, outermost first) that enclose
/// `rel`, which may itself be a request or a container.
pub fn ancestor_containers(rel: &str) -> Vec<String> {
    let parts: Vec<&str> = rel.split('/').collect();
    (2..parts.len()).map(|i| parts[..i].join("/")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_kinds_and_rejects_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("collections/A/B")).unwrap();
        fs::write(ws.join("collections/A/B/r.request.json"), "{}").unwrap();
        fs::write(ws.join("collections/A/notes.txt"), "").unwrap();
        fs::write(ws.join("api-client.json"), "{}").unwrap();

        assert_eq!(
            resolve_item(ws, "collections/A").unwrap().1,
            ItemKind::Collection
        );
        assert_eq!(
            resolve_item(ws, "collections/A/B").unwrap().1,
            ItemKind::Folder
        );
        assert_eq!(
            resolve_item(ws, "collections/A/B/r.request.json")
                .unwrap()
                .1,
            ItemKind::Request
        );
        for bad in [
            "collections",
            "collections/A/notes.txt",
            "api-client.json",
            "collections/../api-client.json",
            "/etc",
        ] {
            assert!(resolve_item(ws, bad).is_err(), "{bad}");
        }
        assert!(matches!(
            resolve_item(ws, "collections/Gone"),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn ancestors() {
        assert_eq!(
            ancestor_containers("collections/A/B/r.request.json"),
            ["collections/A", "collections/A/B"]
        );
        assert_eq!(ancestor_containers("collections/A"), Vec::<String>::new());
    }
}
