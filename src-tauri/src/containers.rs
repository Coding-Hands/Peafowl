//! Collection and folder settings (`_collection.json`, `_folder.json`) and
//! workspace settings (`api-client.json`).
//!
//! Collections and folders can define a description, headers that requests
//! inside them inherit, and variables. The workspace manifest can define
//! workspace-wide ("global") variables.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{read_object_or_empty, read_raw_fields, to_json, write_merged_raw};
use crate::model::{
    KeyValue, Variable, keep_nested_unknown, list_field, set_or_remove, str_field,
    validate_variable_names,
};
use crate::paths::{ItemKind, resolve_container};
use crate::workspace::{COLLECTION_META, FOLDER_META, MANIFEST_FILE, SUPPORTED_FORMAT_VERSION};

pub const CONTAINER_KEYS: &[&str] = &[
    "formatVersion",
    "id",
    "name",
    "order",
    "description",
    "headers",
    "authentication",
    "variables",
];
pub const MANIFEST_KEYS: &[&str] = &["formatVersion", "id", "name", "description", "variables"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerDoc {
    pub id: Option<String>,
    pub name: String,
    pub description: String,
    pub headers: Vec<KeyValue>,
    pub auth: crate::auth::Auth,
    pub variables: Vec<Variable>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDoc {
    pub id: Option<String>,
    pub name: String,
    pub description: String,
    pub variables: Vec<Variable>,
}

/// The metadata file for a container directory.
pub fn meta_path(dir: &Path, kind: ItemKind) -> PathBuf {
    dir.join(if kind == ItemKind::Collection {
        COLLECTION_META
    } else {
        FOLDER_META
    })
}

/// Refuses files written by a newer format version, which this build might
/// not round-trip correctly.
pub(crate) fn check_version(map: &Map<String, Value>) -> AppResult<()> {
    if let Some(v) = map.get("formatVersion").and_then(Value::as_u64)
        && v > SUPPORTED_FORMAT_VERSION as u64
    {
        return Err(AppError::UnsupportedFormatVersion {
            found: v as u32,
            supported: SUPPORTED_FORMAT_VERSION,
        });
    }
    Ok(())
}

fn container_from_map(map: &Map<String, Value>, fallback_name: &str) -> AppResult<ContainerDoc> {
    Ok(ContainerDoc {
        id: str_field(map, "id"),
        name: str_field(map, "name")
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| fallback_name.to_string()),
        description: str_field(map, "description").unwrap_or_default(),
        headers: list_field(map, "headers")?,
        auth: crate::auth::from_disk(map.get("authentication"))?,
        variables: list_field(map, "variables")?,
    })
}

pub fn read_container(workspace: &Path, rel: &str) -> AppResult<ContainerDoc> {
    let (dir, kind) = resolve_container(workspace, rel)?;
    read_container_dir(&dir, kind)
}

/// Reads a container's settings from its directory (missing file = defaults).
pub fn read_container_dir(dir: &Path, kind: ItemKind) -> AppResult<ContainerDoc> {
    let map = read_object_or_empty(&meta_path(dir, kind))?;
    check_version(&map)?;
    let dir_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    container_from_map(&map, &dir_name)
}

pub fn save_container(workspace: &Path, rel: &str, doc: &ContainerDoc) -> AppResult<ContainerDoc> {
    let (dir, kind) = resolve_container(workspace, rel)?;
    let name = doc.name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("Name cannot be empty.".into()));
    }
    validate_variable_names(doc.variables.iter().map(|v| v.name.as_str()))?;
    let path = meta_path(&dir, kind);
    let existing = read_object_or_empty(&path)?;
    check_version(&existing)?;

    let mut owned = base_fields(&existing);
    owned.insert("name".into(), Value::String(name.into()));
    let mut remove = vec![];
    set_or_remove(
        &mut owned,
        &mut remove,
        "description",
        Value::String(doc.description.trim_end().into()),
    );
    set_or_remove(&mut owned, &mut remove, "headers", to_json(&doc.headers)?);
    set_or_remove(
        &mut owned,
        &mut remove,
        "variables",
        to_json(&doc.variables)?,
    );
    match crate::auth::to_disk(&doc.auth)? {
        Some(v) => {
            owned.insert("authentication".into(), v);
        }
        None => remove.push("authentication"),
    }
    let mut owned_raw = HashMap::new();
    keep_nested_unknown(&owned, read_raw_fields(&path).as_ref(), &mut owned_raw);
    write_merged_raw(&path, &existing, owned, owned_raw, &remove, CONTAINER_KEYS)?;
    read_container_dir(&dir, kind)
}

/// `formatVersion` and `id` for a file being written, keeping existing values
/// and generating an ID if there is none.
pub fn base_fields(existing: &Map<String, Value>) -> Map<String, Value> {
    let mut owned = Map::new();
    owned.insert(
        "formatVersion".into(),
        existing
            .get("formatVersion")
            .cloned()
            .unwrap_or(Value::from(SUPPORTED_FORMAT_VERSION)),
    );
    owned.insert(
        "id".into(),
        existing
            .get("id")
            .filter(|v| v.is_string())
            .cloned()
            .unwrap_or_else(|| Value::String(Uuid::now_v7().to_string())),
    );
    owned
}

pub fn read_workspace(workspace: &Path) -> AppResult<WorkspaceDoc> {
    let map = read_object_or_empty(&workspace.join(MANIFEST_FILE))?;
    check_version(&map)?;
    Ok(WorkspaceDoc {
        id: str_field(&map, "id"),
        name: str_field(&map, "name").unwrap_or_default(),
        description: str_field(&map, "description").unwrap_or_default(),
        variables: list_field(&map, "variables")?,
    })
}

pub fn save_workspace(workspace: &Path, doc: &WorkspaceDoc) -> AppResult<WorkspaceDoc> {
    let name = doc.name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput(
            "Workspace name cannot be empty.".into(),
        ));
    }
    validate_variable_names(doc.variables.iter().map(|v| v.name.as_str()))?;
    let path = workspace.join(MANIFEST_FILE);
    if !path.is_file() {
        return Err(AppError::NotAWorkspace(workspace.display().to_string()));
    }
    let existing = read_object_or_empty(&path)?;
    check_version(&existing)?;
    let mut owned = base_fields(&existing);
    owned.insert("name".into(), Value::String(name.into()));
    let mut remove = vec![];
    set_or_remove(
        &mut owned,
        &mut remove,
        "description",
        Value::String(doc.description.trim_end().into()),
    );
    set_or_remove(
        &mut owned,
        &mut remove,
        "variables",
        to_json(&doc.variables)?,
    );
    let mut owned_raw = HashMap::new();
    keep_nested_unknown(&owned, read_raw_fields(&path).as_ref(), &mut owned_raw);
    write_merged_raw(&path, &existing, owned, owned_raw, &remove, MANIFEST_KEYS)?;
    read_workspace(workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn container_keeps_unknown_nested_fields_and_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("collections/A")).unwrap();
        let meta = ws.join("collections/A/_collection.json");
        fs::write(
            &meta,
            r#"{ "id": "c", "name": "A", "headers": [{ "key": "H", "value": "1", "x-h": 1 }],
                "authentication": { "type": "apiKey", "key": "k", "value": "v", "x-a": 2 },
                "variables": [{ "name": "n", "value": "1", "x-v": 3 }],
                "x-big": 12345678901234567890123 }"#,
        )
        .unwrap();
        let mut doc = read_container(ws, "collections/A").unwrap();
        doc.headers[0].value = "2".into();
        save_container(ws, "collections/A", &doc).unwrap();
        let text = fs::read_to_string(&meta).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["headers"][0]["value"], "2");
        assert_eq!(v["headers"][0]["x-h"], 1);
        assert_eq!(v["authentication"]["x-a"], 2);
        assert_eq!(v["variables"][0]["x-v"], 3);
        assert!(text.contains("\"x-big\": 12345678901234567890123"));
    }

    #[test]
    fn container_round_trip_creates_missing_meta_and_keeps_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("collections/A/F")).unwrap();
        fs::write(
            ws.join("collections/A/_collection.json"),
            r#"{ "id": "c", "name": "A", "order": 5, "x-keep": 1 }"#,
        )
        .unwrap();

        let mut doc = read_container(ws, "collections/A").unwrap();
        doc.description = "About A".into();
        doc.headers = vec![KeyValue {
            key: "X-Team".into(),
            value: "core".into(),
            enabled: true,
        }];
        doc.variables = vec![Variable {
            name: "v".into(),
            value: "1".into(),
            enabled: true,
        }];
        let saved = save_container(ws, "collections/A", &doc).unwrap();
        assert_eq!(saved, doc);
        let text = fs::read_to_string(ws.join("collections/A/_collection.json")).unwrap();
        assert!(text.contains("x-keep") && text.contains(r#""order": 5"#));

        // Folder without _folder.json: defaults, then created on save with an id.
        let folder = read_container(ws, "collections/A/F").unwrap();
        assert_eq!(folder.name, "F");
        let saved = save_container(ws, "collections/A/F", &folder).unwrap();
        assert!(saved.id.is_some());
        assert!(ws.join("collections/A/F/_folder.json").is_file());
    }

    #[test]
    fn workspace_variables_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(MANIFEST_FILE),
            r#"{ "formatVersion": 1, "id": "w", "name": "W" }"#,
        )
        .unwrap();
        let mut doc = read_workspace(dir.path()).unwrap();
        doc.variables = vec![Variable {
            name: "api_version".into(),
            value: "v2".into(),
            enabled: true,
        }];
        assert_eq!(save_workspace(dir.path(), &doc).unwrap(), doc);
        doc.variables.push(Variable {
            name: "api_version".into(),
            value: "x".into(),
            enabled: true,
        });
        assert!(save_workspace(dir.path(), &doc).is_err());
    }
}
