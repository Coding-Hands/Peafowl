//! Runs one request end to end: variables, pre-request script, auth, HTTP,
//! post-response script (plans §6.2 and §6.5). Shared by Send and the
//! collection runner.
//!
//! Variable precedence, lowest to highest:
//!   workspace < collection < environment < folders < request < data < runtime
//! Data is the collection runner's current iteration row. Runtime variables
//! are set by scripts, live in memory per workspace and are never saved.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::context::{self, RequestContext, Resolution};
use crate::error::AppError;
use crate::http::{HttpEngine, HttpResponse, ResponseBody, SendRequest};
use crate::oauth::OAuthManager;
use crate::request_doc::Body;
use crate::scripting::{
    self, ScriptInfo, ScriptInput, ScriptKind, ScriptOutcome, ScriptRequest, ScriptResponse,
};
use crate::secrets::SecretStore;
use crate::sending;
use crate::vars::Scope;

pub const RUNTIME_LABEL: &str = "Runtime (set by scripts)";

/// Runtime variables per workspace (keyed by the workspace path).
#[derive(Default)]
pub struct RuntimeVars(Mutex<HashMap<String, BTreeMap<String, String>>>);

impl RuntimeVars {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, BTreeMap<String, String>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn get(&self, workspace: &str) -> BTreeMap<String, String> {
        self.lock().get(workspace).cloned().unwrap_or_default()
    }

    /// Applies a script's changes (`None` unsets).
    pub fn apply(&self, workspace: &str, changes: &BTreeMap<String, Option<String>>) {
        if changes.is_empty() {
            return;
        }
        let mut all = self.lock();
        let vars = all.entry(workspace.to_string()).or_default();
        for (name, value) in changes {
            match value {
                Some(v) => {
                    vars.insert(name.clone(), v.clone());
                }
                None => {
                    vars.remove(name);
                }
            }
        }
    }

    pub fn clear(&self, workspace: &str) {
        self.lock().remove(workspace);
    }
}

/// One request to run.
pub struct Exec {
    pub workspace: PathBuf,
    /// Key for the runtime variable store (the workspace path as opened).
    pub workspace_key: String,
    pub context: RequestContext,
    pub request: SendRequest,
    /// Whether this workspace is trusted to run scripts.
    pub trusted: bool,
    pub data: BTreeMap<String, String>,
    pub iteration: u32,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOutcome {
    pub response: Option<HttpResponse>,
    /// Why there is no response (variables, pre-request script, network...).
    pub error: Option<AppError>,
    pub pre_script: Option<ScriptOutcome>,
    pub post_script: Option<ScriptOutcome>,
    /// The request has scripts but the workspace isn't trusted.
    pub scripts_skipped: bool,
}

impl SendOutcome {
    /// Failed for the runner's purposes: no response, a script error or a
    /// failed test.
    pub fn failed(&self) -> bool {
        let script_failed = |s: &Option<ScriptOutcome>| {
            s.as_ref()
                .is_some_and(|s| s.error.is_some() || s.tests.iter().any(|t| !t.passed))
        };
        self.error.is_some() || script_failed(&self.pre_script) || script_failed(&self.post_script)
    }
}

/// Adds a variable layer on top of a resolution (for display and sending).
pub fn push_layer(res: &mut Resolution, scope: Scope, label: &str, owner: context::VarOwner) {
    for (name, value) in &scope {
        res.variables.retain(|v| &v.name != name);
        res.variables.push(context::VariableInfo {
            name: name.clone(),
            value: value.clone(),
            source: label.to_string(),
            secret: false,
            owner: owner.clone(),
        });
    }
    res.variables.sort_by(|a, b| a.name.cmp(&b.name));
    res.scopes.push(scope);
}

/// Resolves a request's context plus the data and runtime layers.
pub async fn resolve_full(
    secrets: &Arc<SecretStore>,
    runtime: &RuntimeVars,
    x: &Exec,
) -> Result<Resolution, AppError> {
    let (secrets, ctx, dir) = (secrets.clone(), x.context.clone(), x.workspace.clone());
    let (vars, auth) = (x.request.variables.clone(), x.request.auth.clone());
    let mut res =
        tokio::task::spawn_blocking(move || context::resolve(&dir, &secrets, &ctx, &vars, &auth))
            .await
            .map_err(|e| AppError::InvalidInput(format!("Background task failed: {e}")))??;
    if !x.data.is_empty() {
        push_layer(
            &mut res,
            x.data.clone().into_iter().collect(),
            &format!("Data (iteration {})", x.iteration),
            context::VarOwner::Data,
        );
    }
    push_layer(
        &mut res,
        runtime.get(&x.workspace_key).into_iter().collect(),
        RUNTIME_LABEL,
        context::VarOwner::Runtime,
    );
    Ok(res)
}

fn body_text(body: &Body) -> Option<String> {
    match body {
        Body::Json { text } | Body::Text { text } | Body::Xml { text } => Some(text.clone()),
        _ => None,
    }
}

fn set_body_text(body: &mut Body, new_text: String) {
    if let Body::Json { text } | Body::Text { text } | Body::Xml { text } = body {
        *text = new_text;
    }
}

/// Every variable in scope, merged (secrets included: scripts are trusted).
fn merged(scopes: &[Scope]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for scope in scopes {
        out.extend(scope.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    out
}

async fn run_script(code: String, input: ScriptInput) -> ScriptOutcome {
    tokio::task::spawn_blocking(move || scripting::run(&code, &input, scripting::DEFAULT_TIMEOUT))
        .await
        .unwrap_or_else(|e| ScriptOutcome {
            error: Some(format!("The script engine stopped unexpectedly: {e}")),
            ..ScriptOutcome::default()
        })
}

pub async fn execute(
    engine: &HttpEngine,
    secrets: &Arc<SecretStore>,
    oauth: &OAuthManager,
    runtime: &RuntimeVars,
    mut x: Exec,
) -> SendOutcome {
    let mut out = SendOutcome::default();
    let scripts = x.request.scripts.clone();
    let has_scripts = !scripts.is_empty();
    out.scripts_skipped = has_scripts && !x.trusted;
    let run_scripts = has_scripts && x.trusted;
    let info = ScriptInfo {
        request_name: x.request.name.clone(),
        iteration: x.iteration,
    };

    let mut res = match resolve_full(secrets, runtime, &x).await {
        Ok(r) => r,
        Err(e) => {
            out.error = Some(e);
            return out;
        }
    };
    x.request.headers = context::merge_headers(&res.inherited_headers, &x.request.headers);

    if run_scripts && !scripts.pre_request.trim().is_empty() {
        let input = ScriptInput {
            kind: ScriptKind::Pre,
            request: ScriptRequest {
                method: x.request.method.clone(),
                url: x.request.url.clone(),
                headers: x.request.headers.clone(),
                body: body_text(&x.request.body),
            },
            response: None,
            variables: merged(&res.scopes),
            data: x.data.clone(),
            info: info.clone(),
        };
        let pre = run_script(scripts.pre_request.clone(), input).await;
        runtime.apply(&x.workspace_key, &pre.vars);
        if let Some(err) = &pre.error {
            out.error = Some(AppError::Script(err.clone()));
            out.pre_script = Some(pre);
            return out;
        }
        if let Some(edited) = &pre.request {
            x.request.method = edited.method.clone();
            x.request.url = edited.url.clone();
            x.request.headers = edited.headers.clone();
            if let Some(text) = &edited.body {
                set_body_text(&mut x.request.body, text.clone());
            }
        }
        // The runtime layer is last; refresh it with the script's changes.
        res.scopes.pop();
        res.scopes
            .push(runtime.get(&x.workspace_key).into_iter().collect());
        out.pre_script = Some(pre);
    }

    let auth = sending::auth_output(
        &x.workspace,
        x.context.environment_path.as_deref(),
        secrets,
        oauth,
        &res,
    )
    .await;
    let auth = match auth {
        Ok(a) => a,
        Err(e) => {
            out.error = Some(e);
            return out;
        }
    };
    x.request.extra_headers = auth.headers;
    x.request.extra_query = auth.query;

    let original = ScriptRequest {
        method: x.request.method.clone(),
        url: x.request.url.clone(),
        headers: x.request.headers.clone(),
        body: body_text(&x.request.body),
    };
    let response = match engine.send(x.request, &res.scopes).await {
        Ok(r) => r,
        Err(e) => {
            out.error = Some(e);
            return out;
        }
    };

    if run_scripts && !scripts.post_response.trim().is_empty() {
        let input = ScriptInput {
            kind: ScriptKind::Post,
            request: original,
            response: Some(ScriptResponse {
                status: response.status,
                status_text: response.status_text.clone(),
                headers: response.headers.clone(),
                body: match &response.body {
                    ResponseBody::Text { text } => Some(text.clone()),
                    ResponseBody::Empty => Some(String::new()),
                    _ => None,
                },
                time_ms: response.timing.total_ms,
                size: response.size,
            }),
            variables: merged(&res.scopes),
            data: x.data.clone(),
            info,
        };
        let post = run_script(scripts.post_response.clone(), input).await;
        runtime.apply(&x.workspace_key, &post.vars);
        out.post_script = Some(post);
    }
    out.response = Some(response);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::request_doc::Scripts;
    use crate::secrets::{MemoryBackend, StorageMode};
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    struct Fixture {
        _dir: tempfile::TempDir,
        dir: PathBuf,
        engine: HttpEngine,
        secrets: Arc<SecretStore>,
        oauth: OAuthManager,
        runtime: RuntimeVars,
    }

    fn fixture(base_url: &str) -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_path_buf();
        std::fs::write(
            dir.join("api-client.json"),
            format!(
                r#"{{ "id": "ws", "name": "W", "variables": [ {{ "name": "baseUrl", "value": "{base_url}" }} ] }}"#
            ),
        )
        .unwrap();
        Fixture {
            _dir: tmp,
            dir,
            engine: HttpEngine::new(),
            secrets: Arc::new(SecretStore::with_backend(
                Box::new(MemoryBackend::default()),
                StorageMode::Session,
            )),
            oauth: OAuthManager::new(),
            runtime: RuntimeVars::default(),
        }
    }

    fn request(url: &str, scripts: Scripts) -> SendRequest {
        serde_json::from_value::<SendRequest>(serde_json::json!({
            "requestId": "r1",
            "method": "POST",
            "url": url,
            "body": { "type": "json", "text": "{\"a\":1}" },
            "name": "Login",
        }))
        .map(|mut r| {
            r.scripts = scripts;
            r
        })
        .unwrap()
    }

    impl Fixture {
        fn exec(&self, req: SendRequest, trusted: bool) -> Exec {
            Exec {
                workspace: self.dir.clone(),
                workspace_key: "ws".into(),
                context: RequestContext::default(),
                request: req,
                trusted,
                data: BTreeMap::new(),
                iteration: 1,
            }
        }

        async fn run(&self, x: Exec) -> SendOutcome {
            execute(&self.engine, &self.secrets, &self.oauth, &self.runtime, x).await
        }
    }

    #[tokio::test]
    async fn scripts_chain_requests_through_runtime_variables() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/login"))
            .and(header("x-trace", "abc"))
            .respond_with(ResponseTemplate::new(200).set_body_string(r#"{"token":"T-42"}"#))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/me"))
            .and(header("authorization", "Bearer T-42"))
            .respond_with(ResponseTemplate::new(200).set_body_string("me"))
            .mount(&server)
            .await;
        let f = fixture(&server.uri());

        let login = request(
            "{{baseUrl}}/login",
            Scripts {
                pre_request: "req.method = 'PUT'; req.setHeader('X-Trace', vars.get('trace') || 'abc');".into(),
                post_response: "test('ok', () => expect(res.status).to.equal(200)); vars.set('token', res.json().token);".into(),
            },
        );
        let out = f.run(f.exec(login, true)).await;
        assert!(out.error.is_none(), "{:?}", out.error);
        assert_eq!(out.response.as_ref().unwrap().status, 200);
        assert!(out.post_script.as_ref().unwrap().tests[0].passed);
        assert!(!out.failed());
        assert_eq!(f.runtime.get("ws")["token"], "T-42");

        let mut me = request("{{baseUrl}}/me", Scripts::default());
        me.method = "GET".into();
        me.body = Body::None;
        me.headers = vec![crate::model::KeyValue {
            key: "Authorization".into(),
            value: "Bearer {{token}}".into(),
            enabled: true,
        }];
        let out = f.run(f.exec(me, false)).await;
        assert_eq!(out.response.unwrap().status, 200, "runtime variable used");
        assert!(!out.scripts_skipped, "no scripts, nothing skipped");
    }

    #[tokio::test]
    async fn untrusted_scripts_are_skipped() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        let f = fixture(&server.uri());
        let req = request(
            "{{baseUrl}}/x",
            Scripts {
                pre_request: "vars.set('ran', 'yes')".into(),
                post_response: String::new(),
            },
        );
        let out = f.run(f.exec(req, false)).await;
        assert!(out.scripts_skipped);
        assert!(out.pre_script.is_none());
        assert!(out.response.is_some());
        assert!(f.runtime.get("ws").is_empty());
    }

    #[tokio::test]
    async fn pre_request_errors_stop_the_send() {
        let server = MockServer::start().await;
        let f = fixture(&server.uri());
        let req = request(
            "{{baseUrl}}/x",
            Scripts {
                pre_request: "console.log('before'); vars.set('a', '1'); throw new Error('nope');"
                    .into(),
                post_response: String::new(),
            },
        );
        let out = f.run(f.exec(req, true)).await;
        assert!(out.response.is_none());
        assert!(matches!(out.error, Some(AppError::Script(ref m)) if m.contains("nope")));
        assert_eq!(out.pre_script.as_ref().unwrap().logs[0].text, "before");
        assert!(out.failed());
        assert!(server.received_requests().await.unwrap().is_empty());
        // Variables set before the error still apply, as in Postman.
        assert_eq!(f.runtime.get("ws")["a"], "1");
    }

    #[tokio::test]
    async fn data_rows_and_failed_tests() {
        let server = MockServer::start().await;
        Mock::given(path("/users/ann"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let f = fixture(&server.uri());
        let req = request(
            "{{baseUrl}}/users/{{user}}",
            Scripts {
                pre_request: String::new(),
                post_response: "test('found', () => expect(res.status).to.equal(200)); test('data', () => expect(pm.iterationData.get('user')).to.equal('ann'));".into(),
            },
        );
        let mut x = f.exec(req, true);
        x.data = BTreeMap::from([("user".into(), "ann".into())]);
        let out = f.run(x).await;
        let post = out.post_script.as_ref().unwrap();
        assert_eq!(out.response.as_ref().unwrap().status, 404);
        assert_eq!(
            post.tests.iter().map(|t| t.passed).collect::<Vec<_>>(),
            [false, true]
        );
        assert!(out.failed());
    }

    #[test]
    fn runtime_store_set_unset_clear() {
        let r = RuntimeVars::default();
        r.apply(
            "w",
            &BTreeMap::from([
                ("a".into(), Some("1".into())),
                ("b".into(), Some("2".into())),
            ]),
        );
        r.apply("w", &BTreeMap::from([("a".into(), None)]));
        assert_eq!(r.get("w"), BTreeMap::from([("b".into(), "2".into())]));
        assert!(r.get("other").is_empty());
        r.clear("w");
        assert!(r.get("w").is_empty());
    }
}
