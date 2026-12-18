//! Types shared by requests, folders, collections, environments and the
//! workspace manifest.

use std::collections::HashMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::rawjson::{self, RawEntries};

/// Keys this version writes for headers and form fields.
pub const KEY_VALUE_KEYS: &[&str] = &["key", "value", "enabled"];
/// Keys this version writes for disabled query parameters.
pub const DISABLED_PARAM_KEYS: &[&str] = &["key", "value", "index"];
/// Keys this version writes for variables.
pub const VARIABLE_KEYS: &[&str] = &["name", "value", "enabled"];
/// Keys this version writes for `authentication`, across all auth types.
pub const AUTH_KEYS: &[&str] = &[
    "type",
    "username",
    "password",
    "token",
    "prefix",
    "key",
    "value",
    "in",
    "grantType",
    "authUrl",
    "tokenUrl",
    "clientId",
    "clientSecret",
    "scope",
    "audience",
    "usePkce",
    "redirectUri",
    "clientAuth",
    "tokenPrefix",
];

/// Writes `headers`, `disabledParams`, `variables` and `authentication` from
/// `owned` as JSON text that keeps the unknown keys of the existing file's
/// items: headers and parameters matched by key, variables by name, and auth
/// only if its type is unchanged.
pub fn keep_nested_unknown(
    owned: &Map<String, Value>,
    raw: Option<&RawEntries>,
    owned_raw: &mut HashMap<String, String>,
) {
    let existing = |key: &str| raw.and_then(|r| r.get(key));
    let items = |v: &Value| -> Vec<Vec<(String, String)>> {
        v.as_array()
            .map(|a| a.iter().map(rawjson::value_entries).collect())
            .unwrap_or_default()
    };
    if let Some(v) = owned.get("headers") {
        owned_raw.insert(
            "headers".into(),
            rawjson::merge_list(&items(v), existing("headers"), "key", KEY_VALUE_KEYS),
        );
    }
    if let Some(v) = owned.get("disabledParams") {
        owned_raw.insert(
            "disabledParams".into(),
            rawjson::merge_list(
                &items(v),
                existing("disabledParams"),
                "key",
                DISABLED_PARAM_KEYS,
            ),
        );
    }
    if let Some(v) = owned.get("variables") {
        owned_raw.insert(
            "variables".into(),
            rawjson::merge_list(&items(v), existing("variables"), "name", VARIABLE_KEYS),
        );
    }
    if let Some(v) = owned.get("authentication") {
        owned_raw.insert(
            "authentication".into(),
            rawjson::merge_unknown_same_type(
                rawjson::value_entries(v),
                existing("authentication"),
                AUTH_KEYS,
            ),
        );
    }
}

pub fn yes() -> bool {
    true
}
pub fn is_true(b: &bool) -> bool {
    *b
}

/// A header or form field. `enabled` is omitted on disk when true.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub enabled: bool,
}

/// A query parameter that is switched off: kept with the request, but not part
/// of its URL, so it is never sent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisabledParam {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub value: String,
    /// Position among all of the request's parameters, enabled ones included.
    #[serde(default)]
    pub index: u32,
}

/// A variable defined at workspace, collection, folder or request level.
/// (Environment variables have extra fields; see `env.rs`.)
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Variable {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub value: String,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub enabled: bool,
}

/// Parses an optional list field, treating a missing or null field as empty.
pub fn list_field<T: DeserializeOwned>(map: &Map<String, Value>, key: &str) -> AppResult<Vec<T>> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(vec![]),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| AppError::InvalidInput(format!("Invalid `{key}`: {e}"))),
    }
}

pub fn str_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Sets `key` to `value`, or schedules it for removal when `value` is empty.
pub fn set_or_remove<'a>(
    owned: &mut Map<String, Value>,
    remove: &mut Vec<&'a str>,
    key: &'a str,
    value: Value,
) {
    let empty = match &value {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    };
    if empty {
        remove.push(key);
    } else {
        owned.insert(key.to_string(), value);
    }
}

/// Rejects names that would be ambiguous or unusable as `{{variables}}`.
pub fn validate_variable_names<'a>(names: impl Iterator<Item = &'a str>) -> AppResult<()> {
    let mut seen = std::collections::HashSet::new();
    for name in names {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput(
                "Variable names cannot be empty.".into(),
            ));
        }
        if trimmed.contains("{{")
            || trimmed.contains("}}")
            || trimmed.contains('{')
            || trimmed.contains('}')
        {
            return Err(AppError::InvalidInput(format!(
                "Variable name \"{trimmed}\" cannot contain braces."
            )));
        }
        if !seen.insert(trimmed.to_string()) {
            return Err(AppError::InvalidInput(format!(
                "Variable \"{trimmed}\" is defined more than once."
            )));
        }
    }
    Ok(())
}
