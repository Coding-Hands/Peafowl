//! Reading and saving `*.request.json` files (plan §8.2).
//!
//! The editor works with [`RequestDoc`]. On disk, JSON bodies are stored as
//! JSON values (so diffs are readable) and every field this version does not
//! edit is preserved byte-for-byte in meaning, including unknown fields from
//! newer versions.

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{to_pretty_json, write_atomic};
use crate::workspace::{COLLECTIONS_DIR, REQUEST_SUFFIX, SUPPORTED_FORMAT_VERSION};

/// Key order for request files. Unknown keys follow, in their existing order.
const CANONICAL_KEYS: &[&str] = &[
    "formatVersion",
    "id",
    "name",
    "order",
    "description",
    "method",
    "url",
    "headers",
    "authentication",
    "body",
    "settings",
];

// ---------------------------------------------------------------------------
// Editor model (IPC)
// ---------------------------------------------------------------------------

fn yes() -> bool {
    true
}
fn is_true(b: &bool) -> bool {
    *b
}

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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PartKind {
    #[default]
    Text,
    File,
}

impl PartKind {
    fn is_text(&self) -> bool {
        *self == PartKind::Text
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartField {
    #[serde(default)]
    pub key: String,
    /// Text value, or a local file path when `kind` is `file`.
    #[serde(default)]
    pub value: String,
    #[serde(rename = "type", default, skip_serializing_if = "PartKind::is_text")]
    pub kind: PartKind,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub enabled: bool,
}

/// Request body as the editor sees it. JSON is edited as text.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Body {
    #[default]
    None,
    Json {
        text: String,
    },
    Text {
        text: String,
    },
    Xml {
        text: String,
    },
    FormUrlEncoded {
        fields: Vec<KeyValue>,
    },
    Multipart {
        fields: Vec<MultipartField>,
    },
    Binary {
        file: Option<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSettings {
    /// 0 disables the timeout. `None` uses the app default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_redirects: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_tls: Option<bool>,
}

impl RequestSettings {
    fn is_default(&self) -> bool {
        *self == RequestSettings::default()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestDoc {
    /// Read-only in M2; generated on first save if missing.
    pub id: Option<String>,
    pub name: String,
    pub method: String,
    pub url: String,
    pub headers: Vec<KeyValue>,
    pub body: Body,
    pub settings: RequestSettings,
}

// ---------------------------------------------------------------------------
// On-disk body representation
// ---------------------------------------------------------------------------

/// Converts the on-disk `body` value to the editor model.
fn body_from_disk(value: Option<&Value>) -> AppResult<Body> {
    let Some(value) = value else {
        return Ok(Body::None);
    };
    let obj = value
        .as_object()
        .ok_or_else(|| AppError::InvalidInput("`body` must be an object.".into()))?;
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("none");
    let content = obj.get("content");
    let text = |c: Option<&Value>| match c {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    let list = |c: Option<&Value>| -> AppResult<Value> {
        Ok(c.cloned().unwrap_or_else(|| Value::Array(vec![])))
    };
    let parse_err = |e: serde_json::Error| AppError::InvalidInput(format!("Invalid body: {e}"));

    Ok(match kind {
        "none" => Body::None,
        // A JSON body is stored as a JSON value; a string means the text was
        // not valid JSON when saved and is kept as typed.
        "json" => Body::Json {
            text: match content {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => s.clone(),
                Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
            },
        },
        "text" => Body::Text {
            text: text(content),
        },
        "xml" => Body::Xml {
            text: text(content),
        },
        "formUrlEncoded" => Body::FormUrlEncoded {
            fields: serde_json::from_value(list(content)?).map_err(parse_err)?,
        },
        "multipart" => Body::Multipart {
            fields: serde_json::from_value(list(content)?).map_err(parse_err)?,
        },
        "binary" => Body::Binary {
            file: obj.get("file").and_then(Value::as_str).map(str::to_string),
        },
        other => {
            return Err(AppError::InvalidInput(format!(
                "Body type \"{other}\" is not supported by this version, so the request can't be edited here."
            )));
        }
    })
}

/// Converts the editor body to its on-disk value, or `None` to omit `body`.
fn body_to_disk(body: &Body) -> AppResult<Option<Value>> {
    let make = |kind: &str, key: &str, content: Value| {
        let mut m = Map::new();
        m.insert("type".into(), Value::String(kind.into()));
        m.insert(key.into(), content);
        Some(Value::Object(m))
    };
    Ok(match body {
        Body::None => None,
        Body::Json { text } => make("json", "content", json_body_content(text)),
        Body::Text { text } => make("text", "content", Value::String(text.clone())),
        Body::Xml { text } => make("xml", "content", Value::String(text.clone())),
        Body::FormUrlEncoded { fields } => make("formUrlEncoded", "content", to_json(fields)?),
        Body::Multipart { fields } => make("multipart", "content", to_json(fields)?),
        Body::Binary { file } => make(
            "binary",
            "file",
            file.clone().map(Value::String).unwrap_or(Value::Null),
        ),
    })
}

/// Stores a JSON body as a JSON value when that is lossless, otherwise as the
/// original text. Parsing can change a body: large integers and long decimals
/// are rounded to f64, `\u` escapes are normalized and duplicate keys are
/// merged. So the parsed value is used only if it re-serializes to exactly
/// the same tokens as the text.
fn json_body_content(text: &str) -> Value {
    if text.trim().is_empty() {
        return Value::Null;
    }
    match serde_json::from_str::<Value>(text) {
        Ok(value) if serde_json::to_string(&value).ok().as_deref() == Some(&minify_json(text)) => {
            value
        }
        _ => Value::String(text.to_string()),
    }
}

/// Removes insignificant whitespace (outside strings) from JSON text.
fn minify_json(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut escaped = false;
    for c in text.chars() {
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if !c.is_whitespace() {
            out.push(c);
        }
    }
    out
}

fn to_json<T: Serialize>(value: &T) -> AppResult<Value> {
    serde_json::to_value(value).map_err(|e| AppError::InvalidInput(e.to_string()))
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/// Resolves a workspace-relative request path, refusing anything that could
/// escape the workspace's `collections/` folder.
pub fn resolve_request_path(workspace: &Path, rel: &str) -> AppResult<PathBuf> {
    let rel_path = Path::new(rel);
    let invalid =
        || AppError::InvalidInput(format!("Not a request path inside this workspace: {rel}"));
    if rel_path.is_absolute()
        || !rel.ends_with(REQUEST_SUFFIX)
        || rel_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        || rel_path.components().next() != Some(Component::Normal(COLLECTIONS_DIR.as_ref()))
    {
        return Err(invalid());
    }
    let full = workspace.join(rel_path);
    // Defence in depth against symlinks/junctions pointing outside.
    let root = fs::canonicalize(workspace.join(COLLECTIONS_DIR))?;
    let real = fs::canonicalize(&full)?;
    if !real.starts_with(&root) {
        return Err(invalid());
    }
    Ok(full)
}

// ---------------------------------------------------------------------------
// Read / save
// ---------------------------------------------------------------------------

fn read_object(path: &Path) -> AppResult<Map<String, Value>> {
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

fn check_version(map: &Map<String, Value>) -> AppResult<()> {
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

fn str_field(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key).and_then(Value::as_str).map(str::to_string)
}

pub fn read(workspace: &Path, rel: &str) -> AppResult<RequestDoc> {
    let path = resolve_request_path(workspace, rel)?;
    let map = read_object(&path)?;
    check_version(&map)?;

    let headers = match map.get("headers") {
        None | Some(Value::Null) => vec![],
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| AppError::InvalidInput(format!("Invalid headers: {e}")))?,
    };
    let settings = match map.get("settings") {
        None | Some(Value::Null) => RequestSettings::default(),
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| AppError::InvalidInput(format!("Invalid settings: {e}")))?,
    };
    let stem = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_suffix(REQUEST_SUFFIX))
        .unwrap_or("Request")
        .to_string();

    Ok(RequestDoc {
        id: str_field(&map, "id"),
        name: str_field(&map, "name")
            .filter(|n| !n.trim().is_empty())
            .unwrap_or(stem),
        method: str_field(&map, "method")
            .map(|m| m.to_ascii_uppercase())
            .unwrap_or_else(|| "GET".into()),
        url: str_field(&map, "url").unwrap_or_default(),
        headers,
        body: body_from_disk(map.get("body"))?,
        settings,
    })
}

/// Saves the editable fields of `doc` into an existing request file. Fields
/// this version doesn't edit (description, order, authentication, unknown
/// keys) are kept. Returns the document as saved (with an ID if one was
/// generated).
pub fn save(workspace: &Path, rel: &str, doc: &RequestDoc) -> AppResult<RequestDoc> {
    let path = resolve_request_path(workspace, rel)?;
    let existing = read_object(&path)?;
    check_version(&existing)?;
    validate(doc)?;

    let mut owned: Map<String, Value> = Map::new();
    owned.insert(
        "formatVersion".into(),
        existing
            .get("formatVersion")
            .cloned()
            .unwrap_or(Value::from(SUPPORTED_FORMAT_VERSION)),
    );
    let id = existing
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::now_v7().to_string());
    owned.insert("id".into(), Value::String(id.clone()));
    owned.insert("name".into(), Value::String(doc.name.trim().to_string()));
    owned.insert(
        "method".into(),
        Value::String(doc.method.trim().to_ascii_uppercase()),
    );
    owned.insert("url".into(), Value::String(doc.url.clone()));
    let mut remove: Vec<&str> = vec![];
    if doc.headers.is_empty() {
        remove.push("headers");
    } else {
        owned.insert("headers".into(), to_json(&doc.headers)?);
    }
    match body_to_disk(&doc.body)? {
        Some(v) => {
            owned.insert("body".into(), v);
        }
        None => remove.push("body"),
    }
    if doc.settings.is_default() {
        remove.push("settings");
    } else {
        owned.insert("settings".into(), to_json(&doc.settings)?);
    }

    // Canonical keys first (owned value if we set it, else the existing one),
    // then unknown keys in their original order.
    let mut out = Map::new();
    for key in CANONICAL_KEYS {
        if remove.contains(key) {
            continue;
        }
        if let Some(v) = owned.get(*key).or_else(|| existing.get(*key)) {
            out.insert((*key).to_string(), v.clone());
        }
    }
    for (key, value) in &existing {
        if !CANONICAL_KEYS.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }

    write_atomic(&path, &to_pretty_json(&Value::Object(out))?)?;
    read(workspace, rel)
}

fn validate(doc: &RequestDoc) -> AppResult<()> {
    if doc.name.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Request name cannot be empty.".into(),
        ));
    }
    let method = doc.method.trim();
    if method.is_empty()
        || !method
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
    {
        return Err(AppError::InvalidInput(format!(
            "\"{method}\" is not a valid HTTP method."
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(contents: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let rel = "collections/Orders/Create.request.json".to_string();
        let path = dir.path().join(&rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, contents).unwrap();
        (dir, rel)
    }

    const SAMPLE: &str = r#"{
  "formatVersion": 1,
  "id": "r1",
  "name": "Create Order",
  "order": 2000,
  "description": "Creates an order",
  "method": "post",
  "url": "{{base_url}}/api/orders",
  "headers": [{ "key": "Content-Type", "value": "application/json" }, { "key": "X-Off", "value": "1", "enabled": false }],
  "authentication": { "type": "bearer", "token": "{{access_token}}" },
  "body": { "type": "json", "content": { "customer_id": 123 } },
  "x-future": { "keep": true }
}"#;

    #[test]
    fn reads_editor_model() {
        let (dir, rel) = setup(SAMPLE);
        let doc = read(dir.path(), &rel).unwrap();
        assert_eq!(doc.method, "POST");
        assert_eq!(doc.headers.len(), 2);
        assert!(!doc.headers[1].enabled);
        assert_eq!(
            doc.body,
            Body::Json {
                text: "{\n  \"customer_id\": 123\n}".into()
            }
        );
    }

    #[test]
    fn save_preserves_unedited_and_unknown_fields_in_order() {
        let (dir, rel) = setup(SAMPLE);
        let mut doc = read(dir.path(), &rel).unwrap();
        doc.url = "https://example.com/orders".into();
        doc.headers.truncate(1);
        doc.body = Body::Json {
            text: "{ \"customer_id\": 456 }".into(),
        };
        save(dir.path(), &rel, &doc).unwrap();

        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["order"], 2000);
        assert_eq!(v["description"], "Creates an order");
        assert_eq!(v["authentication"]["type"], "bearer");
        assert_eq!(v["x-future"]["keep"], true);
        assert_eq!(v["body"]["content"]["customer_id"], 456);
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            keys,
            [
                "formatVersion",
                "id",
                "name",
                "order",
                "description",
                "method",
                "url",
                "headers",
                "authentication",
                "body",
                "x-future"
            ]
        );
        assert!(text.ends_with("}\n"));
    }

    #[test]
    fn save_is_idempotent() {
        let (dir, rel) = setup(SAMPLE);
        let doc = read(dir.path(), &rel).unwrap();
        save(dir.path(), &rel, &doc).unwrap();
        let first = fs::read_to_string(dir.path().join(&rel)).unwrap();
        save(dir.path(), &rel, &read(dir.path(), &rel).unwrap()).unwrap();
        assert_eq!(first, fs::read_to_string(dir.path().join(&rel)).unwrap());
    }

    #[test]
    fn invalid_json_body_is_kept_as_text() {
        let (dir, rel) = setup(r#"{ "id": "r", "name": "x", "method": "POST", "url": "" }"#);
        let mut doc = read(dir.path(), &rel).unwrap();
        doc.body = Body::Json {
            text: "{ not json yet".into(),
        };
        let saved = save(dir.path(), &rel, &doc).unwrap();
        assert_eq!(saved.body, doc.body);
    }

    #[test]
    fn json_bodies_are_never_altered() {
        let (dir, rel) = setup(r#"{ "id": "r", "name": "x", "method": "POST", "url": "" }"#);
        for text in [
            r#"{ "id": 12345678901234567890123 }"#,
            r#"{ "price": 0.1000000000000000055511151231257827 }"#,
            r#"{ "name": "café" }"#,
            r#"{ "a": 1, "a": 2 }"#,
            r#"{ "e": -3e2 }"#,
            "{\n  \"nested\": { \"list\": [1, 2.5, -3, true, null] },\n  \"s\": \"x \\\" y\"\n}",
        ] {
            let mut doc = read(dir.path(), &rel).unwrap();
            doc.body = Body::Json { text: text.into() };
            let saved = save(dir.path(), &rel, &doc).unwrap();
            let Body::Json { text: back } = saved.body else {
                panic!()
            };
            assert_eq!(minify_json(&back), minify_json(text), "{text}");
        }
        // Lossless bodies are stored as structured JSON for readable diffs.
        let v: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert!(v["body"]["content"].is_object());
    }

    #[test]
    fn empty_sections_are_omitted_and_id_generated() {
        let (dir, rel) = setup(
            r#"{ "name": "x", "method": "GET", "url": "", "headers": [{ "key": "a", "value": "b" }] }"#,
        );
        let mut doc = read(dir.path(), &rel).unwrap();
        doc.headers.clear();
        let saved = save(dir.path(), &rel, &doc).unwrap();
        assert!(saved.id.is_some());
        let v: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert!(v.get("headers").is_none());
        assert!(v.get("body").is_none());
        assert!(v.get("settings").is_none());
        assert_eq!(v["formatVersion"], 1);
    }

    #[test]
    fn all_body_types_round_trip() {
        let (dir, rel) = setup(r#"{ "id": "r", "name": "x", "method": "POST", "url": "" }"#);
        let bodies = [
            Body::None,
            Body::Text { text: "hi".into() },
            Body::Xml {
                text: "<a/>".into(),
            },
            Body::FormUrlEncoded {
                fields: vec![KeyValue {
                    key: "a".into(),
                    value: "1".into(),
                    enabled: false,
                }],
            },
            Body::Multipart {
                fields: vec![MultipartField {
                    key: "f".into(),
                    value: "C:/tmp/x.png".into(),
                    kind: PartKind::File,
                    enabled: true,
                }],
            },
            Body::Binary {
                file: Some("data.bin".into()),
            },
        ];
        for body in bodies {
            let mut doc = read(dir.path(), &rel).unwrap();
            doc.body = body.clone();
            doc.settings = RequestSettings {
                timeout_ms: Some(0),
                follow_redirects: Some(false),
                verify_tls: None,
            };
            let saved = save(dir.path(), &rel, &doc).unwrap();
            assert_eq!(saved.body, body);
            assert_eq!(saved.settings, doc.settings);
        }
    }

    #[test]
    fn rejects_paths_outside_collections() {
        let (dir, _) = setup(SAMPLE);
        fs::write(dir.path().join("api-client.json"), "{}").unwrap();
        for bad in [
            "../x.request.json",
            "collections/../api-client.json",
            "collections/Orders/../../secret.request.json",
            "api-client.json",
            "environments/dev.request.json",
            "collections/Orders/Create.json",
        ] {
            assert!(
                matches!(read(dir.path(), bad), Err(AppError::InvalidInput(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn refuses_newer_format_and_unknown_body() {
        let (dir, rel) = setup(r#"{ "formatVersion": 9, "name": "x" }"#);
        assert!(matches!(
            read(dir.path(), &rel),
            Err(AppError::UnsupportedFormatVersion { .. })
        ));
        let (dir, rel) = setup(r#"{ "name": "x", "body": { "type": "graphql" } }"#);
        assert!(matches!(
            read(dir.path(), &rel),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn validates_method_and_name() {
        let (dir, rel) = setup(SAMPLE);
        let mut doc = read(dir.path(), &rel).unwrap();
        doc.method = "GET X".into();
        assert!(save(dir.path(), &rel, &doc).is_err());
        doc.method = "PROPFIND".into();
        doc.name = " ".into();
        assert!(save(dir.path(), &rel, &doc).is_err());
    }
}
