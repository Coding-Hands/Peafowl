//! Reading and saving `*.request.json` files (plan §8.2).
//!
//! The editor works with [`RequestDoc`]. On disk, JSON bodies are stored as
//! JSON values (so diffs are readable) and every field this version does not
//! edit is preserved byte-for-byte in meaning, including unknown fields from
//! newer versions.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{read_object, to_json, write_merged};
pub use crate::model::KeyValue;
use crate::model::{
    Variable, is_true, list_field, set_or_remove, str_field, validate_variable_names, yes,
};
pub use crate::paths::resolve_request_path;
use crate::workspace::{REQUEST_SUFFIX, SUPPORTED_FORMAT_VERSION};

/// Key order for request files. Unknown keys follow, in their existing order.
pub const REQUEST_KEYS: &[&str] = &[
    "formatVersion",
    "id",
    "name",
    "order",
    "description",
    "protocol",
    "method",
    "url",
    "headers",
    "authentication",
    "body",
    "examples",
    "variables",
    "scripts",
    "settings",
];

// ---------------------------------------------------------------------------
// Editor model (IPC)
// ---------------------------------------------------------------------------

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
    /// Sent as JSON `{ "query", "variables" }`.
    Graphql {
        #[serde(default)]
        query: String,
        /// JSON text; empty for none.
        #[serde(default)]
        variables: String,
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
    pub(crate) fn is_default(&self) -> bool {
        *self == RequestSettings::default()
    }
}

/// What a request opens: an HTTP request, or a WebSocket connection.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    #[default]
    Http,
    Websocket,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestDoc {
    /// Read-only; generated on first save if missing.
    pub id: Option<String>,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub protocol: Protocol,
    pub method: String,
    pub url: String,
    pub headers: Vec<KeyValue>,
    pub body: Body,
    /// Named example bodies (e.g. from an OpenAPI spec), selectable in the editor.
    pub examples: Vec<RequestExample>,
    pub auth: crate::auth::Auth,
    pub variables: Vec<Variable>,
    #[serde(default)]
    pub scripts: Scripts,
    pub settings: RequestSettings,
}

/// Pre-request and post-response scripts (plan §6.5).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scripts {
    #[serde(default)]
    pub pre_request: String,
    #[serde(default)]
    pub post_response: String,
}

impl Scripts {
    pub fn is_empty(&self) -> bool {
        self.pre_request.trim().is_empty() && self.post_response.trim().is_empty()
    }
}

/// On disk each script is an array of lines, so diffs show changed lines.
/// A plain string is accepted too.
fn scripts_from_disk(value: Option<&Value>) -> Scripts {
    let Some(Value::Object(m)) = value else {
        return Scripts::default();
    };
    let text = |key: &str| match m.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(lines)) => lines
            .iter()
            .map(|l| l.as_str().unwrap_or_default())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    Scripts {
        pre_request: text("preRequest"),
        post_response: text("postResponse"),
    }
}

/// Merges the scripts into the existing `scripts` object (keeping unknown keys).
pub(crate) fn scripts_to_disk(scripts: &Scripts, existing: Option<&Value>) -> Value {
    let mut m = match existing {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    for (key, code) in [
        ("preRequest", &scripts.pre_request),
        ("postResponse", &scripts.post_response),
    ] {
        let code = code.trim_end();
        if code.trim().is_empty() {
            m.remove(key);
        } else {
            let lines = code
                .split('\n')
                .map(|l| Value::String(l.trim_end_matches('\r').to_string()));
            m.insert(key.into(), Value::Array(lines.collect()));
        }
    }
    Value::Object(m)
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
        "graphql" => Body::Graphql {
            query: obj
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            variables: match obj.get("variables") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => s.clone(),
                Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
            },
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestExample {
    pub name: String,
    #[serde(default)]
    pub summary: String,
    pub body: Body,
}

/// Examples on disk: `[{ "name", "summary"?, "body": <body as on disk> }]`.
pub fn examples_to_disk(examples: &[RequestExample]) -> AppResult<Value> {
    let mut out = vec![];
    for ex in examples {
        let mut m = Map::new();
        m.insert("name".into(), Value::String(ex.name.clone()));
        if !ex.summary.is_empty() {
            m.insert("summary".into(), Value::String(ex.summary.clone()));
        }
        m.insert(
            "body".into(),
            body_to_disk(&ex.body)?.unwrap_or(Value::Null),
        );
        out.push(Value::Object(m));
    }
    Ok(Value::Array(out))
}

fn examples_from_disk(value: Option<&Value>) -> AppResult<Vec<RequestExample>> {
    let Some(Value::Array(items)) = value else {
        return Ok(vec![]);
    };
    items
        .iter()
        .filter_map(Value::as_object)
        .map(|m| {
            Ok(RequestExample {
                name: str_field(m, "name").unwrap_or_else(|| "Example".into()),
                summary: str_field(m, "summary").unwrap_or_default(),
                body: body_from_disk(m.get("body").filter(|b| !b.is_null()))?,
            })
        })
        .collect()
}

/// Converts the editor body to its on-disk value, or `None` to omit `body`.
pub fn body_to_disk(body: &Body) -> AppResult<Option<Value>> {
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
        Body::Graphql { query, variables } => {
            let mut m = Map::new();
            m.insert("type".into(), Value::String("graphql".into()));
            m.insert("query".into(), Value::String(query.clone()));
            let vars = json_body_content(variables);
            if !vars.is_null() {
                m.insert("variables".into(), vars);
            }
            Some(Value::Object(m))
        }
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

// ---------------------------------------------------------------------------
// Read / save
// ---------------------------------------------------------------------------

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

pub fn read(workspace: &Path, rel: &str) -> AppResult<RequestDoc> {
    let path = resolve_request_path(workspace, rel)?;
    let map = read_object(&path)?;
    check_version(&map)?;

    let headers = list_field(&map, "headers")?;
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
        description: str_field(&map, "description").unwrap_or_default(),
        protocol: match str_field(&map, "protocol").as_deref() {
            None | Some("http") => Protocol::Http,
            Some("websocket") => Protocol::Websocket,
            Some(other) => {
                return Err(AppError::InvalidInput(format!(
                    "Protocol \"{other}\" is not supported by this version, so the request can't be edited here."
                )));
            }
        },
        method: str_field(&map, "method")
            .map(|m| m.to_ascii_uppercase())
            .unwrap_or_else(|| "GET".into()),
        url: str_field(&map, "url").unwrap_or_default(),
        headers,
        body: body_from_disk(map.get("body"))?,
        examples: examples_from_disk(map.get("examples"))?,
        auth: crate::auth::from_disk(map.get("authentication"))?,
        variables: list_field(&map, "variables")?,
        scripts: scripts_from_disk(map.get("scripts")),
        settings,
    })
}

/// Saves the editable fields of `doc` into an existing request file. Fields
/// this version doesn't edit (order, authentication, unknown keys) are kept. Returns the document as saved (with an ID if one was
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
    if doc.protocol == Protocol::Websocket {
        owned.insert("protocol".into(), Value::String("websocket".into()));
    } else {
        remove.push("protocol");
    }
    set_or_remove(
        &mut owned,
        &mut remove,
        "description",
        Value::String(doc.description.trim_end().to_string()),
    );
    set_or_remove(&mut owned, &mut remove, "headers", to_json(&doc.headers)?);
    set_or_remove(
        &mut owned,
        &mut remove,
        "variables",
        to_json(&doc.variables)?,
    );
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

    set_or_remove(
        &mut owned,
        &mut remove,
        "examples",
        examples_to_disk(&doc.examples)?,
    );
    set_or_remove(
        &mut owned,
        &mut remove,
        "scripts",
        scripts_to_disk(&doc.scripts, existing.get("scripts")),
    );
    match crate::auth::to_disk(&doc.auth)? {
        Some(v) => {
            owned.insert("authentication".into(), v);
        }
        None => remove.push("authentication"),
    }
    write_merged(&path, &existing, owned, &remove, REQUEST_KEYS)?;
    read(workspace, rel)
}

fn validate(doc: &RequestDoc) -> AppResult<()> {
    if doc.name.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Request name cannot be empty.".into(),
        ));
    }
    let method = doc.method.trim();
    validate_variable_names(doc.variables.iter().map(|v| v.name.as_str()))?;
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
    use std::fs;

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
            Body::Graphql {
                query: "{ me { id } }".into(),
                variables: "{\n  \"a\": 1\n}".into(),
            },
            Body::Graphql {
                query: "{ me }".into(),
                variables: String::new(),
            },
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
                matches!(
                    read(dir.path(), bad),
                    Err(AppError::InvalidInput(_) | AppError::NotFound(_))
                ),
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
        let (dir, rel) = setup(r#"{ "name": "x", "body": { "type": "sparql" } }"#);
        assert!(matches!(
            read(dir.path(), &rel),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn scripts_are_stored_as_lines() {
        let (dir, rel) = setup(
            r#"{ "id": "r", "name": "x", "method": "GET", "url": "",
                 "scripts": { "preRequest": "a();", "x-future": 1 } }"#,
        );
        let mut doc = read(dir.path(), &rel).unwrap();
        assert_eq!(
            doc.scripts.pre_request, "a();",
            "a plain string is accepted"
        );
        doc.scripts.pre_request = String::new();
        doc.scripts.post_response = "test('a', () => {\r\n  b();\r\n});\n\n".into();
        let saved = save(dir.path(), &rel, &doc).unwrap();
        assert_eq!(
            saved.scripts.post_response,
            "test('a', () => {\n  b();\n});"
        );
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert_eq!(
            raw["scripts"],
            serde_json::json!({ "x-future": 1, "postResponse": ["test('a', () => {", "  b();", "});"] })
        );

        let mut doc = saved;
        doc.scripts.post_response = "  ".into();
        save(dir.path(), &rel, &doc).unwrap();
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert_eq!(
            raw["scripts"],
            serde_json::json!({ "x-future": 1 }),
            "unknown keys kept"
        );
    }

    #[test]
    fn websocket_protocol_round_trips() {
        let (dir, rel) = setup(r#"{ "id": "r", "name": "x", "method": "GET", "url": "wss://x" }"#);
        let mut doc = read(dir.path(), &rel).unwrap();
        assert_eq!(doc.protocol, Protocol::Http);
        doc.protocol = Protocol::Websocket;
        save(dir.path(), &rel, &doc).unwrap();
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert_eq!(raw["protocol"], "websocket");
        assert_eq!(
            read(dir.path(), &rel).unwrap().protocol,
            Protocol::Websocket
        );
        fs::write(dir.path().join("api-client.json"), "{}").unwrap();
        let w = crate::workspace::load(dir.path()).unwrap();
        assert_eq!(w.collections[0].children[0].method.as_deref(), Some("WS"));
        doc.protocol = Protocol::Http;
        save(dir.path(), &rel, &doc).unwrap();
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert!(raw.get("protocol").is_none());
        let (dir, rel) = setup(r#"{ "name": "x", "protocol": "grpc" }"#);
        assert!(read(dir.path(), &rel).is_err());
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
