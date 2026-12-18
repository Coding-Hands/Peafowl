//! Reading and saving `*.request.json` files (plan §8.2).
//!
//! The editor works with [`RequestDoc`]. On disk, JSON bodies are stored as
//! JSON values (so diffs are readable), with numbers and escapes exactly as
//! typed. Every field this version does not edit, including unknown fields
//! from newer versions (also inside headers, auth, body and so on), is
//! written back exactly as it was.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::fsutil::{read_object, read_raw_fields, to_json, write_merged_raw};
pub use crate::model::KeyValue;
use crate::model::{
    DisabledParam, Variable, is_true, keep_nested_unknown, list_field, set_or_remove, str_field,
    validate_variable_names, yes,
};
pub use crate::paths::resolve_request_path;
use crate::rawjson;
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
    "disabledParams",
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
    /// Query parameters switched off in the editor; `url` has only the ones sent.
    #[serde(default)]
    pub disabled_params: Vec<DisabledParam>,
    pub headers: Vec<KeyValue>,
    pub body: Body,
    /// Saved examples: a request snapshot and optionally its response.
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
///
/// `raw` is the body's exact text in the file: JSON content is shown from it,
/// so numbers and escapes appear exactly as written.
fn body_from_disk(value: Option<&Value>, raw: Option<&RawValue>) -> AppResult<Body> {
    let raw = raw.and_then(rawjson::entries);
    let exact = |key: &str| {
        raw.as_ref()
            .and_then(|r| r.get(key))
            .map(|r| rawjson::pretty(r.get()))
    };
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
                Some(v) => exact("content")
                    .unwrap_or_else(|| serde_json::to_string_pretty(v).unwrap_or_default()),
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
                Some(v) => exact("variables")
                    .unwrap_or_else(|| serde_json::to_string_pretty(v).unwrap_or_default()),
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

/// A saved example of the request: what was sent and, optionally, the
/// response that came back. Examples imported from an OpenAPI spec may hold
/// only a body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestExample {
    pub name: String,
    #[serde(default)]
    pub summary: String,
    /// The method sent; `None` means the request's own.
    #[serde(default)]
    pub method: Option<String>,
    /// The URL sent; `None` means the request's own.
    #[serde(default)]
    pub url: Option<String>,
    /// The headers sent; `None` means the request's own.
    #[serde(default)]
    pub headers: Option<Vec<KeyValue>>,
    #[serde(default)]
    pub body: Body,
    #[serde(default)]
    pub response: Option<ExampleResponse>,
}

/// The response saved with an example.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExampleResponse {
    pub status: u16,
    #[serde(default)]
    pub status_text: String,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub body: Body,
}

const EXAMPLE_KEYS: &[&str] = &[
    "name", "summary", "method", "url", "headers", "body", "response",
];
const RESPONSE_KEYS: &[&str] = &["status", "statusText", "headers", "body"];

/// Examples on disk, as JSON text:
/// `[{ "name", "summary"?, "method"?, "url"?, "headers"?, "body"?, "response"? }]`
/// where `response` is `{ "status", "statusText"?, "headers"?, "body"? }` and
/// both bodies are stored like the request's `body`. Each example keeps
/// unknown fields of the existing example with the same name.
pub fn examples_to_raw(
    examples: &[RequestExample],
    existing: Option<&RawValue>,
) -> AppResult<String> {
    let s = |v: &str| Value::String(v.to_string()).to_string();
    let mut old: Vec<Option<Box<RawValue>>> = existing
        .and_then(rawjson::items)
        .unwrap_or_default()
        .into_iter()
        .map(Some)
        .collect();
    let mut parts = vec![];
    for ex in examples {
        let matched = old
            .iter_mut()
            .find(|o| {
                o.as_deref()
                    .and_then(rawjson::entries)
                    .and_then(|e| e.get("name").and_then(rawjson::as_str))
                    .as_deref()
                    == Some(ex.name.as_str())
            })
            .and_then(Option::take);
        let old_entries = matched.as_deref().and_then(rawjson::entries);
        let old_field = |key: &str| old_entries.as_ref().and_then(|e| e.get(key));
        let mut entries = vec![("name".to_string(), s(&ex.name))];
        if !ex.summary.is_empty() {
            entries.push(("summary".into(), s(&ex.summary)));
        }
        if let Some(method) = &ex.method {
            entries.push(("method".into(), s(&method.trim().to_ascii_uppercase())));
        }
        if let Some(url) = &ex.url {
            entries.push(("url".into(), s(url)));
        }
        if let Some(headers) = &ex.headers {
            entries.push((
                "headers".into(),
                key_values_to_raw(headers, old_field("headers"))?,
            ));
        }
        match body_to_raw(&ex.body, old_field("body"))? {
            Some(body) => entries.push(("body".into(), body)),
            // Older files spell an empty body as `null`; keep it that way.
            None if old_field("body").is_some() => entries.push(("body".into(), "null".into())),
            None => {}
        }
        if let Some(r) = &ex.response {
            entries.push((
                "response".into(),
                response_to_raw(r, old_field("response"))?,
            ));
        }
        parts.push(rawjson::merge_unknown(
            entries,
            matched.as_deref(),
            EXAMPLE_KEYS,
        ));
    }
    Ok(format!("[{}]", parts.join(",")))
}

/// A header list as JSON text, keeping unknown fields of existing headers
/// with the same key.
fn key_values_to_raw(list: &[KeyValue], existing: Option<&RawValue>) -> AppResult<String> {
    let items: Vec<Vec<(String, String)>> = to_json(&list)?
        .as_array()
        .map(|a| a.iter().map(rawjson::value_entries).collect())
        .unwrap_or_default();
    Ok(rawjson::merge_list(
        &items,
        existing,
        "key",
        crate::model::KEY_VALUE_KEYS,
    ))
}

fn response_to_raw(r: &ExampleResponse, existing: Option<&RawValue>) -> AppResult<String> {
    let old = existing.and_then(rawjson::entries);
    let old_field = |key: &str| old.as_ref().and_then(|e| e.get(key));
    let mut entries = vec![("status".to_string(), r.status.to_string())];
    if !r.status_text.is_empty() {
        entries.push((
            "statusText".into(),
            Value::String(r.status_text.clone()).to_string(),
        ));
    }
    if !r.headers.is_empty() {
        entries.push((
            "headers".into(),
            key_values_to_raw(&r.headers, old_field("headers"))?,
        ));
    }
    if let Some(body) = body_to_raw(&r.body, old_field("body"))? {
        entries.push(("body".into(), body));
    }
    Ok(rawjson::merge_unknown(entries, existing, RESPONSE_KEYS))
}

fn examples_from_disk(
    value: Option<&Value>,
    raw: Option<&RawValue>,
) -> AppResult<Vec<RequestExample>> {
    let Some(Value::Array(items)) = value else {
        return Ok(vec![]);
    };
    let raw_items = raw.and_then(rawjson::items).unwrap_or_default();
    let key_values = |v: Option<&Value>, what: &str| -> AppResult<Vec<KeyValue>> {
        match v {
            None | Some(Value::Null) => Ok(vec![]),
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|e| AppError::InvalidInput(format!("Invalid example {what}: {e}"))),
        }
    };
    items
        .iter()
        .enumerate()
        .filter_map(|(i, v)| v.as_object().map(|m| (i, m)))
        .map(|(i, m)| {
            let raw_entries = raw_items.get(i).and_then(|r| rawjson::entries(r));
            let raw_of = |key: &str| {
                raw_entries
                    .as_ref()
                    .and_then(|e| e.get(key).map(|b| b.to_owned()))
            };
            let response = match m.get("response") {
                Some(Value::Object(r)) => {
                    let raw_response = raw_of("response");
                    let raw_body = raw_response
                        .as_deref()
                        .and_then(rawjson::entries)
                        .and_then(|e| e.get("body").map(|b| b.to_owned()));
                    Some(ExampleResponse {
                        status: r
                            .get("status")
                            .and_then(Value::as_u64)
                            .and_then(|s| u16::try_from(s).ok())
                            .unwrap_or(200),
                        status_text: str_field(r, "statusText").unwrap_or_default(),
                        headers: key_values(r.get("headers"), "response headers")?,
                        body: body_from_disk(
                            r.get("body").filter(|b| !b.is_null()),
                            raw_body.as_deref(),
                        )?,
                    })
                }
                _ => None,
            };
            Ok(RequestExample {
                name: str_field(m, "name").unwrap_or_else(|| "Example".into()),
                summary: str_field(m, "summary").unwrap_or_default(),
                method: str_field(m, "method").map(|s| s.to_ascii_uppercase()),
                url: str_field(m, "url"),
                headers: match m.get("headers") {
                    None | Some(Value::Null) => None,
                    v => Some(key_values(v, "headers")?),
                },
                body: body_from_disk(
                    m.get("body").filter(|b| !b.is_null()),
                    raw_of("body").as_deref(),
                )?,
                response,
            })
        })
        .collect()
}

const BODY_KEYS: &[&str] = &["type", "content", "query", "variables", "file"];
const FIELD_KEYS: &[&str] = &["key", "value", "enabled"];
const PART_KEYS: &[&str] = &["key", "value", "type", "enabled"];

/// The on-disk `body` as JSON text, or `None` to omit it. Unknown fields of
/// an existing body of the same type (and of form fields with the same key)
/// are kept.
pub fn body_to_raw(body: &Body, existing: Option<&RawValue>) -> AppResult<Option<String>> {
    let s = |v: &str| Value::String(v.to_string()).to_string();
    let old = existing.and_then(rawjson::entries);
    let old_content = |t: &str| {
        let old = old.as_ref()?;
        (old.get("type").and_then(rawjson::as_str).as_deref() == Some(t))
            .then(|| old.get("content"))
            .flatten()
    };
    let fields = |list: Value| -> Vec<Vec<(String, String)>> {
        list.as_array()
            .map(|a| a.iter().map(rawjson::value_entries).collect())
            .unwrap_or_default()
    };
    let entries: Vec<(String, String)> = match body {
        Body::None => return Ok(None),
        Body::Json { text } => vec![
            ("type".into(), s("json")),
            ("content".into(), json_text(text)),
        ],
        Body::Text { text } => vec![("type".into(), s("text")), ("content".into(), s(text))],
        Body::Xml { text } => vec![("type".into(), s("xml")), ("content".into(), s(text))],
        Body::Graphql { query, variables } => {
            let mut e = vec![("type".into(), s("graphql")), ("query".into(), s(query))];
            if !variables.trim().is_empty() {
                e.push(("variables".into(), json_text(variables)));
            }
            e
        }
        Body::FormUrlEncoded { fields: f } => vec![
            ("type".into(), s("formUrlEncoded")),
            (
                "content".into(),
                rawjson::merge_list(
                    &fields(to_json(f)?),
                    old_content("formUrlEncoded"),
                    "key",
                    FIELD_KEYS,
                ),
            ),
        ],
        Body::Multipart { fields: f } => vec![
            ("type".into(), s("multipart")),
            (
                "content".into(),
                rawjson::merge_list(
                    &fields(to_json(f)?),
                    old_content("multipart"),
                    "key",
                    PART_KEYS,
                ),
            ),
        ],
        Body::Binary { file } => vec![
            ("type".into(), s("binary")),
            (
                "file".into(),
                file.as_deref().map(s).unwrap_or_else(|| "null".into()),
            ),
        ],
    };
    Ok(Some(rawjson::merge_unknown_same_type(
        entries, existing, BODY_KEYS,
    )))
}

/// A JSON body as stored: the text itself when it is valid JSON (stored as a
/// JSON value for readable diffs, with numbers and escapes exactly as
/// typed), a string when it isn't (yet), and `null` when empty.
fn json_text(text: &str) -> String {
    if text.trim().is_empty() {
        "null".into()
    } else if serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok() {
        text.trim().to_string()
    } else {
        Value::String(text.to_string()).to_string()
    }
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
    let raw = read_raw_fields(&path);
    let raw_field = |key: &str| raw.as_ref().and_then(|r| r.get(key));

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
        disabled_params: list_field(&map, "disabledParams")?,
        headers,
        body: body_from_disk(map.get("body"), raw_field("body"))?,
        examples: examples_from_disk(map.get("examples"), raw_field("examples"))?,
        auth: crate::auth::from_disk(map.get("authentication"))?,
        variables: list_field(&map, "variables")?,
        scripts: scripts_from_disk(map.get("scripts")),
        settings,
    })
}

/// Saves the editable fields of `doc` into an existing request file. Fields
/// this version doesn't edit (such as `order`) and unknown keys, including
/// unknown keys inside headers, variables, auth, body, examples and settings,
/// are kept exactly. Returns the document as saved (with an ID if one was
/// generated).
pub fn save(workspace: &Path, rel: &str, doc: &RequestDoc) -> AppResult<RequestDoc> {
    let path = resolve_request_path(workspace, rel)?;
    let existing = read_object(&path)?;
    check_version(&existing)?;
    validate(doc)?;
    let raw = read_raw_fields(&path);
    let raw_field = |key: &str| raw.as_ref().and_then(|r| r.get(key));
    let mut owned_raw: HashMap<String, String> = HashMap::new();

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
    set_or_remove(
        &mut owned,
        &mut remove,
        "disabledParams",
        to_json(&doc.disabled_params)?,
    );
    set_or_remove(&mut owned, &mut remove, "headers", to_json(&doc.headers)?);
    set_or_remove(
        &mut owned,
        &mut remove,
        "variables",
        to_json(&doc.variables)?,
    );
    match body_to_raw(&doc.body, raw_field("body"))? {
        Some(text) => {
            owned_raw.insert("body".into(), text);
        }
        None => remove.push("body"),
    }
    if doc.settings.is_default() {
        remove.push("settings");
    } else {
        owned.insert("settings".into(), to_json(&doc.settings)?);
    }

    if doc.examples.is_empty() {
        remove.push("examples");
    } else {
        owned_raw.insert(
            "examples".into(),
            examples_to_raw(&doc.examples, raw_field("examples"))?,
        );
    }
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
    keep_nested_unknown(&owned, raw.as_ref(), &mut owned_raw);
    if let Some(settings) = owned.get("settings") {
        owned_raw.insert(
            "settings".into(),
            rawjson::merge_unknown(
                rawjson::value_entries(settings),
                raw_field("settings"),
                &["timeoutMs", "followRedirects", "verifyTls"],
            ),
        );
    }
    write_merged_raw(&path, &existing, owned, owned_raw, &remove, REQUEST_KEYS)?;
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
    fn disabled_params_round_trip() {
        let (dir, rel) = setup(
            r#"{ "id": "r", "name": "x", "method": "GET", "url": "https://x?a=1",
                 "disabledParams": [
                   { "key": "b", "value": "2", "index": 1, "x-note": "keep" },
                   { "key": "ids[]", "value": "", "index": 2 },
                   { "key": "ids[]", "value": "4", "index": 3 }
                 ],
                 "headers": [{ "key": "H", "value": "1" }] }"#,
        );
        let file = || fs::read_to_string(dir.path().join(&rel)).unwrap();
        let mut doc = read(dir.path(), &rel).unwrap();
        let param = |key: &str, value: &str, index| DisabledParam {
            key: key.into(),
            value: value.into(),
            index,
        };
        assert_eq!(
            doc.disabled_params,
            [
                param("b", "2", 1),
                param("ids[]", "", 2),
                param("ids[]", "4", 3)
            ]
        );

        // Moving a row stores its new position, once, and keeps unknown keys.
        doc.disabled_params[0].index = 0;
        let saved = save(dir.path(), &rel, &doc).unwrap();
        assert_eq!(saved, doc);
        let v: Value = serde_json::from_str(&file()).unwrap();
        assert_eq!(v["url"], "https://x?a=1");
        assert_eq!(
            v["disabledParams"],
            serde_json::json!([
                { "key": "b", "value": "2", "index": 0, "x-note": "keep" },
                { "key": "ids[]", "value": "", "index": 2 },
                { "key": "ids[]", "value": "4", "index": 3 }
            ])
        );
        assert_eq!(file().matches("\"index\"").count(), 3);
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys[4..], ["url", "disabledParams", "headers"]);

        let first = file();
        save(dir.path(), &rel, &saved).unwrap();
        assert_eq!(file(), first, "saving again changes nothing");

        doc.disabled_params.clear();
        save(dir.path(), &rel, &doc).unwrap();
        assert!(!file().contains("disabledParams"), "omitted when empty");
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

    const PRECISE: &str = r#"{
  "formatVersion": 1,
  "id": "r1",
  "name": "Precise",
  "order": 1000,
  "method": "POST",
  "url": "https://example.com",
  "body": {
    "type": "json",
    "content": {
      "id": 12345678901234567890123,
      "price": 1.50,
      "rate": 0.1000000000000000055511151231257827,
      "e": 1E2,
      "s": "café"
    }
  },
  "examples": [
    {
      "name": "Big",
      "body": {
        "type": "json",
        "content": [
          98765432109876543210
        ]
      }
    }
  ],
  "x-future": {
    "big": 98765432109876543210,
    "f": 2.50
  }
}
"#;

    #[test]
    fn hand_written_numbers_are_never_rounded() {
        // With an escape serde_json would normalize ("é" -> "é").
        let precise = PRECISE.replace("café", "caf\\u00e9");
        let (dir, rel) = setup(&precise);
        let mut doc = read(dir.path(), &rel).unwrap();
        let Body::Json { text } = &doc.body else {
            panic!()
        };
        for token in [
            "12345678901234567890123",
            "1.50",
            "0.1000000000000000055511151231257827",
            "1E2",
            "caf\\u00e9",
        ] {
            assert!(text.contains(token), "{token} in {text}");
        }
        let Body::Json { text } = &doc.examples[0].body else {
            panic!()
        };
        assert!(text.contains("98765432109876543210"));

        // Saving without changes leaves the file exactly as it was.
        save(dir.path(), &rel, &doc).unwrap();
        let file = || fs::read_to_string(dir.path().join(&rel)).unwrap();
        assert_eq!(file(), precise);

        // Editing another field keeps every number too.
        doc.url = "https://example.com/v2".into();
        save(dir.path(), &rel, &doc).unwrap();
        assert_eq!(
            file(),
            precise.replace("https://example.com", "https://example.com/v2")
        );

        // A body typed with big numbers is stored as JSON, not as a string.
        doc.body = Body::Json {
            text: "{\"n\": 340282366920938463463374607431768211456}".into(),
        };
        save(dir.path(), &rel, &doc).unwrap();
        assert!(file().contains(
            "\"content\": {\n      \"n\": 340282366920938463463374607431768211456\n    }"
        ));
    }

    const UNKNOWN_NESTED: &str = r#"{
  "id": "r1",
  "name": "Nested",
  "method": "POST",
  "url": "https://example.com",
  "headers": [
    { "key": "A", "value": "1", "x-note": "first" },
    { "key": "B", "value": "2", "x-note": { "big": 12345678901234567890123 } }
  ],
  "authentication": { "type": "bearer", "token": "{{t}}", "x-auth": true },
  "body": {
    "type": "formUrlEncoded",
    "content": [{ "key": "f", "value": "v", "x-field": 1 }],
    "x-body": "keep"
  },
  "examples": [
    { "name": "One", "body": { "type": "json", "content": { "a": 1 } }, "x-example": 1 }
  ],
  "variables": [{ "name": "v", "value": "1", "x-var": [1, 2] }],
  "settings": { "timeoutMs": 5000, "x-retry": 3 }
}"#;

    #[test]
    fn unknown_nested_fields_survive_edits() {
        let (dir, rel) = setup(UNKNOWN_NESTED);
        let mut doc = read(dir.path(), &rel).unwrap();
        // Edit values and reorder headers; unknown fields follow their item.
        doc.headers.reverse();
        doc.headers[0].value = "22".into();
        doc.variables[0].value = "2".into();
        doc.settings.timeout_ms = Some(1000);
        doc.examples[0].summary = "Edited".into();
        save(dir.path(), &rel, &doc).unwrap();

        let text = fs::read_to_string(dir.path().join(&rel)).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["headers"][0]["key"], "B");
        assert_eq!(v["headers"][0]["value"], "22");
        assert!(text.contains("\"big\": 12345678901234567890123"));
        assert_eq!(v["headers"][1]["x-note"], "first");
        assert_eq!(v["authentication"]["x-auth"], true);
        assert_eq!(v["body"]["x-body"], "keep");
        assert_eq!(v["body"]["content"][0]["x-field"], 1);
        assert_eq!(v["examples"][0]["x-example"], 1);
        assert_eq!(v["examples"][0]["summary"], "Edited");
        assert_eq!(v["variables"][0]["x-var"], serde_json::json!([1, 2]));
        assert_eq!(v["settings"]["timeoutMs"], 1000);
        assert_eq!(v["settings"]["x-retry"], 3);

        // Unknown fields of a different auth or body type don't carry over.
        doc.auth = crate::auth::Auth::Basic {
            username: "u".into(),
            password: "p".into(),
        };
        doc.body = Body::Text { text: "hi".into() };
        save(dir.path(), &rel, &doc).unwrap();
        let v: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join(&rel)).unwrap()).unwrap();
        assert!(v["authentication"].get("x-auth").is_none());
        assert!(v["body"].get("x-body").is_none());
    }
    const FULL_EXAMPLE: &str = r#"{
  "formatVersion": 1,
  "id": "r1",
  "name": "Create",
  "method": "POST",
  "url": "https://example.com/orders",
  "examples": [
    {
      "name": "Created",
      "method": "POST",
      "url": "https://example.com/orders?dry=1",
      "headers": [
        {
          "key": "X-Trace",
          "value": "1",
          "x-h": true
        }
      ],
      "body": {
        "type": "json",
        "content": {
          "qty": 1.50
        }
      },
      "response": {
        "status": 201,
        "statusText": "Created",
        "headers": [
          {
            "key": "Content-Type",
            "value": "application/json"
          }
        ],
        "body": {
          "type": "json",
          "content": {
            "id": 98765432109876543210
          }
        },
        "x-timing": 12
      }
    },
    {
      "name": "Body only",
      "body": null
    }
  ]
}
"#;

    #[test]
    fn full_examples_round_trip() {
        let (dir, rel) = setup(FULL_EXAMPLE);
        let mut doc = read(dir.path(), &rel).unwrap();
        let ex = &doc.examples[0];
        assert_eq!(ex.method.as_deref(), Some("POST"));
        assert_eq!(ex.url.as_deref(), Some("https://example.com/orders?dry=1"));
        assert_eq!(ex.headers.as_ref().unwrap()[0].key, "X-Trace");
        let r = ex.response.as_ref().unwrap();
        assert_eq!((r.status, r.status_text.as_str()), (201, "Created"));
        assert_eq!(r.headers[0].value, "application/json");
        let Body::Json { text } = &r.body else {
            panic!()
        };
        assert!(text.contains("98765432109876543210"));
        let other = &doc.examples[1];
        assert_eq!((other.method.clone(), other.headers.clone()), (None, None));
        assert!(other.response.is_none());
        assert_eq!(other.body, Body::None);

        // Saving without changes leaves the file exactly as it was.
        let file = || fs::read_to_string(dir.path().join(&rel)).unwrap();
        save(dir.path(), &rel, &doc).unwrap();
        assert_eq!(file(), FULL_EXAMPLE);

        // Edits keep unknown fields inside the response and its headers.
        let r = doc.examples[0].response.as_mut().unwrap();
        r.status = 400;
        r.body = Body::Text { text: "bad".into() };
        doc.examples[0].headers.as_mut().unwrap()[0].value = "2".into();
        doc.examples.push(RequestExample {
            name: "New".into(),
            summary: String::new(),
            method: None,
            url: None,
            headers: None,
            body: Body::None,
            response: Some(ExampleResponse {
                status: 204,
                ..Default::default()
            }),
        });
        save(dir.path(), &rel, &doc).unwrap();
        let v: Value = serde_json::from_str(&file()).unwrap();
        assert_eq!(v["examples"][0]["response"]["status"], 400);
        assert_eq!(v["examples"][0]["response"]["x-timing"], 12);
        assert_eq!(v["examples"][0]["response"]["body"]["content"], "bad");
        assert_eq!(v["examples"][0]["headers"][0]["x-h"], true);
        assert_eq!(
            v["examples"][2],
            serde_json::json!({ "name": "New", "response": { "status": 204 } })
        );
        assert_eq!(read(dir.path(), &rel).unwrap().examples, doc.examples);
    }
}
