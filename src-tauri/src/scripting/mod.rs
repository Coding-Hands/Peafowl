//! Pre-request and post-response scripts (plan §6.5), run in QuickJS.
//!
//! Sandbox: every script gets a fresh runtime with no filesystem, process or
//! network access (QuickJS has none built in and none are added), a memory
//! cap, a stack cap and a wall-clock timeout enforced by an interrupt handler.
//! Data crosses the boundary only as JSON: the script's inputs go in, and its
//! test results, logs, variable changes and request edits come out.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use rquickjs::{Context, Error as JsError, Runtime, Value};
use serde::{Deserialize, Serialize};

use crate::model::KeyValue;

const PRELUDE: &str = include_str!("prelude.js");
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const STACK_LIMIT: usize = 1024 * 1024;
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptKind {
    Pre,
    Post,
}

/// The request as a script sees it (variables not yet substituted).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<KeyValue>,
    /// Text of a JSON/XML/text body; None for other body types.
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<crate::http::Header>,
    /// Text body; None if binary or too large.
    pub body: Option<String>,
    pub time_ms: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScriptInfo {
    pub request_name: String,
    pub iteration: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptInput {
    pub kind: ScriptKind,
    pub request: ScriptRequest,
    pub response: Option<ScriptResponse>,
    /// Every variable in scope, resolved (lowest to highest precedence merged).
    pub variables: BTreeMap<String, String>,
    /// The current iteration's data row (collection runner).
    pub data: BTreeMap<String, String>,
    pub info: ScriptInfo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub name: String,
    pub passed: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub level: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptOutcome {
    pub tests: Vec<TestResult>,
    pub logs: Vec<LogLine>,
    /// Runtime variable changes; None means unset.
    pub vars: BTreeMap<String, Option<String>>,
    /// The request after a pre-request script's edits.
    pub request: Option<ScriptRequest>,
    /// Uncaught error (syntax error, exception, timeout, out of memory).
    pub error: Option<String>,
    pub duration_ms: f64,
}

/// What the prelude's `__finish()` returns.
#[derive(Deserialize)]
struct RawOutput {
    tests: Vec<TestResult>,
    logs: Vec<LogLine>,
    vars: BTreeMap<String, Option<String>>,
    request: Option<ScriptRequest>,
}

/// Describes a thrown JavaScript value ("TypeError: x is undefined (line 3)").
fn describe_exception(value: Value<'_>) -> String {
    if let Some(obj) = value.as_object() {
        let message: Option<String> = obj.get("message").ok();
        let name: Option<String> = obj.get("name").ok();
        let stack: Option<String> = obj.get("stack").ok();
        let mut text = match (name, message) {
            (Some(n), Some(m)) if !n.is_empty() => format!("{n}: {m}"),
            (_, Some(m)) => m,
            _ => "Error".to_string(),
        };
        // QuickJS stacks look like "    at <anonymous> (script:3:5)".
        if let Some(line) = stack
            .as_deref()
            .and_then(|s| s.lines().find(|l| l.contains("script:")))
            .and_then(|l| l.split("script:").nth(1))
            .and_then(|l| l.split(':').next())
        {
            text.push_str(&format!(" (line {line})"));
        }
        return text;
    }
    if let Some(s) = value.as_string().and_then(|s| s.to_string().ok()) {
        return s;
    }
    format!("{value:?}")
}

/// Runs one script. Never panics on bad scripts: problems come back in
/// `ScriptOutcome::error`.
pub fn run(code: &str, input: &ScriptInput, timeout: Duration) -> ScriptOutcome {
    let started = Instant::now();
    let mut outcome = run_inner(code, input, timeout, started);
    outcome.duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    outcome
}

fn run_inner(
    code: &str,
    input: &ScriptInput,
    timeout: Duration,
    started: Instant,
) -> ScriptOutcome {
    let fail = |message: String| ScriptOutcome {
        error: Some(message),
        ..ScriptOutcome::default()
    };
    let runtime = match Runtime::new() {
        Ok(r) => r,
        Err(e) => return fail(format!("Could not start the script engine: {e}")),
    };
    runtime.set_memory_limit(MEMORY_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    runtime.set_interrupt_handler(Some(Box::new(move || started.elapsed() > timeout)));
    let context = match Context::full(&runtime) {
        Ok(c) => c,
        Err(e) => return fail(format!("Could not start the script engine: {e}")),
    };
    let input_json = match serde_json::to_string(input) {
        Ok(j) => j,
        Err(e) => return fail(e.to_string()),
    };

    context.with(|ctx| {
        let timed_out = || started.elapsed() > timeout;
        let js_error = |e: JsError| -> String {
            if timed_out() {
                return format!(
                    "The script ran longer than {} s and was stopped.",
                    timeout.as_secs()
                );
            }
            match e {
                JsError::Exception => {
                    let text = describe_exception(ctx.catch());
                    if text.contains("out of memory") {
                        format!(
                            "The script used more than {} MB of memory and was stopped.",
                            MEMORY_LIMIT / 1024 / 1024
                        )
                    } else {
                        text
                    }
                }
                other => other.to_string(),
            }
        };

        if let Err(e) = ctx.globals().set("__inputJson", input_json) {
            return fail(js_error(e));
        }
        if let Err(e) = ctx.eval::<(), _>(PRELUDE) {
            return fail(format!("Script API failed to load: {}", js_error(e)));
        }
        // Same line as the wrapper so reported line numbers match the editor.
        let wrapped = format!("(function () {{ {code}\n}})();");
        let script_error = ctx
            .eval_with_options::<(), _>(wrapped, {
                let mut o = rquickjs::context::EvalOptions::default();
                o.filename = Some("script".into());
                o.strict = false;
                o
            })
            .err()
            .map(js_error);

        // Collect output even after an error: tests and logs that ran count.
        let finished: Result<String, _> = if timed_out() {
            Err(JsError::Exception)
        } else {
            ctx.eval("__finish()")
        };
        let mut outcome = match finished
            .ok()
            .and_then(|json| serde_json::from_str::<RawOutput>(&json).ok())
        {
            Some(raw) => ScriptOutcome {
                tests: raw.tests,
                logs: raw.logs,
                vars: raw.vars,
                request: raw.request,
                error: None,
                duration_ms: 0.0,
            },
            None => ScriptOutcome::default(),
        };
        outcome.error = script_error;
        outcome
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(kind: ScriptKind) -> ScriptInput {
        ScriptInput {
            kind,
            request: ScriptRequest {
                method: "POST".into(),
                url: "{{baseUrl}}/orders".into(),
                headers: vec![KeyValue {
                    key: "Accept".into(),
                    value: "application/json".into(),
                    enabled: true,
                }],
                body: Some("{\"qty\":1}".into()),
            },
            response: (kind == ScriptKind::Post).then(|| ScriptResponse {
                status: 201,
                status_text: "Created".into(),
                headers: vec![crate::http::Header {
                    name: "Content-Type".into(),
                    value: "application/json".into(),
                }],
                body: Some("{\"order_id\":\"o-1\",\"items\":[1,2],\"total\":12.5}".into()),
                time_ms: 42.0,
                size: 40,
            }),
            variables: BTreeMap::from([
                ("baseUrl".into(), "https://api".into()),
                ("token".into(), "t0k".into()),
            ]),
            data: BTreeMap::from([("customer".into(), "ann".into())]),
            info: ScriptInfo {
                request_name: "Create order".into(),
                iteration: 2,
            },
        }
    }

    fn run_post(code: &str) -> ScriptOutcome {
        run(code, &input(ScriptKind::Post), DEFAULT_TIMEOUT)
    }

    #[test]
    fn plan_example_tests_pass() {
        // The illustrative syntax from plan §6.5.
        let out = run_post(
            r#"
test("Status code is 200 or 201", () => {
    expect(res.getStatus()).to.be.oneOf([200, 201]);
});
test("Response contains an order ID", () => {
    expect(res.getBody().order_id).to.exist;
});
test("fails", () => { expect(res.status).to.equal(500); });
"#,
        );
        assert_eq!(out.error, None);
        let summary: Vec<(String, bool)> = out
            .tests
            .iter()
            .map(|t| (t.name.clone(), t.passed))
            .collect();
        assert_eq!(
            summary,
            [
                ("Status code is 200 or 201".into(), true),
                ("Response contains an order ID".into(), true),
                ("fails".into(), false)
            ]
        );
        assert_eq!(
            out.tests[2].error.as_deref(),
            Some("expected 201 to equal 500")
        );
    }

    #[test]
    fn assertion_library() {
        let out = run_post(
            r#"
const b = res.json();
test("deep", () => expect(b.items).to.eql([1, 2]));
test("not", () => expect(b.total).to.not.equal(1));
test("types", () => { expect(b).to.be.an("object"); expect(b.items).to.be.an("array").with.lengthOf(2); });
test("include", () => { expect(b.items).to.include(2); expect("hello").to.include("ell"); expect(b).to.include({ total: 12.5 }); });
test("property", () => expect(b).to.have.property("order_id", "o-1"));
test("compare", () => { expect(b.total).to.be.above(10).and.below(13); expect(5).to.be.within(1, 5); });
test("match", () => expect(b.order_id).to.match(/^o-\d+$/));
test("status/header", () => { expect(res).to.have.status(201); expect(res).to.have.header("content-type", "application/json"); });
test("empty/null", () => { expect([]).to.be.empty; expect(null).to.be.null; expect(undefined).to.not.exist; });
test("keys", () => expect(b).to.have.keys("order_id", "items", "total"));
"#,
        );
        assert_eq!(out.error, None);
        let failed: Vec<_> = out.tests.iter().filter(|t| !t.passed).collect();
        assert!(failed.is_empty(), "{failed:?}");
        assert_eq!(out.tests.len(), 10);
    }

    #[test]
    fn variables_and_console() {
        let out = run_post(
            r#"
vars.set("orderId", res.json().order_id);
vars.set("count", 3);
vars.unset("stale");
console.log("token is", vars.get("token"), { a: 1 });
console.log(vars.replace("{{baseUrl}}/x/{{missing}}"));
"#,
        );
        assert_eq!(out.error, None);
        assert_eq!(out.vars.get("orderId"), Some(&Some("o-1".into())));
        assert_eq!(out.vars.get("count"), Some(&Some("3".into())));
        assert_eq!(out.vars.get("stale"), Some(&None));
        assert_eq!(out.logs[0].text, "token is t0k {\"a\":1}");
        assert_eq!(out.logs[1].text, "https://api/x/{{missing}}");
    }

    #[test]
    fn pre_request_scripts_edit_the_request() {
        let out = run(
            r#"
req.setHeader("X-Request-Id", utils.uuid());
req.setHeader("accept", "text/plain");
req.removeHeader("X-None");
req.url = req.url + "?customer=" + pm.iterationData.get("customer");
req.body = { qty: 2 };
req.method = "put";
"#,
            &input(ScriptKind::Pre),
            DEFAULT_TIMEOUT,
        );
        assert_eq!(out.error, None);
        let r = out.request.unwrap();
        assert_eq!(r.method, "PUT");
        assert_eq!(r.url, "{{baseUrl}}/orders?customer=ann");
        assert_eq!(r.body.as_deref(), Some("{\n  \"qty\": 2\n}"));
        assert_eq!(
            r.headers.iter().find(|h| h.key == "Accept").unwrap().value,
            "text/plain"
        );
        let id = &r
            .headers
            .iter()
            .find(|h| h.key == "X-Request-Id")
            .unwrap()
            .value;
        assert_eq!(id.len(), 36);
    }

    #[test]
    fn postman_shim() {
        let out = run_post(
            r#"
pm.test("status", () => pm.response.to.have.status(201));
pm.test("json", () => pm.expect(pm.response.json().order_id).to.eql("o-1"));
pm.test("ok", () => pm.response.to.be.ok);
pm.environment.set("fromPm", pm.response.code);
pm.test("unsupported", () => pm.sendRequest("https://x", () => {}));
pm.test("iteration", () => { pm.expect(pm.info.iteration).to.equal(1); expect(info.iteration).to.equal(2); expect(info.data.customer).to.equal("ann"); expect(info.apiVersion).to.equal(1); });
"#,
        );
        let results: Vec<_> = out.tests.iter().map(|t| t.passed).collect();
        assert_eq!(results, [true, true, true, false, true]);
        assert!(
            out.tests[3]
                .error
                .as_deref()
                .unwrap()
                .contains("isn't supported")
        );
        assert_eq!(out.vars.get("fromPm"), Some(&Some("201".into())));
    }

    #[test]
    fn bruno_shim() {
        let out = run_post(
            r#"
bru.setVar("orderId", res.getBody().order_id);
test("env", () => expect(bru.getEnvVar("token")).to.equal("t0k"));
test("interpolate", () => expect(bru.interpolate("{{baseUrl}}/x")).to.equal("https://api/x"));
test("headers", () => expect(res.getHeaders()["content-type"]).to.equal("application/json"));
test("process env", () => bru.getProcessEnv("HOME"));
"#,
        );
        assert_eq!(out.vars.get("orderId"), Some(&Some("o-1".into())));
        let results: Vec<_> = out.tests.iter().map(|t| t.passed).collect();
        assert_eq!(results, [true, true, true, false]);
        assert!(out.tests[3].error.as_deref().unwrap().contains("no access"));
    }

    #[test]
    fn errors_are_reported_with_line_numbers() {
        let out = run_post("const a = 1;\nnull.boom();\n");
        assert!(
            out.error.as_deref().unwrap().contains("(line 2)"),
            "{:?}",
            out.error
        );
        let syntax = run_post("this is not js");
        assert!(syntax.error.is_some());
        // Tests that ran before an error still count.
        let partial = run_post("test('first', () => {});\nthrow new Error('stop');");
        assert_eq!(partial.tests.len(), 1);
        assert!(partial.error.as_deref().unwrap().contains("stop"));
    }

    #[test]
    fn sandbox_limits() {
        let t = run(
            "while (true) {}",
            &input(ScriptKind::Pre),
            Duration::from_millis(200),
        );
        assert!(
            t.error.as_deref().unwrap().contains("longer than"),
            "{:?}",
            t.error
        );
        assert!(t.duration_ms < 2000.0);

        let m = run_post("const a = []; while (true) a.push('x'.repeat(1024 * 1024));");
        assert!(
            m.error.as_deref().unwrap().contains("memory"),
            "{:?}",
            m.error
        );

        let r = run_post("function f() { return f(); } f();");
        assert!(r.error.is_some());

        // Nothing to reach the outside world with.
        let g = run_post(
            "test('no io', () => { expect(typeof fetch).to.equal('undefined'); expect(typeof require).to.equal('undefined'); expect(typeof XMLHttpRequest).to.equal('undefined'); expect(typeof std).to.equal('undefined'); expect(typeof os).to.equal('undefined'); });",
        );
        assert!(g.tests[0].passed, "{:?}", g.tests);
    }

    #[test]
    fn async_tests_are_rejected_not_silently_passed() {
        let out = run_post("test('later', async () => { expect(1).to.equal(2); });");
        assert!(!out.tests[0].passed);
        assert!(out.tests[0].error.as_deref().unwrap().contains("Async"));
    }

    #[test]
    fn base64_helpers() {
        let out = run_post(
            "test('b64', () => { expect(btoa('user:pass')).to.equal('dXNlcjpwYXNz'); expect(atob('dXNlcjpwYXNz')).to.equal('user:pass'); expect(utils.base64('é')).to.equal('w6k='); });",
        );
        assert!(out.tests[0].passed, "{:?}", out.tests);
    }
}
