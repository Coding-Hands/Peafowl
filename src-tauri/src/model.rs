//! Types shared by requests, folders, collections, environments and the
//! workspace manifest.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};

pub fn yes() -> bool {
    true
}
pub fn is_true(b: &bool) -> bool {
    *b
}

/// A header, query or form field. `enabled` is omitted on disk when true.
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
