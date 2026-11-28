//! Environments (plan §8.3).
//!
//! `environments/<name>.json` is shared through Git. Each variable may be
//! marked `"secret": true`: its name is tracked, its value is not. Secret
//! values live in the credential store (see `secrets.rs`), keyed by workspace
//! ID, environment ID and variable name. `environments/<name>.local.json`
//! (gitignored) holds per-user overrides of non-secret values.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::containers::check_version;
use crate::error::{AppError, AppResult};
use crate::fsutil::{
    file_stem_for, read_object, read_object_or_empty, read_raw_fields, to_pretty_json,
    unique_child, write_atomic, write_merged, write_merged_raw,
};
use crate::model::{str_field, validate_variable_names};
use crate::rawjson;
use crate::secrets::{SecretStore, StorageMode, env_key};
use crate::workspace::{
    ENVIRONMENTS_DIR, MANIFEST_FILE, SUPPORTED_FORMAT_VERSION, WorkspaceWarning,
};

const ENV_SUFFIX: &str = ".json";
const LOCAL_SUFFIX: &str = ".local.json";
const CANONICAL_KEYS: &[&str] = &["formatVersion", "id", "name", "variables"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvSummary {
    pub id: Option<String>,
    pub name: String,
    /// Workspace-relative path; identifies the environment over IPC.
    pub path: String,
}

/// A variable as the environment editor sees it. Secret values are never
/// included; only whether one is stored.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVariableView {
    pub name: String,
    /// Shared (committed) value. Always empty for secrets.
    pub value: String,
    /// Per-user override from the `.local.json` file (non-secrets only).
    pub local_value: Option<String>,
    pub secret: bool,
    pub enabled: bool,
    pub has_secret_value: bool,
    /// A secret whose value is (wrongly) present in the committed file.
    pub secret_in_file: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDoc {
    pub id: Option<String>,
    pub name: String,
    pub path: String,
    pub variables: Vec<EnvVariableView>,
    pub storage: StorageMode,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum SecretUpdate {
    Keep,
    Set { value: String },
    Clear,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVariableSave {
    pub name: String,
    /// Name when loaded, so a rename can carry its secret value along.
    pub original_name: Option<String>,
    #[serde(default)]
    pub value: String,
    pub local_value: Option<String>,
    #[serde(default)]
    pub secret: bool,
    #[serde(default = "crate::model::yes")]
    pub enabled: bool,
    pub secret_value: SecretUpdate,
}

/// One variable as stored in the shared file.
#[derive(Debug, Clone)]
struct DiskVar {
    name: String,
    value: String,
    secret: bool,
    enabled: bool,
}

fn disk_vars(map: &Map<String, Value>) -> Vec<DiskVar> {
    map.get("variables")
        .and_then(Value::as_array)
        .map(|vars| {
            vars.iter()
                .filter_map(Value::as_object)
                .filter_map(|v| {
                    let name = str_field(v, "name")?.trim().to_string();
                    (!name.is_empty()).then(|| DiskVar {
                        name,
                        value: match v.get("value") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Null) | None => String::new(),
                            Some(other) => other.to_string(),
                        },
                        secret: v.get("secret").and_then(Value::as_bool).unwrap_or(false),
                        enabled: v.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn local_values(path: &Path) -> Vec<(String, String)> {
    read_object_or_empty(path)
        .ok()
        .and_then(|m| m.get("variables").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|v| {
            Some((
                str_field(v.as_object()?, "name")?,
                str_field(v.as_object()?, "value")?,
            ))
        })
        .collect()
}

fn local_path(env_file: &Path) -> PathBuf {
    let name = env_file.file_name().unwrap().to_string_lossy();
    let stem = name.strip_suffix(ENV_SUFFIX).unwrap_or(&name);
    env_file.with_file_name(format!("{stem}{LOCAL_SUFFIX}"))
}

fn rel_of(file: &Path) -> String {
    format!(
        "{ENVIRONMENTS_DIR}/{}",
        file.file_name().unwrap().to_string_lossy()
    )
}

/// Validates an environment path received over IPC.
fn resolve(workspace: &Path, rel: &str) -> AppResult<PathBuf> {
    let invalid =
        || AppError::InvalidInput(format!("Not an environment file in this workspace: {rel}"));
    let parts: Vec<Component> = Path::new(rel).components().collect();
    let ok = parts.len() == 2
        && parts[0] == Component::Normal(ENVIRONMENTS_DIR.as_ref())
        && matches!(parts[1], Component::Normal(_))
        && rel.ends_with(ENV_SUFFIX)
        && !rel.ends_with(LOCAL_SUFFIX);
    if !ok {
        return Err(invalid());
    }
    let full = workspace.join(rel);
    if !full.is_file() {
        return Err(AppError::NotFound(format!(
            "{rel} no longer exists. Reload the workspace."
        )));
    }
    Ok(full)
}

pub fn list(workspace: &Path) -> (Vec<EnvSummary>, Vec<WorkspaceWarning>) {
    let dir = workspace.join(ENVIRONMENTS_DIR);
    let mut envs = vec![];
    let mut warnings = vec![];
    let Ok(entries) = fs::read_dir(&dir) else {
        return (envs, warnings);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(ENV_SUFFIX) || name.ends_with(LOCAL_SUFFIX) || name.starts_with('.') {
            continue;
        }
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let path = entry.path();
        let rel = rel_of(&path);
        match read_object(&path) {
            Ok(map) => envs.push({
                if let Some(v) = map.get("formatVersion").and_then(Value::as_u64)
                    && v > SUPPORTED_FORMAT_VERSION as u64
                {
                    warnings.push(WorkspaceWarning {
                        path: rel.clone(),
                        message: format!(
                            "Uses format version {v}; this app supports up to {SUPPORTED_FORMAT_VERSION}, so it can't be edited here."
                        ),
                    });
                }
                EnvSummary {
                id: str_field(&map, "id"),
                name: str_field(&map, "name")
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| name.trim_end_matches(ENV_SUFFIX).to_string()),
                path: rel,
            }
            }),
            Err(e) => warnings.push(WorkspaceWarning {
                path: rel,
                message: match e {
                    AppError::Json { source, .. } => format!("Invalid JSON: {source}"),
                    other => other.to_string(),
                },
            }),
        }
    }
    envs.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.path.cmp(&b.path))
    });
    (envs, warnings)
}

/// The workspace ID, written into `api-client.json` if it is missing (secret
/// keys need it).
pub fn workspace_id(workspace: &Path) -> AppResult<String> {
    let path = workspace.join(MANIFEST_FILE);
    let map = read_object(&path)?;
    if let Some(id) = str_field(&map, "id") {
        return Ok(id);
    }
    let id = Uuid::now_v7().to_string();
    let mut owned = Map::new();
    owned.insert("id".into(), Value::String(id.clone()));
    write_merged(
        &path,
        &map,
        owned,
        &[],
        &["formatVersion", "id", "name", "description", "variables"],
    )?;
    Ok(id)
}

pub fn read(workspace: &Path, secrets: &SecretStore, rel: &str) -> AppResult<EnvironmentDoc> {
    let file = resolve(workspace, rel)?;
    let map = read_object(&file)?;
    check_version(&map)?;
    let id = str_field(&map, "id");
    let ws_id = str_field(&read_object(&workspace.join(MANIFEST_FILE))?, "id");
    let locals = local_values(&local_path(&file));

    let mut variables = vec![];
    for v in disk_vars(&map) {
        let has_secret_value = match (&ws_id, &id, v.secret) {
            (Some(w), Some(e), true) => secrets.has(&env_key(w, e, &v.name))?,
            _ => false,
        };
        variables.push(EnvVariableView {
            local_value: if v.secret {
                None
            } else {
                locals
                    .iter()
                    .find(|(n, _)| *n == v.name)
                    .map(|(_, val)| val.clone())
            },
            secret_in_file: v.secret && !v.value.is_empty(),
            value: if v.secret { String::new() } else { v.value },
            name: v.name,
            secret: v.secret,
            enabled: v.enabled,
            has_secret_value,
        });
    }
    Ok(EnvironmentDoc {
        name: str_field(&map, "name")
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| file.file_stem().unwrap().to_string_lossy().into_owned()),
        id,
        path: rel_of(&file),
        variables,
        storage: secrets.mode(),
    })
}

pub fn create(workspace: &Path, name: &str) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput(
            "Environment name cannot be empty.".into(),
        ));
    }
    let dir = workspace.join(ENVIRONMENTS_DIR);
    let file = unique_child(&dir, &file_stem_for(name), ENV_SUFFIX, None)?;
    let doc = json!({
        "formatVersion": SUPPORTED_FORMAT_VERSION,
        "id": Uuid::now_v7().to_string(),
        "name": name,
        "variables": [],
    });
    write_atomic(&file, &to_pretty_json(&doc)?)?;
    Ok(rel_of(&file))
}

pub fn save(
    workspace: &Path,
    secrets: &SecretStore,
    rel: &str,
    name: &str,
    vars: &[EnvVariableSave],
) -> AppResult<EnvironmentDoc> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput(
            "Environment name cannot be empty.".into(),
        ));
    }
    validate_variable_names(vars.iter().map(|v| v.name.as_str()))?;
    let mut file = resolve(workspace, rel)?;
    let existing = read_object(&file)?;
    check_version(&existing)?;
    let old_vars = disk_vars(&existing);
    let env_id = str_field(&existing, "id").unwrap_or_else(|| Uuid::now_v7().to_string());
    let needs_secrets = vars.iter().any(|v| v.secret) || old_vars.iter().any(|v| v.secret);
    let ws_id = if needs_secrets {
        Some(workspace_id(workspace)?)
    } else {
        None
    };
    let key = |n: &str| env_key(ws_id.as_deref().unwrap_or_default(), &env_id, n);

    // Phase 1: write new secret values. Nothing is deleted yet, so a failure
    // here leaves every existing value where it was.
    let mut stale_keys: Vec<String> = vec![];
    let mut cleared_keys: Vec<String> = vec![];
    for v in vars {
        let name = v.name.trim();
        let old_name = v.original_name.as_deref().map(str::trim).unwrap_or(name);
        let old = old_vars.iter().find(|o| o.name == old_name);
        if v.secret {
            match &v.secret_value {
                SecretUpdate::Set { value } => secrets.set(&key(name), value)?,
                SecretUpdate::Clear => cleared_keys.push(key(name)),
                SecretUpdate::Keep => {
                    if old_name != name
                        && let Some(value) = secrets.get(&key(old_name))?
                    {
                        secrets.set(&key(name), &value)?;
                    }
                    // Migrate a secret value that was committed by mistake.
                    if let Some(o) = old
                        && !o.value.is_empty()
                        && !secrets.has(&key(name))?
                    {
                        secrets.set(&key(name), &o.value)?;
                    }
                }
            }
            if old_name != name {
                stale_keys.push(key(old_name));
            }
        } else if old.is_some_and(|o| o.secret) {
            stale_keys.push(key(old_name));
        }
    }
    // Secrets whose variable was removed.
    for o in old_vars.iter().filter(|o| o.secret) {
        let still_used = vars.iter().any(|v| {
            v.secret
                && (v.original_name.as_deref().map(str::trim) == Some(o.name.as_str())
                    || v.name.trim() == o.name)
        });
        if !still_used {
            stale_keys.push(key(&o.name));
        }
    }

    // Phase 2: write the files. Each variable keeps the unknown keys of the
    // existing variable it was edited from (matched by its original name).
    // `value` is a known key, so a value is never carried over to a secret.
    let raw_vars = read_raw_fields(&file)
        .and_then(|r| r.get("variables").and_then(rawjson::items))
        .unwrap_or_default();
    let mut raw_vars: Vec<Option<Box<RawValue>>> = raw_vars.into_iter().map(Some).collect();
    let shared: Vec<String> = vars
        .iter()
        .map(|v| {
            let name = v.name.trim();
            let old_name = v.original_name.as_deref().map(str::trim).unwrap_or(name);
            let matched = raw_vars
                .iter_mut()
                .find(|o| {
                    o.as_deref()
                        .and_then(rawjson::entries)
                        .and_then(|e| e.get("name").and_then(rawjson::as_str))
                        .is_some_and(|n| n.trim() == old_name)
                })
                .and_then(Option::take);
            let mut entries = vec![("name".to_string(), Value::String(name.into()).to_string())];
            if v.secret {
                entries.push(("secret".into(), "true".into()));
            } else {
                entries.push(("value".into(), Value::String(v.value.clone()).to_string()));
            }
            if !v.enabled {
                entries.push(("enabled".into(), "false".into()));
            }
            rawjson::merge_unknown(
                entries,
                matched.as_deref(),
                &["name", "value", "secret", "enabled"],
            )
        })
        .collect();
    let mut owned = Map::new();
    owned.insert(
        "formatVersion".into(),
        existing
            .get("formatVersion")
            .cloned()
            .unwrap_or(Value::from(SUPPORTED_FORMAT_VERSION)),
    );
    owned.insert("id".into(), Value::String(env_id.clone()));
    owned.insert("name".into(), Value::String(name.into()));
    let mut owned_raw = HashMap::new();
    owned_raw.insert("variables".to_string(), format!("[{}]", shared.join(",")));
    write_merged_raw(&file, &existing, owned, owned_raw, &[], CANONICAL_KEYS)?;

    let locals: Vec<Value> = vars
        .iter()
        .filter(|v| !v.secret)
        .filter_map(|v| {
            v.local_value
                .as_ref()
                .map(|l| json!({ "name": v.name.trim(), "value": l }))
        })
        .collect();
    let local_file = local_path(&file);
    if locals.is_empty() {
        if local_file.exists() {
            fs::remove_file(&local_file)?;
        }
    } else {
        write_atomic(
            &local_file,
            &to_pretty_json(&json!({ "variables": locals }))?,
        )?;
    }

    // Rename the file to match a new name.
    let wanted = unique_child(
        file.parent().unwrap(),
        &file_stem_for(name),
        ENV_SUFFIX,
        Some(&file),
    )?;
    if wanted != file {
        let old_local = local_path(&file);
        fs::rename(&file, &wanted)?;
        if old_local.exists() {
            fs::rename(&old_local, local_path(&wanted))?;
        }
        file = wanted;
    }

    // Phase 3: remove secrets nothing refers to any more.
    let live: Vec<String> = vars
        .iter()
        .filter(|v| v.secret)
        .map(|v| key(v.name.trim()))
        .collect();
    for k in stale_keys
        .into_iter()
        .filter(|k| !live.contains(k))
        .chain(cleared_keys)
    {
        secrets.delete(&k)?;
    }

    read(workspace, secrets, &rel_of(&file))
}

pub fn delete(workspace: &Path, secrets: &SecretStore, rel: &str) -> AppResult<()> {
    let file = resolve(workspace, rel)?;
    let map = read_object(&file)?;
    if let (Some(env_id), Some(ws_id)) = (
        str_field(&map, "id"),
        str_field(&read_object(&workspace.join(MANIFEST_FILE))?, "id"),
    ) {
        for v in disk_vars(&map).iter().filter(|v| v.secret) {
            secrets.delete(&env_key(&ws_id, &env_id, &v.name))?;
        }
    }
    let local = local_path(&file);
    crate::items::move_to_trash(&file)?;
    if local.exists() {
        crate::items::move_to_trash(&local)?;
    }
    Ok(())
}

pub fn reveal(
    workspace: &Path,
    secrets: &SecretStore,
    rel: &str,
    name: &str,
) -> AppResult<Option<String>> {
    let file = resolve(workspace, rel)?;
    let map = read_object(&file)?;
    let (Some(env_id), Some(ws_id)) = (
        str_field(&map, "id"),
        str_field(&read_object(&workspace.join(MANIFEST_FILE))?, "id"),
    ) else {
        return Ok(None);
    };
    secrets.get(&env_key(&ws_id, &env_id, name))
}

/// The environment's ID, if it has one.
pub fn id_of(workspace: &Path, rel: &str) -> AppResult<Option<String>> {
    let file = resolve(workspace, rel)?;
    Ok(str_field(&read_object(&file)?, "id"))
}

/// Stores `value` as a secret variable `name` in an environment, creating
/// the variable (or turning an existing one secret). Used by "Move to a
/// secret variable" in the auth editor, so a pasted password or token never
/// has to be saved into a committed file.
pub fn add_secret(
    workspace: &Path,
    secrets: &SecretStore,
    rel: &str,
    name: &str,
    value: &str,
) -> AppResult<EnvironmentDoc> {
    let name = name.trim();
    validate_variable_names(std::iter::once(name))?;
    let file = resolve(workspace, rel)?;
    let map = read_object(&file)?;
    let env_name = str_field(&map, "name").unwrap_or_else(|| "Environment".into());
    let mut vars: Vec<EnvVariableSave> = disk_vars(&map)
        .into_iter()
        .map(|v| EnvVariableSave {
            original_name: Some(v.name.clone()),
            value: v.value,
            local_value: None,
            secret: v.secret,
            enabled: v.enabled,
            secret_value: SecretUpdate::Keep,
            name: v.name,
        })
        .collect();
    // Keep existing local overrides.
    let locals = local_values(&local_path(&file));
    for v in vars.iter_mut() {
        v.local_value = locals
            .iter()
            .find(|(n, _)| *n == v.name)
            .map(|(_, l)| l.clone());
    }
    match vars.iter_mut().find(|v| v.name == name) {
        Some(v) => {
            v.secret = true;
            v.value = String::new();
            v.local_value = None;
            v.secret_value = SecretUpdate::Set {
                value: value.to_string(),
            };
        }
        None => vars.push(EnvVariableSave {
            name: name.to_string(),
            original_name: None,
            value: String::new(),
            local_value: None,
            secret: true,
            enabled: true,
            secret_value: SecretUpdate::Set {
                value: value.to_string(),
            },
        }),
    }
    save(workspace, secrets, rel, &env_name, &vars)
}

/// An enabled environment variable with its effective value.
#[derive(Debug, Clone, PartialEq)]
pub struct EnvValue {
    pub name: String,
    pub value: String,
    pub secret: bool,
}

/// Enabled variables with their effective values, for request resolution.
/// Local overrides replace shared values; secrets come from the store, and a
/// secret with no stored value is left out (so it reports as unresolved).
pub fn effective_values(
    workspace: &Path,
    secrets: &SecretStore,
    rel: &str,
) -> AppResult<(String, Vec<EnvValue>)> {
    let file = resolve(workspace, rel)?;
    let map = read_object(&file)?;
    let env_name = str_field(&map, "name").unwrap_or_else(|| rel.to_string());
    let env_id = str_field(&map, "id");
    let ws_id = str_field(&read_object(&workspace.join(MANIFEST_FILE))?, "id");
    let locals = local_values(&local_path(&file));
    let mut out = vec![];
    for v in disk_vars(&map).into_iter().filter(|v| v.enabled) {
        if v.secret {
            if let (Some(w), Some(e)) = (&ws_id, &env_id)
                && let Some(value) = secrets.get(&env_key(w, e, &v.name))?
            {
                out.push(EnvValue {
                    name: v.name,
                    value,
                    secret: true,
                });
            }
        } else {
            let value = locals
                .iter()
                .find(|(n, _)| *n == v.name)
                .map(|(_, l)| l.clone())
                .unwrap_or(v.value);
            out.push(EnvValue {
                name: v.name,
                value,
                secret: false,
            });
        }
    }
    Ok((env_name, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryBackend;

    fn setup() -> (tempfile::TempDir, SecretStore, String) {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(MANIFEST_FILE),
            r#"{ "formatVersion": 1, "id": "ws1", "name": "W" }"#,
        )
        .unwrap();
        let rel = create(dir.path(), "Dev").unwrap();
        let store =
            SecretStore::with_backend(Box::new(MemoryBackend::default()), StorageMode::Session);
        (dir, store, rel)
    }

    fn var(name: &str, value: &str, secret: bool, update: SecretUpdate) -> EnvVariableSave {
        EnvVariableSave {
            name: name.into(),
            original_name: Some(name.into()),
            value: value.into(),
            local_value: None,
            secret,
            enabled: true,
            secret_value: update,
        }
    }

    #[test]
    fn newer_format_versions_are_listed_but_not_edited() {
        let (dir, store, rel) = setup();
        let path = dir.path().join(&rel);
        fs::write(
            &path,
            r#"{ "formatVersion": 2, "id": "e", "name": "Dev", "variables": [] }"#,
        )
        .unwrap();
        let (envs, warnings) = list(dir.path());
        assert_eq!(envs.len(), 1);
        assert!(warnings[0].message.contains("format version 2"));
        assert!(matches!(
            read(dir.path(), &store, &rel),
            Err(AppError::UnsupportedFormatVersion { found: 2, .. })
        ));
        assert!(save(dir.path(), &store, &rel, "Dev", &[]).is_err());
        assert!(
            fs::read_to_string(&path)
                .unwrap()
                .contains("\"formatVersion\": 2")
        );
    }

    #[test]
    fn variables_keep_unknown_fields() {
        let (dir, store, rel) = setup();
        let path = dir.path().join(&rel);
        fs::write(
            &path,
            r#"{ "formatVersion": 1, "id": "e", "name": "Dev", "variables": [
                { "name": "a", "value": "1", "x-doc": "kept" },
                { "name": "b", "value": "2", "x-big": 12345678901234567890123 },
                { "name": "c", "value": "3", "x-gone": true }
            ] }"#,
        )
        .unwrap();
        let mut renamed = var("b2", "2", false, SecretUpdate::Keep);
        renamed.original_name = Some("b".into());
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("a", "", true, SecretUpdate::Keep), renamed],
        )
        .unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        // Turned into a secret: unknown fields stay, the value doesn't.
        assert_eq!(v["variables"][0]["x-doc"], "kept");
        assert_eq!(v["variables"][0]["secret"], true);
        assert!(v["variables"][0].get("value").is_none());
        // Renamed: follows its original name, numbers exact.
        assert_eq!(v["variables"][1]["name"], "b2");
        assert!(text.contains("\"x-big\": 12345678901234567890123"));
        // Removed variables take their fields with them.
        assert!(!text.contains("x-gone"));
    }

    #[test]
    fn secrets_never_reach_the_shared_file() {
        let (dir, store, rel) = setup();
        let doc = save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[
                var("base_url", "https://dev", false, SecretUpdate::Keep),
                var(
                    "token",
                    "",
                    true,
                    SecretUpdate::Set {
                        value: "s3cret".into(),
                    },
                ),
            ],
        )
        .unwrap();
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(!text.contains("s3cret"));
        assert!(text.contains(r#""secret": true"#));
        assert!(doc.variables[1].has_secret_value);
        assert_eq!(doc.variables[1].value, "");

        let (_, values) = effective_values(dir.path(), &store, &rel).unwrap();
        assert_eq!(
            values,
            [
                EnvValue {
                    name: "base_url".into(),
                    value: "https://dev".into(),
                    secret: false
                },
                EnvValue {
                    name: "token".into(),
                    value: "s3cret".into(),
                    secret: true
                },
            ]
        );
        assert_eq!(
            reveal(dir.path(), &store, &rel, "token")
                .unwrap()
                .as_deref(),
            Some("s3cret")
        );
    }

    #[test]
    fn local_overrides_go_to_the_gitignored_file() {
        let (dir, store, rel) = setup();
        let mut v = var("base_url", "https://shared", false, SecretUpdate::Keep);
        v.local_value = Some("http://localhost:8080".into());
        save(dir.path(), &store, &rel, "Dev", &[v]).unwrap();
        assert!(
            !fs::read_to_string(dir.path().join(&rel))
                .unwrap()
                .contains("localhost")
        );
        let local = dir.path().join("environments/Dev.local.json");
        assert!(fs::read_to_string(&local).unwrap().contains("localhost"));
        let (_, values) = effective_values(dir.path(), &store, &rel).unwrap();
        assert_eq!(values[0].value, "http://localhost:8080");

        // Removing the override deletes the local file.
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("base_url", "https://shared", false, SecretUpdate::Keep)],
        )
        .unwrap();
        assert!(!local.exists());
    }

    #[test]
    fn clearing_a_secret_deletes_it() {
        let (dir, store, rel) = setup();
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("t", "", true, SecretUpdate::Set { value: "v".into() })],
        )
        .unwrap();
        let doc = save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("t", "", true, SecretUpdate::Clear)],
        )
        .unwrap();
        assert!(!doc.variables[0].has_secret_value);
        assert_eq!(reveal(dir.path(), &store, &rel, "t").unwrap(), None);
    }

    #[test]
    fn renaming_a_secret_variable_moves_its_value() {
        let (dir, store, rel) = setup();
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var(
                "tok",
                "",
                true,
                SecretUpdate::Set { value: "v".into() },
            )],
        )
        .unwrap();
        let mut renamed = var("token", "", true, SecretUpdate::Keep);
        renamed.original_name = Some("tok".into());
        save(dir.path(), &store, &rel, "Dev", &[renamed]).unwrap();
        assert_eq!(
            reveal(dir.path(), &store, &rel, "token")
                .unwrap()
                .as_deref(),
            Some("v")
        );
        assert_eq!(reveal(dir.path(), &store, &rel, "tok").unwrap(), None);
    }

    #[test]
    fn removed_and_unmarked_secrets_are_deleted() {
        let (dir, store, rel) = setup();
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[
                var("a", "", true, SecretUpdate::Set { value: "1".into() }),
                var("b", "", true, SecretUpdate::Set { value: "2".into() }),
            ],
        )
        .unwrap();
        // Drop `a`; turn `b` into a plain variable.
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("b", "plain", false, SecretUpdate::Keep)],
        )
        .unwrap();
        assert_eq!(reveal(dir.path(), &store, &rel, "a").unwrap(), None);
        assert_eq!(reveal(dir.path(), &store, &rel, "b").unwrap(), None);
    }

    #[test]
    fn committed_secret_values_are_flagged_and_migrated_on_save() {
        let (dir, store, rel) = setup();
        let path = dir.path().join(&rel);
        let mut map = read_object(&path).unwrap();
        map.insert(
            "variables".into(),
            json!([{ "name": "token", "value": "leaked", "secret": true }]),
        );
        map.insert("x-extra".into(), json!(1));
        fs::write(&path, serde_json::to_string(&map).unwrap()).unwrap();

        let doc = read(dir.path(), &store, &rel).unwrap();
        assert!(doc.variables[0].secret_in_file);
        assert!(!doc.variables[0].has_secret_value);

        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[var("token", "", true, SecretUpdate::Keep)],
        )
        .unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("leaked"));
        assert!(text.contains("x-extra"), "unknown fields kept");
        assert_eq!(
            reveal(dir.path(), &store, &rel, "token")
                .unwrap()
                .as_deref(),
            Some("leaked")
        );
    }

    #[test]
    fn rename_environment_renames_files() {
        let (dir, store, rel) = setup();
        let mut v = var("x", "1", false, SecretUpdate::Keep);
        v.local_value = Some("2".into());
        save(dir.path(), &store, &rel, "Dev", &[v.clone()]).unwrap();
        let doc = save(dir.path(), &store, &rel, "Staging", &[v]).unwrap();
        assert_eq!(doc.path, "environments/Staging.json");
        assert!(dir.path().join("environments/Staging.local.json").exists());
        assert!(!dir.path().join(&rel).exists());
    }

    #[test]
    fn listing_and_path_validation() {
        let (dir, store, _) = setup();
        create(dir.path(), "Prod").unwrap();
        fs::write(dir.path().join("environments/Dev.local.json"), "{}").unwrap();
        fs::write(dir.path().join("environments/broken.json"), "{ nope").unwrap();
        let (envs, warnings) = list(dir.path());
        assert_eq!(
            envs.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["Dev", "Prod"]
        );
        assert_eq!(warnings.len(), 1);
        for bad in [
            "environments/Dev.local.json",
            "../x.json",
            "environments/../api-client.json",
            "collections/x.json",
        ] {
            assert!(read(dir.path(), &store, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn add_secret_creates_or_converts_variables() {
        let (dir, store, rel) = setup();
        let mut keep = var("base", "https://x", false, SecretUpdate::Keep);
        keep.local_value = Some("http://localhost".into());
        save(
            dir.path(),
            &store,
            &rel,
            "Dev",
            &[keep, var("pw", "plain", false, SecretUpdate::Keep)],
        )
        .unwrap();

        add_secret(dir.path(), &store, &rel, "pw", "hunter2").unwrap();
        let doc = add_secret(dir.path(), &store, &rel, "api_token", "t0k").unwrap();
        let names: Vec<_> = doc
            .variables
            .iter()
            .map(|v| (v.name.as_str(), v.secret))
            .collect();
        assert_eq!(names, [("base", false), ("pw", true), ("api_token", true)]);
        assert_eq!(
            doc.variables[0].local_value.as_deref(),
            Some("http://localhost")
        );
        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert!(!text.contains("hunter2") && !text.contains("plain") && !text.contains("t0k"));
        assert_eq!(
            reveal(dir.path(), &store, &rel, "pw").unwrap().as_deref(),
            Some("hunter2")
        );
        assert!(id_of(dir.path(), &rel).unwrap().is_some());
    }

    #[test]
    fn validates_names() {
        let (dir, store, rel) = setup();
        assert!(save(dir.path(), &store, &rel, " ", &[]).is_err());
        let dup = [
            var("a", "", false, SecretUpdate::Keep),
            var("a", "", false, SecretUpdate::Keep),
        ];
        assert!(save(dir.path(), &store, &rel, "Dev", &dup).is_err());
        assert!(
            save(
                dir.path(),
                &store,
                &rel,
                "Dev",
                &[var("{{x}}", "", false, SecretUpdate::Keep)]
            )
            .is_err()
        );
    }
}
