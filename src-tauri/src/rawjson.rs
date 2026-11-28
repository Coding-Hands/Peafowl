//! Lossless JSON text helpers for workspace files.
//!
//! `serde_json::Value` rounds numbers that don't fit `i64`/`u64`/`f64`
//! exactly (large IDs, long decimals) and normalizes escapes. Workspace files
//! are shared through Git, so anything the app doesn't edit must be written
//! back exactly as it was. These helpers work on JSON *text*: they re-indent
//! it without parsing numbers or strings, and merge keys from an existing
//! file's text into newly written objects.

use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::Value;
use serde_json::value::RawValue;

/// Re-indents valid JSON text exactly like `serde_json::to_string_pretty`
/// (two spaces, `": "`), copying strings, numbers and literals verbatim.
pub fn pretty(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 4);
    let mut depth = 0usize;
    let mut chars = text.trim().chars().peekable();
    let newline = |out: &mut String, depth: usize| {
        out.push('\n');
        for _ in 0..depth {
            out.push_str("  ");
        }
    };
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                out.push('"');
                let mut escaped = false;
                for s in chars.by_ref() {
                    out.push(s);
                    if escaped {
                        escaped = false;
                    } else if s == '\\' {
                        escaped = true;
                    } else if s == '"' {
                        break;
                    }
                }
            }
            '{' | '[' => {
                let close = if c == '{' { '}' } else { ']' };
                while chars.peek().is_some_and(|n| n.is_whitespace()) {
                    chars.next();
                }
                if chars.peek() == Some(&close) {
                    chars.next();
                    out.push(c);
                    out.push(close);
                } else {
                    out.push(c);
                    depth += 1;
                    newline(&mut out, depth);
                }
            }
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                newline(&mut out, depth);
                out.push(c);
            }
            ',' => {
                out.push(',');
                newline(&mut out, depth);
            }
            ':' => out.push_str(": "),
            c if c.is_whitespace() => {}
            c => out.push(c),
        }
    }
    out
}

/// The entries of a JSON object, in file order, with each value's exact text.
pub struct RawEntries(pub Vec<(String, Box<RawValue>)>);

impl<'de> Deserialize<'de> for RawEntries {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RawEntries;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<RawEntries, A::Error> {
                let mut out = vec![];
                while let Some(entry) = map.next_entry::<String, Box<RawValue>>()? {
                    out.push(entry);
                }
                Ok(RawEntries(out))
            }
        }
        d.deserialize_map(V)
    }
}

impl RawEntries {
    pub fn get(&self, key: &str) -> Option<&RawValue> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| &**v)
    }
}

/// Parses an object's entries; `None` if `raw` isn't an object.
pub fn entries(raw: &RawValue) -> Option<RawEntries> {
    serde_json::from_str(raw.get()).ok()
}

/// Parses an array's items; `None` if `raw` isn't an array.
pub fn items(raw: &RawValue) -> Option<Vec<Box<RawValue>>> {
    serde_json::from_str(raw.get()).ok()
}

/// A string value of `raw`, if it is a JSON string.
pub fn as_str(raw: &RawValue) -> Option<String> {
    serde_json::from_str(raw.get()).ok()
}

/// Compact JSON text for a list of `(key, value text)` entries.
pub fn object(entries: &[(String, String)]) -> String {
    let parts: Vec<String> = entries
        .iter()
        .map(|(k, v)| format!("{}:{v}", Value::String(k.clone())))
        .collect();
    format!("{{{}}}", parts.join(","))
}

/// The entries of an object `Value` as `(key, value text)`.
pub fn value_entries(value: &Value) -> Vec<(String, String)> {
    value
        .as_object()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.to_string())).collect())
        .unwrap_or_default()
}

/// `new` entries followed by entries of `existing` that this version doesn't
/// know (`known`) and that `new` doesn't set, so fields written by newer
/// versions or other tools survive a save.
pub fn merge_unknown(
    mut new: Vec<(String, String)>,
    existing: Option<&RawValue>,
    known: &[&str],
) -> String {
    if let Some(old) = existing.and_then(entries) {
        for (k, v) in old.0 {
            if !known.contains(&k.as_str()) && !new.iter().any(|(n, _)| *n == k) {
                new.push((k, v.get().to_string()));
            }
        }
    }
    object(&new)
}

/// Like [`merge_unknown`], but only if the existing object has the same
/// `type` (unknown fields of a different auth or body type don't apply).
pub fn merge_unknown_same_type(
    new: Vec<(String, String)>,
    existing: Option<&RawValue>,
    known: &[&str],
) -> String {
    let new_type = new
        .iter()
        .find(|(k, _)| k == "type")
        .map(|(_, v)| v.clone());
    let old_type = existing
        .and_then(entries)
        .and_then(|e| e.get("type").map(|t| t.get().to_string()));
    if new_type.is_some() && new_type == old_type {
        merge_unknown(new, existing, known)
    } else {
        object(&new)
    }
}

/// A JSON array of objects (`new`), each keeping the unknown fields of the
/// existing item with the same `match_key` value (first unused match).
pub fn merge_list(
    new: &[Vec<(String, String)>],
    existing: Option<&RawValue>,
    match_key: &str,
    known: &[&str],
) -> String {
    let mut old: Vec<Option<Box<RawValue>>> = existing
        .and_then(items)
        .unwrap_or_default()
        .into_iter()
        .map(Some)
        .collect();
    let key_of =
        |raw: &RawValue| entries(raw).and_then(|e| e.get(match_key).map(|v| v.get().to_string()));
    let parts: Vec<String> = new
        .iter()
        .map(|item| {
            let id = item
                .iter()
                .find(|(k, _)| k == match_key)
                .map(|(_, v)| v.clone());
            let found = id.and_then(|id| {
                old.iter_mut()
                    .find(|o| o.as_deref().and_then(key_of).as_ref() == Some(&id))
                    .and_then(Option::take)
            });
            merge_unknown(item.clone(), found.as_deref(), known)
        })
        .collect();
    format!("[{}]", parts.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pretty_matches_serde_formatting() {
        for v in [
            json!({}),
            json!([]),
            json!({ "a": [], "b": {}, "c": [1, { "d": null }], "e": "x \" , : { [" }),
            json!({ "name": "café ✓", "nested": { "list": [true, false, -1.5, 2] } }),
            json!([[], [[]], {"k": [{}]}]),
            json!("plain"),
            json!(42),
        ] {
            assert_eq!(
                pretty(&v.to_string()),
                serde_json::to_string_pretty(&v).unwrap()
            );
        }
    }

    #[test]
    fn pretty_keeps_numbers_and_escapes_exactly() {
        let text = "{\"id\":12345678901234567890123,\"p\":0.10000000000000000555,\"s\":\"\\u00e9\\/\",\"e\":1E2}";
        assert_eq!(
            pretty(text),
            "{\n  \"id\": 12345678901234567890123,\n  \"p\": 0.10000000000000000555,\n  \"s\": \"\\u00e9\\/\",\n  \"e\": 1E2\n}"
        );
    }

    #[test]
    fn merges_unknown_fields() {
        let old =
            RawValue::from_string(r#"{"key":"A","value":"1","x-note":{"n":1.50}}"#.into()).unwrap();
        let merged = merge_unknown(
            vec![
                ("key".into(), "\"A\"".into()),
                ("value".into(), "\"2\"".into()),
            ],
            Some(&old),
            &["key", "value", "enabled"],
        );
        assert_eq!(merged, r#"{"key":"A","value":"2","x-note":{"n":1.50}}"#);
    }

    #[test]
    fn list_items_match_by_key() {
        let old = RawValue::from_string(
            r#"[{"key":"A","value":"1","x":1},{"key":"B","value":"2","y":2}]"#.into(),
        )
        .unwrap();
        let item = |k: &str| {
            vec![
                ("key".to_string(), format!("\"{k}\"")),
                ("value".to_string(), "\"v\"".to_string()),
            ]
        };
        let merged = merge_list(
            &[item("B"), item("C"), item("A")],
            Some(&old),
            "key",
            &["key", "value"],
        );
        assert_eq!(
            merged,
            r#"[{"key":"B","value":"v","y":2},{"key":"C","value":"v"},{"key":"A","value":"v","x":1}]"#
        );
    }

    #[test]
    fn same_type_only() {
        let old = RawValue::from_string(r#"{"type":"bearer","token":"t","x":1}"#.into()).unwrap();
        let keep = merge_unknown_same_type(
            vec![("type".into(), "\"bearer\"".into())],
            Some(&old),
            &["type", "token"],
        );
        assert_eq!(keep, r#"{"type":"bearer","x":1}"#);
        let drop = merge_unknown_same_type(
            vec![("type".into(), "\"basic\"".into())],
            Some(&old),
            &["type"],
        );
        assert_eq!(drop, r#"{"type":"basic"}"#);
    }
}
