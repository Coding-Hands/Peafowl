//! Collection and folder runner (plan §6.5): runs every request under a
//! collection or folder in tree order, for a number of iterations or once per
//! row of a CSV/JSON data file, with an optional delay and stop-on-failure.
//! Progress is reported through events; the final summary is returned.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::context::RequestContext;
use crate::error::{AppError, AppResult};
use crate::exec::{self, Exec, RuntimeVars};
use crate::http::{HttpEngine, SendRequest};
use crate::oauth::OAuthManager;
use crate::request_doc;
use crate::scripting::ScriptOutcome;
use crate::secrets::SecretStore;
use crate::workspace::{self, NodeKind, TreeNode};

pub const MAX_ITERATIONS: u32 = 10_000;
const MAX_DATA_ROWS: usize = 10_000;
pub const MAX_DATA_FILE_BYTES: u64 = 20 * 1024 * 1024;

pub type DataRow = BTreeMap<String, String>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOptions {
    /// Workspace-relative path of the collection or folder to run.
    pub container_path: String,
    pub environment_path: Option<String>,
    /// Ignored when `data` has rows (one iteration per row).
    #[serde(default = "one")]
    pub iterations: u32,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default)]
    pub stop_on_failure: bool,
    #[serde(default)]
    pub data: Vec<DataRow>,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunItemResult {
    /// 1-based.
    pub iteration: u32,
    /// Position of the request in the run order.
    pub index: usize,
    pub path: String,
    pub name: String,
    pub method: String,
    /// The URL sent (variables substituted), or the URL as written if the
    /// request never went out.
    pub url: String,
    pub status: Option<u16>,
    pub status_text: Option<String>,
    pub time_ms: Option<f64>,
    pub size: Option<u64>,
    pub error: Option<String>,
    pub pre_script: Option<ScriptOutcome>,
    pub post_script: Option<ScriptOutcome>,
    pub scripts_skipped: bool,
    pub passed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub run_id: String,
    pub container_path: String,
    pub iterations: u32,
    /// Requests per iteration.
    pub requests: Vec<String>,
    pub results: Vec<RunItemResult>,
    pub cancelled: bool,
    pub stopped_on_failure: bool,
    /// Unix time in milliseconds.
    pub started_at: u64,
    pub duration_ms: f64,
    pub scripts_trusted: bool,
}

#[derive(Debug, Clone, Serialize)]
// rename_all renames variants; rename_all_fields renames the fields inside them.
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type"
)]
pub enum RunEvent {
    Started {
        run_id: String,
        iterations: u32,
        requests: Vec<String>,
    },
    Result {
        run_id: String,
        result: Box<RunItemResult>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataFile {
    pub file_name: String,
    pub columns: Vec<String>,
    pub rows: Vec<DataRow>,
}

// ---------------------------------------------------------------------------
// Run control
// ---------------------------------------------------------------------------

#[derive(Default, Clone)]
struct Control {
    cancelled: Arc<AtomicBool>,
    current_request: Arc<Mutex<Option<String>>>,
}

#[derive(Default)]
pub struct RunnerManager {
    runs: Mutex<HashMap<String, Control>>,
}

impl RunnerManager {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Control>> {
        self.runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stops a run; also cancels the request in flight. Returns false if the
    /// run isn't running.
    pub fn cancel(&self, run_id: &str, engine: &HttpEngine) -> bool {
        let Some(control) = self.lock().get(run_id).cloned() else {
            return false;
        };
        control.cancelled.store(true, Ordering::SeqCst);
        if let Some(id) = control
            .current_request
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            engine.cancel(&id);
        }
        true
    }
}

/// Removes the run's control entry however the run ends.
struct RunGuard<'a> {
    manager: &'a RunnerManager,
    run_id: String,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        self.manager.lock().remove(&self.run_id);
    }
}

// ---------------------------------------------------------------------------
// Requests and data
// ---------------------------------------------------------------------------

fn find<'a>(nodes: &'a [TreeNode], path: &str) -> Option<&'a TreeNode> {
    for n in nodes {
        if n.path == path {
            return Some(n);
        }
        if let Some(found) = find(&n.children, path) {
            return Some(found);
        }
    }
    None
}

fn collect(node: &TreeNode, out: &mut Vec<String>) {
    for child in &node.children {
        match child.kind {
            NodeKind::Request => out.push(child.path.clone()),
            _ => collect(child, out),
        }
    }
}

/// Request paths under a collection or folder, in tree order.
pub fn collect_requests(workspace: &Path, container_path: &str) -> AppResult<Vec<String>> {
    let ws = workspace::load(workspace)?;
    let node = find(&ws.collections, container_path)
        .filter(|n| n.kind != NodeKind::Request)
        .ok_or_else(|| {
            AppError::NotFound(format!("Collection or folder not found: {container_path}"))
        })?;
    let mut out = vec![];
    collect(node, &mut out);
    Ok(out)
}

fn cell(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Parses a CSV (first row is the header) or JSON (array of objects) data file.
pub fn parse_data(file_name: &str, text: &str) -> AppResult<DataFile> {
    let text = text.trim_start_matches('\u{feff}');
    let is_json =
        file_name.to_ascii_lowercase().ends_with(".json") || text.trim_start().starts_with('[');
    let mut columns: Vec<String> = vec![];
    let mut rows: Vec<DataRow> = vec![];
    if is_json {
        let value: Value = serde_json::from_str(text)
            .map_err(|e| AppError::InvalidInput(format!("The data file isn't valid JSON: {e}")))?;
        let items = value.as_array().ok_or_else(|| {
            AppError::InvalidInput("A JSON data file must contain an array of objects.".into())
        })?;
        for (i, item) in items.iter().enumerate() {
            let obj = item.as_object().ok_or_else(|| {
                AppError::InvalidInput(format!("Item {} in the data file isn't an object.", i + 1))
            })?;
            for k in obj.keys() {
                if !columns.contains(k) {
                    columns.push(k.clone());
                }
            }
            rows.push(obj.iter().map(|(k, v)| (k.clone(), cell(v))).collect());
        }
    } else {
        let mut reader = csv::ReaderBuilder::new()
            .flexible(true)
            .trim(csv::Trim::Headers)
            .from_reader(text.as_bytes());
        columns = reader
            .headers()
            .map_err(|e| AppError::InvalidInput(format!("The CSV file can't be read: {e}")))?
            .iter()
            .map(str::to_string)
            .collect();
        if columns.iter().all(|c| c.is_empty()) {
            return Err(AppError::InvalidInput(
                "The CSV file needs a header row with column names.".into(),
            ));
        }
        for record in reader.records() {
            let record = record
                .map_err(|e| AppError::InvalidInput(format!("The CSV file can't be read: {e}")))?;
            if record.iter().all(|f| f.trim().is_empty()) {
                continue;
            }
            rows.push(
                columns
                    .iter()
                    .zip(record.iter())
                    .filter(|(c, _)| !c.is_empty())
                    .map(|(c, v)| (c.clone(), v.to_string()))
                    .collect(),
            );
        }
    }
    if rows.is_empty() {
        return Err(AppError::InvalidInput("The data file has no rows.".into()));
    }
    if rows.len() > MAX_DATA_ROWS {
        return Err(AppError::InvalidInput(format!(
            "The data file has {} rows; the limit is {MAX_DATA_ROWS}.",
            rows.len()
        )));
    }
    Ok(DataFile {
        file_name: file_name.to_string(),
        columns,
        rows,
    })
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

pub struct Services<'a> {
    pub engine: &'a HttpEngine,
    pub secrets: &'a Arc<SecretStore>,
    pub oauth: &'a OAuthManager,
    pub runtime: &'a RuntimeVars,
    pub manager: &'a RunnerManager,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Sleeps for `ms`, waking early if the run is cancelled.
async fn pause(ms: u64, cancelled: &AtomicBool) {
    let until = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < until && !cancelled.load(Ordering::SeqCst) {
        let left = until.saturating_duration_since(Instant::now());
        tokio::time::sleep(left.min(Duration::from_millis(50))).await;
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run(
    s: Services<'_>,
    workspace: PathBuf,
    workspace_key: String,
    trusted: bool,
    run_id: String,
    opts: RunOptions,
    emit: impl Fn(RunEvent),
) -> AppResult<RunSummary> {
    let started = Instant::now();
    let started_at = now_ms();
    let control = Control::default();
    {
        let mut runs = s.manager.lock();
        if runs.contains_key(&run_id) {
            return Err(AppError::InvalidInput(
                "This run is already in progress.".into(),
            ));
        }
        runs.insert(run_id.clone(), control.clone());
    }
    let _guard = RunGuard {
        manager: s.manager,
        run_id: run_id.clone(),
    };

    let (dir, container) = (workspace.clone(), opts.container_path.clone());
    let requests = tokio::task::spawn_blocking(move || collect_requests(&dir, &container))
        .await
        .map_err(|e| AppError::InvalidInput(format!("Background task failed: {e}")))??;
    if requests.is_empty() {
        return Err(AppError::InvalidInput(
            "There are no requests to run in this collection or folder.".into(),
        ));
    }
    let iterations = if opts.data.is_empty() {
        opts.iterations.clamp(1, MAX_ITERATIONS)
    } else {
        opts.data.len() as u32
    };
    emit(RunEvent::Started {
        run_id: run_id.clone(),
        iterations,
        requests: requests.clone(),
    });

    let mut summary = RunSummary {
        run_id: run_id.clone(),
        container_path: opts.container_path.clone(),
        iterations,
        requests: requests.clone(),
        results: vec![],
        cancelled: false,
        stopped_on_failure: false,
        started_at,
        duration_ms: 0.0,
        scripts_trusted: trusted,
    };
    let mut first = true;

    'outer: for iteration in 1..=iterations {
        let data = opts
            .data
            .get(iteration as usize - 1)
            .cloned()
            .unwrap_or_default();
        for (index, path) in requests.iter().enumerate() {
            if !first && opts.delay_ms > 0 {
                pause(opts.delay_ms, &control.cancelled).await;
            }
            first = false;
            if control.cancelled.load(Ordering::SeqCst) {
                summary.cancelled = true;
                break 'outer;
            }

            let (dir, rel) = (workspace.clone(), path.clone());
            let doc = tokio::task::spawn_blocking(move || request_doc::read(&dir, &rel))
                .await
                .map_err(|e| AppError::InvalidInput(format!("Background task failed: {e}")))?;
            let result = match doc {
                Err(e) => RunItemResult {
                    iteration,
                    index,
                    path: path.clone(),
                    name: path.rsplit('/').next().unwrap_or(path).to_string(),
                    method: String::new(),
                    url: String::new(),
                    status: None,
                    status_text: None,
                    time_ms: None,
                    size: None,
                    error: Some(e.to_string()),
                    pre_script: None,
                    post_script: None,
                    scripts_skipped: false,
                    passed: false,
                },
                Ok(doc) if doc.protocol == crate::request_doc::Protocol::Websocket => {
                    RunItemResult {
                        iteration,
                        index,
                        path: path.clone(),
                        name: doc.name.clone(),
                        method: "WS".into(),
                        url: doc.url.clone(),
                        status: None,
                        status_text: None,
                        time_ms: None,
                        size: None,
                        error: Some(
                            "Skipped: WebSocket requests aren't run by the collection runner."
                                .into(),
                        ),
                        pre_script: None,
                        post_script: None,
                        scripts_skipped: false,
                        passed: true,
                    }
                }
                Ok(doc) => {
                    let request_id = format!("{run_id}:{iteration}:{index}");
                    *control
                        .current_request
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = Some(request_id.clone());
                    let (name, method, url) =
                        (doc.name.clone(), doc.method.clone(), doc.url.clone());
                    let request = SendRequest {
                        request_id,
                        method: doc.method,
                        url: doc.url,
                        headers: doc.headers,
                        body: doc.body,
                        settings: doc.settings,
                        variables: doc.variables,
                        auth: doc.auth,
                        scripts: doc.scripts,
                        name: doc.name,
                        extra_headers: vec![],
                        extra_query: vec![],
                        stream: None,
                    };
                    let x = Exec {
                        workspace: workspace.clone(),
                        workspace_key: workspace_key.clone(),
                        context: RequestContext {
                            request_path: Some(path.clone()),
                            environment_path: opts.environment_path.clone(),
                        },
                        request,
                        trusted,
                        data: data.clone(),
                        iteration,
                    };
                    let out = exec::execute(s.engine, s.secrets, s.oauth, s.runtime, x).await;
                    *control
                        .current_request
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = None;
                    let failed = out.failed();
                    let r = out.response.as_ref();
                    RunItemResult {
                        iteration,
                        index,
                        path: path.clone(),
                        name,
                        method: r.map(|_| method.to_ascii_uppercase()).unwrap_or(method),
                        url: r.map(|r| r.request_url.clone()).unwrap_or(url),
                        status: r.map(|r| r.status),
                        status_text: r.map(|r| r.status_text.clone()),
                        time_ms: r.map(|r| r.timing.total_ms),
                        size: r.map(|r| r.size),
                        error: out.error.as_ref().map(|e| e.to_string()),
                        pre_script: out.pre_script,
                        post_script: out.post_script,
                        scripts_skipped: out.scripts_skipped,
                        passed: !failed,
                    }
                }
            };
            let passed = result.passed;
            emit(RunEvent::Result {
                run_id: run_id.clone(),
                result: Box::new(result.clone()),
            });
            summary.results.push(result);
            if control.cancelled.load(Ordering::SeqCst) {
                summary.cancelled = true;
                break 'outer;
            }
            if !passed && opts.stop_on_failure {
                summary.stopped_on_failure = true;
                break 'outer;
            }
        }
    }
    summary.duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{MemoryBackend, StorageMode};
    use std::fs;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn write(p: &Path, text: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    fn workspace(base: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let w = dir.path();
        write(
            &w.join("api-client.json"),
            &format!(
                r#"{{ "id": "ws", "name": "W", "variables": [ {{ "name": "baseUrl", "value": "{base}" }} ] }}"#
            ),
        );
        write(
            &w.join("collections/Shop/_collection.json"),
            r#"{ "name": "Shop" }"#,
        );
        write(
            &w.join("collections/Shop/Login.request.json"),
            r#"{ "name": "Login", "order": 1, "method": "POST", "url": "{{baseUrl}}/login/{{user}}",
                 "scripts": { "postResponse": ["test('logged in', () => expect(res.status).to.equal(200));", "vars.set('token', res.json().token);"] } }"#,
        );
        write(
            &w.join("collections/Shop/Orders/_folder.json"),
            r#"{ "name": "Orders", "order": 2 }"#,
        );
        write(
            &w.join("collections/Shop/Orders/List.request.json"),
            r#"{ "name": "List", "method": "GET", "url": "{{baseUrl}}/orders?t={{token}}",
                 "scripts": { "postResponse": "test('has orders', () => expect(res.json()).to.have.lengthOf(2));" } }"#,
        );
        dir
    }

    struct Svc {
        engine: HttpEngine,
        secrets: Arc<SecretStore>,
        oauth: OAuthManager,
        runtime: RuntimeVars,
        manager: RunnerManager,
    }

    fn svc() -> Svc {
        Svc {
            engine: HttpEngine::new(),
            secrets: Arc::new(SecretStore::with_backend(
                Box::new(MemoryBackend::default()),
                StorageMode::Session,
            )),
            oauth: OAuthManager::new(),
            runtime: RuntimeVars::default(),
            manager: RunnerManager::default(),
        }
    }

    impl Svc {
        fn services(&self) -> Services<'_> {
            Services {
                engine: &self.engine,
                secrets: &self.secrets,
                oauth: &self.oauth,
                runtime: &self.runtime,
                manager: &self.manager,
            }
        }
    }

    fn options(data: Vec<DataRow>) -> RunOptions {
        RunOptions {
            container_path: "collections/Shop".into(),
            environment_path: None,
            iterations: 1,
            delay_ms: 0,
            stop_on_failure: false,
            data,
        }
    }

    fn row(user: &str) -> DataRow {
        BTreeMap::from([("user".into(), user.into())])
    }

    #[tokio::test]
    async fn runs_in_tree_order_once_per_data_row() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_string(r#"{"token":"tk"}"#))
            .mount(&server)
            .await;
        Mock::given(path("/orders"))
            .respond_with(ResponseTemplate::new(200).set_body_string("[1,2]"))
            .mount(&server)
            .await;
        let ws = workspace(&server.uri());
        let s = svc();
        let events = Mutex::new(vec![]);
        let summary = run(
            s.services(),
            ws.path().to_path_buf(),
            "k".into(),
            true,
            "run1".into(),
            options(vec![row("ann"), row("bob")]),
            |e| events.lock().unwrap().push(e),
        )
        .await
        .unwrap();

        assert_eq!(
            summary.requests,
            [
                "collections/Shop/Login.request.json",
                "collections/Shop/Orders/List.request.json"
            ]
        );
        assert_eq!(summary.iterations, 2);
        assert_eq!(summary.results.len(), 4);
        assert!(
            summary.results.iter().all(|r| r.passed),
            "{:#?}",
            summary.results
        );
        let urls: Vec<_> = summary.results.iter().map(|r| r.url.clone()).collect();
        assert!(
            urls[0].ends_with("/login/ann") && urls[2].ends_with("/login/bob"),
            "{urls:?}"
        );
        assert!(
            urls[1].ends_with("/orders?t=tk"),
            "token from the previous request's script"
        );
        assert_eq!(events.lock().unwrap().len(), 5, "started + one per result");
        assert!(s.manager.lock().is_empty(), "control entry removed");
    }

    #[tokio::test]
    async fn stop_on_failure_and_untrusted_scripts() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(500))
            .mount(&server)
            .await;
        let ws = workspace(&server.uri());
        let s = svc();
        let mut opts = options(vec![row("a"), row("b"), row("c")]);
        opts.stop_on_failure = true;
        let summary = run(
            s.services(),
            ws.path().to_path_buf(),
            "k".into(),
            true,
            "r".into(),
            opts.clone(),
            |_| {},
        )
        .await
        .unwrap();
        assert!(summary.stopped_on_failure);
        assert_eq!(summary.results.len(), 1, "stopped after the failed test");
        assert!(!summary.results[0].passed);

        // Untrusted: scripts skipped, so a 500 doesn't fail anything.
        opts.stop_on_failure = false;
        opts.data.truncate(1);
        let summary = run(
            s.services(),
            ws.path().to_path_buf(),
            "k".into(),
            false,
            "r".into(),
            opts,
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary.results.len(), 2);
        assert!(
            summary
                .results
                .iter()
                .all(|r| r.scripts_skipped && r.post_script.is_none())
        );
        assert!(
            summary.results[1]
                .error
                .as_deref()
                .unwrap()
                .contains("token"),
            "{:?}",
            summary.results[1].error
        );
    }

    #[tokio::test]
    async fn cancel_stops_the_run() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(10)))
            .mount(&server)
            .await;
        let ws = workspace(&server.uri());
        let s = svc();
        let opts = options(vec![row("a"); 5]);
        let run_fut = run(
            s.services(),
            ws.path().to_path_buf(),
            "k".into(),
            true,
            "c".into(),
            opts,
            |_| {},
        );
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(s.manager.cancel("c", &s.engine));
        };
        let (summary, _) = tokio::join!(run_fut, cancel);
        let summary = summary.unwrap();
        assert!(summary.cancelled);
        assert_eq!(summary.results.len(), 1);
        assert!(
            summary.results[0]
                .error
                .as_deref()
                .unwrap()
                .contains("cancelled")
        );
        assert!(summary.duration_ms < 5000.0);
    }

    #[test]
    fn events_serialize_with_camel_case_fields() {
        let e = serde_json::to_value(RunEvent::Started {
            run_id: "r".into(),
            iterations: 1,
            requests: vec![],
        })
        .unwrap();
        assert_eq!(
            e,
            serde_json::json!({ "type": "started", "runId": "r", "iterations": 1, "requests": [] })
        );
    }

    #[test]
    fn data_files() {
        let csv = parse_data("users.csv", "\u{feff}user, age\nann,30\n\n\"bo,b\",41\n").unwrap();
        assert_eq!(csv.columns, ["user", "age"]);
        assert_eq!(csv.rows.len(), 2);
        assert_eq!(csv.rows[1]["user"], "bo,b");
        assert_eq!(csv.rows[0]["age"], "30");

        let json = parse_data(
            "d.json",
            r#"[{"user":"ann","n":1,"ok":true,"x":null},{"user":"bob","extra":{"a":1}}]"#,
        )
        .unwrap();
        assert_eq!(json.columns, ["user", "n", "ok", "x", "extra"]);
        assert_eq!(json.rows[0]["n"], "1");
        assert_eq!(json.rows[0]["ok"], "true");
        assert_eq!(json.rows[0]["x"], "");
        assert_eq!(json.rows[1]["extra"], r#"{"a":1}"#);

        assert!(parse_data("d.json", r#"{"a":1}"#).is_err());
        assert!(parse_data("d.json", "[1]").is_err());
        assert!(parse_data("d.csv", "a,b\n").is_err(), "no rows");
    }

    #[test]
    fn collecting_requests() {
        let ws = workspace("http://x");
        assert_eq!(
            collect_requests(ws.path(), "collections/Shop/Orders").unwrap(),
            ["collections/Shop/Orders/List.request.json"]
        );
        assert!(collect_requests(ws.path(), "collections/Nope").is_err());
        assert!(collect_requests(ws.path(), "collections/Shop/Login.request.json").is_err());
    }
}
