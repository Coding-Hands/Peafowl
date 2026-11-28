use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::rawjson;

/// Serializes `value` as pretty JSON with a trailing newline.
///
/// Field order follows the struct definition, so output is deterministic and
/// diffs cleanly in Git (plan §8).
pub fn to_pretty_json<T: Serialize>(value: &T) -> AppResult<String> {
    let mut out = serde_json::to_string_pretty(value).map_err(|source| AppError::Json {
        path: "<memory>".into(),
        source,
    })?;
    out.push('\n');
    Ok(out)
}

/// Writes `contents` to `path` atomically: write a sibling temp file, flush it,
/// then rename over the target. A crash mid-write leaves the old file intact.
pub fn write_atomic(path: &Path, contents: &str) -> AppResult<()> {
    let dir = path.parent().ok_or_else(|| {
        AppError::InvalidInput(format!("No parent directory for {}", path.display()))
    })?;
    fs::create_dir_all(dir)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::InvalidInput(format!("Invalid file name: {}", path.display())))?;
    let tmp = dir.join(format!(".{file_name}.tmp"));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(contents.as_bytes())?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> AppResult<T> {
    let text = fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|source| AppError::Json {
        path: path.display().to_string(),
        source,
    })
}

/// Reads a file that must contain a JSON object.
pub fn read_object(path: &Path) -> AppResult<Map<String, Value>> {
    let text = fs::read_to_string(path)?;
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(AppError::InvalidInput(format!(
            "{} must contain a JSON object.",
            path.display()
        ))),
        Err(source) => Err(AppError::Json {
            path: path.display().to_string(),
            source,
        }),
    }
}

/// Like [`read_object`], but a missing file yields an empty object.
pub fn read_object_or_empty(path: &Path) -> AppResult<Map<String, Value>> {
    if path.exists() {
        read_object(path)
    } else {
        Ok(Map::new())
    }
}

/// Writes a JSON object that merges fields this version owns into an existing
/// file's fields.
///
/// - Keys in `owned` replace existing values; keys in `remove` are dropped.
/// - Keys listed in `canonical` come first, in that order (owned value if set,
///   otherwise the existing one), so files written by different people have
///   the same key order and diffs stay small.
/// - Any other existing keys (including ones from newer versions) follow in
///   their original order.
/// - Existing values are written back from the file's own text, so numbers
///   and escapes the app doesn't edit never change.
pub fn write_merged(
    path: &Path,
    existing: &Map<String, Value>,
    owned: Map<String, Value>,
    remove: &[&str],
    canonical: &[&str],
) -> AppResult<()> {
    write_merged_raw(path, existing, owned, HashMap::new(), remove, canonical)
}

/// Like [`write_merged`], with some owned values given as JSON text
/// (`owned_raw` wins over `owned`), for values that must be written exactly.
pub fn write_merged_raw(
    path: &Path,
    existing: &Map<String, Value>,
    owned: Map<String, Value>,
    owned_raw: HashMap<String, String>,
    remove: &[&str],
    canonical: &[&str],
) -> AppResult<()> {
    let existing_raw = read_raw_fields(path);
    let mut keys: Vec<String> = vec![];
    let has = |key: &str| {
        owned_raw.contains_key(key) || owned.contains_key(key) || existing.contains_key(key)
    };
    for key in canonical {
        if !remove.contains(key) && has(key) {
            keys.push((*key).to_string());
        }
    }
    for key in owned_raw.keys().chain(owned.keys()).chain(existing.keys()) {
        if !canonical.contains(&key.as_str())
            && !remove.contains(&key.as_str())
            && !keys.contains(key)
        {
            keys.push(key.clone());
        }
    }
    let mut entries = vec![];
    for key in keys {
        let text = if let Some(raw) = owned_raw.get(&key) {
            rawjson::pretty(raw)
        } else if let Some(v) = owned.get(&key) {
            pretty_value(v)?
        } else if let Some(raw) = existing_raw.as_ref().and_then(|r| r.get(&key)) {
            rawjson::pretty(raw.get())
        } else {
            pretty_value(&existing[&key])?
        };
        // Nested lines are indented one level under the key.
        entries.push(format!(
            "  {}: {}",
            Value::String(key),
            text.replace('\n', "\n  ")
        ));
    }
    let body = if entries.is_empty() {
        "{}\n".to_string()
    } else {
        format!("{{\n{}\n}}\n", entries.join(",\n"))
    };
    write_atomic(path, &body)
}

fn pretty_value(v: &Value) -> AppResult<String> {
    serde_json::to_string_pretty(v).map_err(|source| AppError::Json {
        path: "<memory>".into(),
        source,
    })
}

/// The top-level entries of a JSON object file with each value's exact text,
/// or `None` if the file is missing or isn't a JSON object.
pub fn read_raw_fields(path: &Path) -> Option<rawjson::RawEntries> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn to_json<T: Serialize>(value: &T) -> AppResult<Value> {
    serde_json::to_value(value).map_err(|e| AppError::InvalidInput(e.to_string()))
}

/// Windows device names that cannot be used as file names on any extension.
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
const MAX_FILE_STEM: usize = 80;

/// Turns a display name into a file or folder name that is valid on Windows,
/// macOS and Linux. The display name itself is stored inside the file, so
/// this only needs to be safe and readable, not reversible.
pub fn file_stem_for(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if c.is_control() || "<>:\"/\\|?*".contains(c) {
            out.push('-');
        } else {
            out.push(c);
        }
    }
    // Collapse whitespace and strip trailing dots/spaces (invalid on Windows).
    let mut out: String = out.split_whitespace().collect::<Vec<_>>().join(" ");
    while out.ends_with('.') || out.ends_with(' ') {
        out.pop();
    }
    while out.starts_with('.') {
        out.remove(0);
    }
    if out.chars().count() > MAX_FILE_STEM {
        out = out
            .chars()
            .take(MAX_FILE_STEM)
            .collect::<String>()
            .trim_end()
            .to_string();
    }
    if out.is_empty() {
        out = "Untitled".into();
    }
    let upper = out.to_ascii_uppercase();
    if RESERVED_NAMES.contains(&upper.as_str()) {
        out.push('_');
    }
    out
}

/// Returns `dir/<stem><suffix>`, or `dir/<stem> 2<suffix>`, `… 3`, … for the
/// first name not already taken. Comparison ignores case, since Windows and
/// macOS file systems usually do. `ignore` is a path that may keep its name
/// (the item being renamed).
pub fn unique_child(
    dir: &Path,
    stem: &str,
    suffix: &str,
    ignore: Option<&Path>,
) -> AppResult<PathBuf> {
    let taken: Vec<String> = match fs::read_dir(dir) {
        Ok(entries) => entries
            .filter_map(|e| e.ok())
            .filter(|e| ignore.is_none_or(|i| e.path() != i))
            .map(|e| e.file_name().to_string_lossy().to_lowercase())
            .collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.into()),
    };
    for n in 1.. {
        let candidate = if n == 1 {
            format!("{stem}{suffix}")
        } else {
            format!("{stem} {n}{suffix}")
        };
        if !taken.contains(&candidate.to_lowercase()) {
            return Ok(dir.join(candidate));
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_stems_are_portable() {
        assert_eq!(file_stem_for("Create Order"), "Create Order");
        assert_eq!(file_stem_for("  a/b\\c:d*?  "), "a-b-c-d--");
        assert_eq!(file_stem_for("trailing dots..."), "trailing dots");
        assert_eq!(file_stem_for(".hidden"), "hidden");
        assert_eq!(file_stem_for("con"), "con_");
        assert_eq!(file_stem_for("   "), "Untitled");
        assert_eq!(file_stem_for(&"x".repeat(200)).len(), MAX_FILE_STEM);
        assert_eq!(file_stem_for("tab\there"), "tab-here");
    }

    #[test]
    fn unique_child_avoids_case_insensitive_collisions() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Get.request.json"), "{}").unwrap();
        fs::write(dir.path().join("get 2.request.json"), "{}").unwrap();
        let p = unique_child(dir.path(), "GET", ".request.json", None).unwrap();
        assert_eq!(p.file_name().unwrap(), "GET 3.request.json");
        let keep = dir.path().join("Get.request.json");
        let p = unique_child(dir.path(), "Get", ".request.json", Some(&keep)).unwrap();
        assert_eq!(p, keep);
    }

    #[test]
    fn write_merged_orders_and_preserves() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.json");
        let existing: Map<String, Value> =
            serde_json::from_str(r#"{ "zeta": 1, "name": "old", "drop": true, "id": "a" }"#)
                .unwrap();
        let mut owned = Map::new();
        owned.insert("name".into(), Value::String("new".into()));
        owned.insert("extra".into(), Value::Bool(true));
        write_merged(&path, &existing, owned, &["drop"], &["id", "name"]).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let v: Map<String, Value> = serde_json::from_str(&text).unwrap();
        assert_eq!(
            v.keys().collect::<Vec<_>>(),
            ["id", "name", "extra", "zeta"]
        );
        assert_eq!(v["name"], "new");
    }
}
