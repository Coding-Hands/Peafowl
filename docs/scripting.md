# Scripting API

**API version 1** (`info.apiVersion === 1`). Changes that could break existing
scripts will increase this number and be listed at the end of this page.

Requests can have two scripts, edited in the request's **Scripts** tab and
saved in the request file under `scripts` (one array element per line, so Git
diffs show changed lines):

- **Pre-request** runs before the request is sent. It can read and change the
  request and set variables. If it throws, the request is not sent.
- **Post-response** runs after the response arrives. It can read the response,
  run tests and set variables for later requests.

```javascript
// Post-response
test("Status code is 200 or 201", () => {
  expect(res.getStatus()).to.be.oneOf([200, 201]);
});

test("Response contains an order ID", () => {
  expect(res.getBody().order_id).to.exist;
});

vars.set("orderId", res.json().order_id);
```

## Sandbox and trust

Scripts run in an embedded QuickJS engine with:

- no file system, process or network access (`fetch`, `require`,
  `XMLHttpRequest` and `pm.sendRequest` don't exist or throw);
- a 5 second time limit and a 64 MB memory limit per script;
- synchronous execution only: `async` test functions fail with a clear message.

Scripts can read every variable in scope, including secret values, and can put
them in the request. So a workspace's scripts only run once you **trust** the
workspace on this computer: use the banner in the Scripts tab, the response
area or the runner, **Workspace settings → Scripts**, or the command palette.
Workspaces you create in the app are trusted automatically; cloned or opened
ones are not. Trust is a local setting and is never written to the workspace.

## Variables

Variables resolve with this precedence (lowest first):

workspace → collection → environment → folders (outer to inner) → request →
data row (collection runner) → runtime

**Runtime variables** are what scripts set. They live in memory for the
current session, per workspace, are never saved to disk, and override every
other level. Clear them with **Clear runtime variables** (command palette, or
the request's Vars tab).

| Call | Description |
| --- | --- |
| `vars.get(name)` | Value of a variable in scope (all levels merged), or `undefined`. |
| `vars.has(name)` | Whether the variable is in scope. |
| `vars.set(name, value)` | Sets a runtime variable. Non-strings are stored as JSON text (`3` → `"3"`). |
| `vars.unset(name)` | Removes a runtime variable (the value from other levels applies again). |
| `vars.all()` | Object of every variable in scope. |
| `vars.replace(text)` | Substitutes `{{variables}}` in `text`; unknown names are left as is. |

Variables set by a pre-request script are used for that same request.

## Request (`req`)

In a pre-request script, changes to `req` change what is sent. Values still
contain `{{variables}}`; they are substituted after the script runs. Headers
include those inherited from the collection and folders.

| Member | Description |
| --- | --- |
| `req.method` | Get or set the method (set values are upper-cased). |
| `req.url` | Get or set the URL. |
| `req.headers` | Object of enabled headers, keys lower-cased (read-only copy). |
| `req.getHeader(name)` | Header value, case-insensitive. |
| `req.setHeader(name, value)` | Adds or replaces a header. |
| `req.removeHeader(name)` | Removes a header. |
| `req.body` | Get or set the body text for JSON, XML and text bodies (`null` for others). Setting an object stores it as formatted JSON. Other body types can't be changed. |
| `req.name` | The request's name. |
| `req.getMethod()`, `req.getUrl()`, `req.setUrl(url)`, `req.getBody()` | Function-style equivalents. |

## Response (`res`, post-response only)

| Member | Description |
| --- | --- |
| `res.status`, `res.statusText` | Status code and reason. |
| `res.headers` | Object of headers, keys lower-cased; repeated headers are joined with `, `. |
| `res.getHeader(name)` | Header value, case-insensitive. |
| `res.body`, `res.text()` | Body text (`null` for binary or very large bodies). |
| `res.json()` | Parsed JSON body (throws if it isn't JSON). |
| `res.getBody()` | Parsed JSON if possible, otherwise the text. |
| `res.time`, `res.getResponseTime()` | Total time in milliseconds. |
| `res.size` | Body size in bytes. |
| `res.getStatus()` | Status code. |

## Tests and assertions

`test(name, fn)` runs `fn` and records a passed or failed test. Tests that
ran before an uncaught error still count.

`expect(value)` supports a chai-style subset:

- Chains (no effect): `to`, `be`, `been`, `is`, `that`, `which`, `and`, `has`,
  `have`, `with`, `at`, `of`, `does`; modifiers `not` and `deep`.
- Equality: `equal(v)` (strict; deep with `.deep`), `eql(v)` (deep).
- Flags: `ok`, `true`, `false`, `null`, `undefined`, `exist`, `empty`.
- Types: `a(type)` / `an(type)` — `"string"`, `"number"`, `"boolean"`,
  `"object"`, `"array"`, `"null"`, `"undefined"`.
- Content: `include(item)` (substring, array element, or object subset),
  `property(name[, value])`, `keys(...names)`, `lengthOf(n)`, `match(regex)`,
  `string(substring)`, `oneOf(list)`.
- Numbers: `above` / `gt`, `below` / `lt`, `least` / `gte`, `most` / `lte`,
  `within(low, high)`.
- Responses: `expect(res).to.have.status(200)`,
  `expect(res).to.have.header("content-type"[, value])`.

Also available: `expect.fail(message)` and `assert(condition, message)`.

## Other globals

| Name | Description |
| --- | --- |
| `console.log/info/warn/error/debug` | Output shown in the response's Console tab and the runner (up to 500 lines per script). |
| `info.apiVersion` | `1`. |
| `info.requestName` | The request's name. |
| `info.iteration` | Runner iteration, from 1 (always 1 when sending a single request). |
| `info.data` | The runner's current data row (read-only; empty outside the runner). |
| `info.phase` | `"pre-request"` or `"post-response"`. |
| `utils.uuid()` | Random UUID (for test data; not cryptographically secure). |
| `utils.randomInt(min, max)` | Random integer, inclusive. |
| `utils.timestamp()` | Unix time in seconds. |
| `utils.base64(text)` | Base64 of the UTF-8 text. |
| `btoa`, `atob` | Latin-1 Base64, as in browsers. |

## Postman compatibility

A best-effort `pm` object covers the commonly used subset of Postman's API so
existing scripts keep working where possible:

- `pm.test`, `pm.expect`
- `pm.variables`, `pm.environment`, `pm.collectionVariables`, `pm.globals`:
  `get`, `set`, `has`, `unset`, `replaceIn`, `toObject`. All of them read every
  scope and **write runtime variables** (they don't modify files).
- `pm.iterationData`: `get`, `has`, `toObject`.
- `pm.response`: `code`, `status`, `responseTime`, `responseSize`, `json()`,
  `text()`, `headers.get/has/toObject`, `to.have.status()`,
  `to.have.header()`, `to.be.ok`, `to.be.success`.
- `pm.request`: `url`, `method`, `headers.add/upsert/remove/get`.
- `pm.info`: `requestName`, `iteration` (from 0, as in Postman), `eventName`.

These fail with an error instead of being silently ignored:
`pm.sendRequest`, `pm.cookies`, `pm.visualizer`,
`pm.execution.setNextRequest` and `postman.setNextRequest`.

## Bruno compatibility

A `bru` object covers Bruno's variable calls: `bru.getVar`, `setVar`,
`hasVar`, `deleteVar`, `getEnvVar`, `setEnvVar`, `getCollectionVar`,
`getFolderVar`, `getRequestVar`, `getGlobalEnvVar`, `setGlobalEnvVar` and
`interpolate`. As with `pm`, every getter reads all scopes and every setter
writes runtime variables. `req.setMethod`, `req.getHeaders`, `req.setBody`
and `res.getHeaders` are also available.

These fail with an error: `bru.getProcessEnv`, `bru.sendRequest`,
`bru.setNextRequest`, `bru.sleep` and `bru.runner.*`.

When a Bruno collection is imported, `res.body` (Bruno's parsed body) is
rewritten as `res.getBody()`, and `assert` blocks and `vars:post-response`
become `test()` and `vars.set()` code in the post-response script.

## Collection runner

Right-click a collection or folder and choose **Run…** (or use the command
palette). The runner sends every request under it, in tree order and as saved
on disk, using the selected environment:

- a number of iterations, or one iteration per row of a CSV file (first row is
  the header) or a JSON file (an array of objects). Each row's values are
  variables (`{{column}}`) and available as `info.data` and
  `pm.iterationData`;
- an optional delay between requests and **Stop on first failure**;
- live results with tests and console output, filterable to failures;
- reports exported as JSON or JUnit XML (for CI dashboards). Reports contain
  URLs, status codes, test results and console output, but no response bodies
  or variable values.

A request fails in the runner if it gets no response, a script throws, or a
test fails.

## Changes

- **Version 1**: first version. The `bru` shim and the `req`/`res`
  accessors listed above were added later without breaking changes.
