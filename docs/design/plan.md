# Open-Source, Git-Powered API Client

> This is the original product and technical plan that Peafowl was built
> from (the product was then called "CHAPI Client"). It is kept for
> context; where it differs from the app, the
> [documentation](../README.md) describes how Peafowl actually works.

## Product and Technical Implementation Plan

**Document status:** Proposed\
**Target platforms:** Windows, macOS and Linux\
**Product type:** Cross-platform desktop application\
**Deployment model:** Local-first; no mandatory application server or
hosted database\
**Licensing goal:** Permissive open-source licence, subject to
dependency and licence review

------------------------------------------------------------------------

## 1. Executive Summary

Build a modern, cross-platform desktop API development and testing
application that combines:

-   The local-first workflow of desktop API clients.
-   A capable request editor and response inspector.
-   Collections, environments, authentication, scripting and automated
    tests.
-   Git-native collaboration using private or public Git repositories.
-   OpenAPI import, export, validation and specification comparison.
-   Offline operation without requiring an application account, central
    backend or subscription.

Git repositories will be the source of truth for shared API definitions
and collections. Each developer works on a local clone and uses normal
Git workflows to share changes. The application will store local
preferences, request history and secrets separately.

The first release should focus on a dependable HTTP client, portable
collection format, secure local storage and reliable Git operations.
Advanced protocols and optional integrations can follow.

## 2. Product Principles

1.  **Local-first:** Core API requests and collection editing work
    offline.
2.  **Git-native:** Shared collections and API definitions are normal
    files in Git.
3.  **No mandatory account:** Users do not need to register with a
    central service.
4.  **No mandatory hosting:** No application server or central database
    is required.
5.  **Cross-platform:** Windows, macOS and Linux are first-class
    targets.
6.  **Portable data:** Collection files are human-readable, documented
    and versioned.
7.  **Security by default:** Secrets are kept out of Git and scripts run
    with restricted capabilities.
8.  **Interoperability:** Support common API formats and import/export
    from established tools.
9.  **Extensible architecture:** Keep protocol engines, importers,
    exporters and integrations modular.

## 3. Target Users and Primary Workflows

### 3.1 Individual developer

-   Create a local workspace.
-   Create requests and organize them into collections.
-   Configure environments and credentials.
-   Execute requests and inspect responses.
-   Save request history locally.

### 3.2 Development team using Git

-   Clone a private repository containing API collections.
-   Create or modify requests locally.
-   Review file changes and commit them.
-   Push a feature branch.
-   Use the team's existing Git hosting platform for review and merging.
-   Pull changes made by other developers.

### 3.3 API-first development team

-   Import an OpenAPI specification.
-   Generate requests from paths, operations, parameters and schemas.
-   Execute requests using example payloads.
-   Compare a newer specification with the previous version.
-   Export or update an OpenAPI document when appropriate.

------------------------------------------------------------------------

## 4. Recommended Technology Stack

| Layer | Recommended technology | Responsibility |
|---|---|---|
| Desktop shell | Tauri 2 | Native application, packaging and IPC |
| UI | React + TypeScript | Application interface |
| Build tooling | Vite | Development and frontend builds |
| Styling | Tailwind CSS | Layout and styling |
| UI components | shadcn/ui or equivalent | Accessible reusable components |
| Client state | Zustand | UI and workspace state |
| Async state | TanStack Query where useful | Async operations and caching |
| Code editor | CodeMirror 6 | JSON, scripts, headers and request bodies |
| Native backend | Rust | Networking, Git, filesystem and secure storage |
| HTTP client | reqwest | HTTP request execution |
| WebSocket | Tokio-compatible WebSocket library | WebSocket connections |
| Local database | SQLite | Request history, preferences and local metadata |
| Git | Native Git CLI initially | Clone, status, diff, commit, fetch, pull, push and merge |
| Secrets | OS credential store | Tokens, passwords and client secrets |
| Scripting | Embedded JavaScript runtime (QuickJS proposed, see §6.5) | Pre-request scripts and tests |
| OpenAPI parsing | Maintained TypeScript parser in a Web Worker (proposed, see §7.1) | Parsing, `$ref` resolution and validation |
| Frontend tests | Vitest | Unit and component tests |
| UI automation | Playwright or Tauri-compatible automation | End-to-end testing |
| Rust tests | cargo test | Backend unit and integration tests |
| CI/CD | GitHub Actions | Build, test and package releases |

### 4.1 Important implementation notes

-   Use Rust-backed HTTP execution rather than browser `fetch` so the
    application is not constrained by browser CORS behavior.
-   Do not expose arbitrary shell execution to the React frontend.
-   Keep the Git layer behind a well-defined Rust service so the
    implementation can change later.
-   Use the system Git installation for 1.0 and detect it at startup
    (see §6.6). Revisit bundling a compatible Git implementation after
    1.0 if inconsistent installations cause support problems.
-   Keep the scripting runtime isolated, with execution time and memory
    limits and no unrestricted filesystem or process access.
-   Review every dependency's licence before distribution. The
    application licence does not automatically relicense third-party
    dependencies.

------------------------------------------------------------------------

## 5. High-Level Architecture

``` text
┌──────────────────────────────────────────────────────┐
│                 React + TypeScript UI                │
│                                                      │
│  Collections   Request Editor   Response Viewer      │
│  Environments  Git Changes      OpenAPI Tools        │
│  History       Settings         Test Results         │
└─────────────────────────┬────────────────────────────┘
                          │ Tauri IPC
┌─────────────────────────▼────────────────────────────┐
│                    Rust Backend                      │
│                                                      │
│  HTTP Engine       Git Service       Script Engine   │
│  WebSocket Engine  Secret Manager    File Service    │
│  OpenAPI Services  SQLite Repository                 │
└───────────────┬───────────────────────┬──────────────┘
                │                       │
       ┌────────▼────────┐     ┌────────▼────────┐
       │ Local workspace │     │ Local SQLite    │
       │ Git repository  │     │ History/settings│
       │ Collections     │     │ Local metadata  │
       │ Environments    │     └─────────────────┘
       └────────┬────────┘
                │
       ┌────────▼────────────────────────────────────┐
       │ Git remote: GitHub / GitLab / Bitbucket /   │
       │ Gitea / Forgejo / any compatible Git server │
       └─────────────────────────────────────────────┘
```

### 5.1 Data ownership

| Data | Primary storage | Git tracked? |
|---|---|---|
| Request definitions | Workspace files | Yes |
| Collection and folder metadata | Workspace files | Yes |
| Example request bodies | Workspace files | Yes |
| Non-sensitive shared variables | Environment/config files | Yes, if explicitly configured |
| Per-user environment overrides | `*.local.json` files in the workspace | No (gitignored) |
| OpenAPI specifications | Workspace files | Yes |
| Local secret values | OS credential store | No |
| OAuth refresh tokens | OS credential store | No |
| Request history (redacted) | SQLite | No |
| Cookie jar | SQLite, or memory only if persistence is disabled | No |
| Application preferences | SQLite or local config | No |
| Window layout and recent workspaces | Local config | No |
| Temporary response data | Memory or temporary storage | No |

------------------------------------------------------------------------

## 6. Feature Scope and Priorities

Priority levels used throughout this document:

-   **P0:** Required for 1.0 and part of the foundational milestones;
    built first.
-   **P1:** Required for 1.0; built once the P0 foundation is stable.
-   **P2:** Planned after 1.0.

### 6.1 Desktop foundation — P0

-   Windows, macOS and Linux support.
-   Dark and light themes.
-   Resizable panels and persistent window layout.
-   Tab-based request editor.
-   Multiple local workspaces.
-   Collection and folder navigation.
-   Keyboard shortcuts.
-   Command palette (`Ctrl+K` / `Cmd+K`).
-   Application settings.
-   Recent workspaces.
-   Native file and folder selection.
-   Graceful handling of offline state.

### 6.2 HTTP request engine — P0

Support the following methods:

-   GET
-   POST
-   PUT
-   PATCH
-   DELETE
-   HEAD
-   OPTIONS
-   Custom methods

Request capabilities:

-   URL and path variables.
-   Query parameters.
-   Headers and header presets.
-   JSON, XML, text and binary bodies.
-   Multipart form-data.
-   URL-encoded forms.
-   File uploads.
-   Authentication configuration.
-   Redirect handling.
-   Request timeout and cancellation.
-   Proxy configuration.
-   TLS validation settings.
-   Client certificates where supported.
-   Cookie jar and cookie management.
-   Streaming response handling where practical.

Response capabilities:

-   Status code and status text.
-   Response duration.
-   Response size.
-   Response headers.
-   Cookies.
-   Pretty and raw views.
-   JSON formatting and syntax highlighting.
-   HTML, XML, text and binary views.
-   Download response body.
-   Copy response.
-   Copy as cURL.
-   Generate code snippets for selected languages.

Network behavior must be tested on all target operating systems. TLS
verification should remain enabled by default. Any option to disable
verification must be explicit and clearly warned.

### 6.3 Authentication — P0

-   No authentication.
-   Basic authentication.
-   Bearer token.
-   API key in header or query.
-   OAuth 2.0 common flows.
-   OAuth 2.0 PKCE where applicable.
-   Inherited collection/folder authentication.
-   Per-request authentication override.
-   Token refresh where supported.

Store credentials and refresh tokens in the operating system's secure
credential store. Do not write secret values into collection files or
logs by default.

### 6.4 Collections and environments — P0

-   Multiple workspaces.
-   Collections and nested folders.
-   Requests and request examples.
-   Duplicate, move and rename operations.
-   Folder-level and collection-level settings.
-   Inherited headers and authentication.
-   Request descriptions and documentation.
-   Collection and folder variables.
-   Multiple named environments.
-   Environment switching.
-   Runtime variables.
-   Import/export of workspace data.

Suggested variable precedence, to be documented and tested. Scopes are
listed from lowest to highest precedence; a variable defined in a later
scope overrides the same name in any earlier scope:

1.  Global variables.
2.  Collection variables.
3.  Environment variables.
4.  Folder variables.
5.  Request variables.
6.  Runtime variables.

The final precedence model must be deterministic. If compatibility with
Bruno or Postman is a goal, map their semantics explicitly rather than
assuming they are identical.

Example:

``` text
{{base_url}}/api/{{api_version}}/orders
```

### 6.5 Scripting and automated testing — P1

Pre-request scripts should be able to:

-   Read request details.
-   Read and set permitted variables.
-   Generate test data.
-   Prepare authentication-related values.
-   Run before request execution.

Post-response scripts should be able to:

-   Read status, headers and response body.
-   Assert expected values.
-   Set variables for subsequent requests.
-   Produce structured test results.

Illustrative syntax:

``` javascript
test("Status code is 200", () => {
    expect(res.getStatus()).to.equal(200);
});

test("Response contains an order ID", () => {
    expect(res.getBody().order_id).to.exist;
});
```

Testing features:

-   Collection runner.
-   Folder runner.
-   Iterations from JSON and CSV.
-   Test results and execution logs.
-   Stop-on-failure option.
-   Exportable test reports.

Security requirements:

-   Restricted runtime.
-   Execution timeout.
-   Memory/resource limits.
-   No unrestricted filesystem access.
-   No unrestricted process execution.
-   Explicitly controlled network access from scripts.
-   Clear separation between trusted workspace scripts and untrusted
    imported scripts.

The scripting API and compatibility layer must be documented and
versioned.

**Proposed runtime: QuickJS, embedded via the rquickjs crate.**

-   It is small, so it adds little to the installer size. A V8-based
    runtime such as deno_core would add far more.
-   It has no filesystem, process or network access unless the host
    provides it, so the sandbox is the default rather than something
    bolted on.
-   It supports memory limits and an interrupt handler, which give the
    required execution timeout and memory limits.
-   Boa (pure Rust) is the fallback if QuickJS proves unsuitable. It
    should be re-evaluated for performance and spec coverage at M7.

**Proposed script API:**

-   A native, documented API using `req`, `res` and chai-style
    `expect`, as in the example above.
-   A best-effort `pm.*` compatibility shim covering the commonly used
    subset of Postman's API (variables, `pm.test`, `pm.expect`,
    `pm.response`), so imported Postman collections keep working where
    possible.
-   Calls the shim does not support are reported in the import report
    and fail the script with a clear error instead of being silently
    ignored.
-   Scripts in imported collections are treated as untrusted until the
    user reviews and enables them.

### 6.6 Git integration — P0

Git is a central product capability, not an optional cloud-sync feature.

Operations:

-   Clone repository.
-   Connect an existing local repository.
-   Configure one or more remotes.
-   View working tree status.
-   View file diffs.
-   Stage and unstage changes.
-   Commit with message.
-   Fetch.
-   Pull.
-   Push.
-   Create, switch and delete branches.
-   Browse commit history.
-   Merge branches.
-   Detect and resolve conflicts.
-   Show remote tracking status.
-   Configure SSH and HTTPS authentication.
-   Support personal access tokens through secure storage.

Providers:

-   GitHub.
-   GitLab.
-   Bitbucket.
-   Gitea.
-   Forgejo.
-   Any compatible SSH or HTTPS Git remote.

Git hosting providers should not require application-specific
integrations for basic clone, fetch, pull and push operations. Standard
Git protocols should work wherever possible.

#### Git executable

**Proposed:** For 1.0, use the system Git installation rather than
bundling one.

-   Check for Git and a minimum supported version at startup and when a
    workspace opens.
-   If Git is missing or too old, Git features are disabled with clear,
    per-OS install guidance. Non-Git features keep working.
-   Revisit bundling Git after 1.0 if missing or inconsistent Git
    installations turn out to be a common support problem.

#### Git credentials

**Proposed:** Reuse the user's existing Git setup first, and only
manage credentials in the app when the user chooses to.

-   **Default:** Git runs with the user's normal configuration,
    including credential helpers (such as Git Credential Manager),
    `ssh-agent` and `~/.ssh/config`. If `git push` works in the user's
    terminal, it works in the app.
-   **App-held tokens:** If the user enters a personal access token in
    the app, it is stored in the OS credential store. The app supplies
    it to Git through a `GIT_ASKPASS` helper (the app's own binary), so
    the token never appears in the remote URL, command line, Git config
    or logs.
-   **SSH key passphrases:** Prompted through the same askpass
    mechanism (`SSH_ASKPASS`, with `SSH_ASKPASS_REQUIRE=force` where
    the installed OpenSSH supports it) and shown in the app's UI.
-   **No hidden prompts:** Run Git with `GIT_TERMINAL_PROMPT=0` so it
    never waits on a terminal prompt the user cannot see. Every Git
    operation has a timeout and can be cancelled.

#### Git safety requirements

-   Never silently overwrite uncommitted changes.
-   Warn before destructive operations.
-   Show a diff before commit.
-   Detect conflicts before applying remote changes.
-   Preserve user changes when a pull or merge fails.
-   Provide clear recovery guidance.
-   Do not automatically commit secrets.
-   Support `.gitignore` and secret-scanning checks.
-   Keep credentials out of remote URLs, logs and repository files.

### 6.7 Import and export — P1

| Format | Import | Export |
|---|---|---|
| Postman collections | Yes | Yes, where representable |
| Bruno collections | Yes | Yes, where representable |
| OpenAPI 3.x | Yes | Yes |
| Swagger 2.0 | Yes | Optional |
| cURL | Yes | Yes |
| Insomnia | Future | Future |

Importers should report unsupported fields rather than silently discard
them. Preserve source metadata where practical.

### 6.8 Advanced protocols — P2

-   GraphQL editor with query variables.
-   WebSocket client and message history.
-   Server-Sent Events.
-   gRPC.
-   MQTT, if justified by user demand.

These should follow a stable HTTP client release.

------------------------------------------------------------------------

## 7. OpenAPI Strategy

OpenAPI support is a core product capability. The application should
support importing specifications to generate executable requests and
exporting supported collection data to OpenAPI.

### 7.1 Target compatibility

| Specification | Planned support |
|---|---|
| OpenAPI 3.0 | P0 |
| OpenAPI 3.1 | P0 |
| OpenAPI 3.2 | P2, after compatibility validation |
| Swagger 2.0 | Import, P1 |
| JSON | Yes |
| YAML | Yes |

Use a maintained, version-aware parser and validator. Do not implement a
custom YAML or OpenAPI parser.

**Proposed: parse in TypeScript, perform I/O in Rust.** The Rust
ecosystem has limited OpenAPI 3.1 support, while maintained TypeScript
parsers with 3.0 and 3.1 support exist. Run parsing and validation in a
Web Worker so large documents do not block the UI. All file reads and
network fetches for external `$ref`s go through the Rust File Service
and HTTP Engine, which enforce the workspace boundary and prompt before
any network retrieval. Candidate libraries must be evaluated for 3.1
support, maintenance activity and licence before M6.

### 7.2 Import behavior

Given an OpenAPI document, generate:

-   Collections grouped by tags.
-   Requests for operations.
-   HTTP methods and paths.
-   Path and query parameters.
-   Header parameters.
-   Request body definitions.
-   Authentication requirements.
-   Request content types.
-   Example request bodies.
-   Expected response schemas.
-   Example responses.
-   Operation descriptions and IDs.
-   Server definitions and environment candidates.

Support `$ref` resolution, including local references. External
reference resolution should be explicit and secure, with protections
against unsafe file access and unexpected network retrieval.

### 7.3 Example requests

Example objects in OpenAPI should become selectable request examples in
the generated request editor.

For example:

``` yaml
paths:
  /api/orders:
    post:
      tags:
        - Orders
      summary: Create order
      operationId: createOrder
      requestBody:
        required: true
        content:
          application/json:
            examples:
              dineIn:
                summary: Dine-in order
                value:
                  customer_id: 123
                  items:
                    - product_id: 10
                      quantity: 2
```

The generated request should contain a `POST /api/orders` operation with
the `dineIn` example available as a starting payload.

### 7.4 Export behavior

Allow users to export supported collection information as OpenAPI,
including:

-   Paths and operations.
-   Parameters.
-   Request bodies.
-   Schemas where available.
-   Authentication schemes.
-   Descriptions.
-   Examples.
-   Response definitions where explicitly documented.

Not all client-specific functionality can be represented in OpenAPI.
Scripts, local secrets, runtime variables, request history and some
client settings must remain application-specific.

### 7.5 Specification synchronization and diff

A key feature should be specification comparison:

1.  Load or fetch a new OpenAPI document.
2.  Compare it with the previous version.
3.  Identify added, removed and modified operations.
4.  Identify changes to parameters, request bodies, schemas and
    security.
5.  Show a reviewable diff.
6.  Let the user selectively update generated requests.
7.  Preserve local scripts, tests, descriptions and custom request
    settings wherever possible.
8.  Record the specification version or source hash.

Do not blindly regenerate collections and overwrite developer
customizations.

### 7.6 OpenAPI validation

-   Validate imported documents.
-   Report invalid references.
-   Report unsupported features.
-   Show warnings separately from errors.
-   Preserve unknown extensions where possible.
-   Add round-trip tests for import/export.
-   Maintain fixtures covering OpenAPI 3.0, 3.1 and later supported
    versions.

------------------------------------------------------------------------

## 8. Collection File Format

The collection format should be documented, versioned, human-readable
and designed for Git diffs.

Design requirements:

-   Stable identifiers for collections, folders and requests.
-   Explicit format version.
-   Deterministic serialization.
-   Human-readable diffs.
-   Predictable ordering.
-   Forward-compatible handling of unknown fields.
-   Safe migration between format versions.
-   No secret values in tracked files by default.

The examples in this section are illustrative, not a finalized schema.
Define JSON Schemas and migration rules before implementing
persistence.

### 8.1 Workspace model

**Proposed:**

-   A **workspace** is a folder that contains an `api-client.json` file.
    Opening a folder without one offers to initialize it.
-   A workspace can sit at the root of a Git repository or in a
    subfolder of one, such as `services/orders/api/` in a monorepo. One
    repository may contain several workspaces, each with its own ID.
-   Git operations act on the repository that contains the workspace.
    The Git Changes view shows only changes inside the workspace folder
    by default, with an option to show all repository changes. Only
    files the user selects are staged.
-   A workspace does not have to be in a Git repository. Local-only
    workspaces work fully, and the Git view offers to run `git init`.
-   A workspace contains one or more **collections**. Each folder
    directly under `collections/` is a collection.

Illustrative repository layout:

``` text
api-project/
├── api-client.json
├── README.md
├── .gitignore                  # includes *.local.json
├── environments/
│   ├── development.json
│   ├── staging.json
│   ├── production.json
│   └── production.local.json   # per-user, gitignored
├── collections/
│   ├── Authentication/
│   │   ├── _collection.json
│   │   ├── Login.request.json
│   │   └── RefreshToken.request.json
│   ├── Customers/
│   │   ├── _collection.json
│   │   ├── GetCustomers.request.json
│   │   └── CreateCustomer.request.json
│   └── Orders/
│       ├── _collection.json
│       ├── GetOrders.request.json
│       └── Admin/
│           ├── _folder.json
│           └── CancelOrder.request.json
└── openapi/
    └── api.yaml
```

Illustrative `api-client.json`:

``` json
{
  "formatVersion": 1,
  "id": "0193a4f2-7a10-7c44-8b2e-5d9f13c0a6e1",
  "name": "Orders API",
  "description": "Shared requests for the Orders service"
}
```

### 8.2 Identifiers, files and ordering

**Proposed:**

-   Every workspace, collection, folder, request and environment has an
    `id` (a UUID v7) that is generated once and never changes.
-   **The ID is the identity, not the file name.** File names are
    derived from item names to keep the tree readable. Renaming an item
    renames its file, but its ID, history and references are kept.
-   Collection settings live in `_collection.json` and nested folder
    settings in `_folder.json`. These hold the name, ID, order,
    description, and inherited headers, authentication and variables.
-   **Ordering:** each item stores its own numeric `order`. New items are
    numbered with gaps (for example, steps of 1000) so an item can be
    inserted without renumbering its siblings. Ties are broken by name,
    then ID. Storing order on each item rather than as a list in the
    parent means two people adding requests to the same folder do not
    get a merge conflict.
-   One request per file, with keys written in a fixed order, so diffs
    and merge conflicts stay small and readable.

Illustrative request file:

``` json
{
  "formatVersion": 1,
  "id": "0193a4f2-8c1e-7b3a-9f4d-2e6c8a1b5d70",
  "name": "Create Order",
  "order": 2000,
  "method": "POST",
  "url": "{{base_url}}/api/orders",
  "headers": [
    {
      "key": "Content-Type",
      "value": "application/json"
    }
  ],
  "authentication": {
    "type": "bearer",
    "token": "{{access_token}}"
  },
  "body": {
    "type": "json",
    "content": {
      "customer_id": 123,
      "items": [
        {
          "product_id": 10,
          "quantity": 2
        }
      ]
    }
  }
}
```

### 8.3 Environments and secret variables

**Proposed:**

-   Each environment variable can be marked `"secret": true`. A secret
    variable's name is tracked in Git, but its value is not.
-   Secret values are stored in the OS credential store, keyed by
    workspace ID, environment ID and variable name. Each developer
    enters their own values once per machine.
-   If a tracked environment file contains a value for a variable
    marked secret, the app warns and offers to move the value into the
    credential store before the next commit.
-   **Per-user overrides:** `<environment>.local.json` files hold
    non-secret values that apply only to one developer, such as a local
    `base_url`. They are gitignored by the workspace template. A local
    override replaces the shared value at the environment scope; it
    does not add a new precedence level.

Illustrative environment file:

``` json
{
  "formatVersion": 1,
  "id": "0193a4f3-0b2d-7e81-a6c5-91f0d4e27b38",
  "name": "Production",
  "variables": [
    { "name": "base_url", "value": "https://api.example.com" },
    { "name": "client_id", "value": "orders-client" },
    { "name": "client_secret", "secret": true }
  ]
}
```

------------------------------------------------------------------------

## 9. Secret Management and Security

### 9.1 Storage rules

| Data | Storage |
|---|---|
| Request definitions | Git workspace |
| Example payloads | Git workspace |
| Non-sensitive shared variables | Git workspace, if configured |
| Per-user environment overrides | Gitignored `*.local.json` files |
| OpenAPI specifications | Git workspace |
| API keys and passwords | OS credential store |
| OAuth refresh tokens | OS credential store |
| Request history (redacted) | SQLite |
| Cookie jar | SQLite, or memory only |
| Application preferences | SQLite or local config |
| Temporary response data | Memory or temporary storage |

### 9.2 Secret references

A request may reference:

``` text
{{base_url}}
{{client_id}}
{{client_secret}}
{{access_token}}
```

The workspace may define variable names and non-sensitive defaults.
Secret values should be resolved from local secure storage or runtime
context. See §8.3 for how secret variables are marked and stored.

### 9.3 Security checklist

-   Use the operating system's secure credential facilities.
-   Never commit secret values by default.
-   Redact sensitive headers and values from logs.
-   Provide `.gitignore` templates.
-   Warn about likely secrets before commits.
-   Avoid including secrets in exported files unless explicitly
    requested.
-   Validate TLS certificates by default.
-   Restrict script capabilities.
-   Protect external OpenAPI reference resolution.
-   Sanitize imported content and display untrusted descriptions safely.
-   Document how local encryption and credential storage work on each
    OS.

### 9.4 Request history and cookies

Request history records resolved requests, so without care it would
store tokens, passwords and secret variable values in plain SQLite.

**Proposed:**

-   **Redact before writing.** The values of secret variables, auth
    credentials, and sensitive headers are replaced with a placeholder
    before a history entry is saved. Sensitive headers include
    `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`,
    plus a user-configurable list.
-   Request and response bodies are stored only up to a configurable
    size limit. Secrets inside arbitrary bodies cannot be reliably
    detected, so the documentation must say this plainly.
-   History has a configurable retention limit (by count and age), a
    "clear history" action, and a per-workspace option to turn history
    off.
-   **Cookie jar:** kept per workspace and environment, never written
    to Git, and clearable from the UI. Users can choose session-only
    cookies that are never written to disk.

### 9.5 Credential store availability

The OS credential store is Windows Credential Manager on Windows, the
Keychain on macOS and the Secret Service API (for example, GNOME Keyring
or KWallet) on Linux. The Secret Service may be missing on minimal
desktops, headless machines and WSL.

**Proposed:**

-   If no credential store is available, secrets are kept in memory for
    the current session only, and the UI shows a persistent warning
    that they will not be saved.
-   Secrets are never written to a plain-text fallback file.
-   An encrypted file vault unlocked by a user passphrase can be
    considered after 1.0 if session-only storage proves too limiting.

------------------------------------------------------------------------

## 10. User Interface and Experience

The interface should be a polished developer tool with a keyboard-first
workflow.

### 10.1 Main layout

``` text
┌────────────────────────────────────────────────────────────┐
│ Workspace       Environment       Git Status      Settings │
├────────────────┬───────────────────────────────────────────┤
│                │ Request Tab 1   Request Tab 2              │
│ Collections    ├───────────────────────────────────────────┤
│                │ POST  {{base_url}}/api/orders      SEND    │
│  Authentication├───────────────────────────────────────────┤
│  Customers     │ Params | Headers | Auth | Body | Scripts   │
│  Orders        │                                           │
│                │ Request editor                            │
│ Environments   │                                           │
│ History        ├───────────────────────────────────────────┤
│ Git Changes    │ Pretty | Raw | Headers | Cookies | Tests   │
│                │                                           │
│                │ Response viewer                           │
└────────────────┴───────────────────────────────────────────┘
```

### 10.2 Request editor tabs

-   Params.
-   Headers.
-   Authorization.
-   Body.
-   Scripts.
-   Tests.
-   Settings.

### 10.3 Response viewer tabs

-   Pretty.
-   Raw.
-   Preview.
-   Headers.
-   Cookies.
-   Test Results.

### 10.4 UX details

-   Keyboard-first navigation.
-   Command palette (`Ctrl+K` / `Cmd+K`).
-   Resizable panels.
-   Multiple request tabs.
-   Clear unsaved-change indicators.
-   Environment selector always visible.
-   Git status visible without being intrusive.
-   Useful empty states and onboarding.
-   Accessible keyboard navigation and focus states.
-   Dark and light themes.

------------------------------------------------------------------------

## 11. Development Milestones

The project should be delivered incrementally. A usable HTTP client
should exist before advanced collaboration and protocol features are
attempted.

| Milestone | Scope | Priority |
|---|---|---|
| M1 | Tauri shell, React UI, settings and workspace navigation | P0 |
| M2 | Rust HTTP engine and request/response editor | P0 |
| M3 | Collections, folders and environments | P0 |
| M4 | Authentication and secure secret storage | P0 |
| M5 | Git clone, status, diff, commit, pull and push | P0 |
| M6 | OpenAPI 3.0/3.1 import and request generation | P0 |
| M7 | Scripting, assertions and collection runner | P1 |
| M8 | Postman/Bruno/cURL import and export | P1 |
| M9 | OpenAPI export, validation and specification diff | P1 |
| M10 | GraphQL, WebSocket and other protocols | P2 |
| M11 | Packaging, signing, notarization, auto-update and release automation | P0 |

### 11.1 Indicative timeline

For one capable developer working full-time:

| Work area | Estimate |
|---|---|
| Architecture and desktop shell | 1 week |
| HTTP engine and request editor | 2–3 weeks |
| Collections and environments | 2 weeks |
| Authentication and secrets | 1–2 weeks |
| Git integration | 2–3 weeks |
| OpenAPI import/export foundations | 2–3 weeks |
| Scripting and tests | 2–3 weeks |
| Import/export compatibility | 1–2 weeks |
| UI polish and cross-platform testing | 2 weeks |

**Indicative first substantial release:** approximately 15–21 weeks,
depending on the depth of compatibility, testing and feature scope.
This total excludes M11 (packaging, signing, notarization and release
automation), which is required for 1.0, and M10 (advanced protocols,
P2). Both, along with broad compatibility work, will extend this
estimate.

------------------------------------------------------------------------

## 12. Release Strategy

### Alpha

-   Desktop shell.
-   Basic HTTP methods.
-   Request and response editor.
-   Local collections.
-   Basic environments.

### Beta

-   Authentication.
-   Secure secret storage.
-   Git clone, commit, pull and push.
-   Private Git provider support through standard Git.
-   OpenAPI import.
-   Import from common API clients.

### Release Candidate

-   Scripting and tests.
-   Git conflict handling.
-   OpenAPI export and diff.
-   Cross-platform packaging.
-   Security review.
-   Performance and reliability testing.

### Version 1.0

-   Stable collection format.
-   Stable HTTP request engine.
-   Reliable Git workflows.
-   Scripting, assertions and collection runner.
-   OpenAPI 3.0/3.1 support.
-   Secret management.
-   Windows, macOS and Linux releases.
-   Documented migration and backup procedures.

------------------------------------------------------------------------

## 13. Testing and Quality Strategy

### 13.1 HTTP engine

Test:

-   All supported methods.
-   Query and path parameters.
-   Header handling.
-   All supported body types.
-   Redirects.
-   Timeouts and cancellation.
-   Large responses.
-   Streaming.
-   Proxy behavior.
-   TLS and client certificates.
-   Cookies.
-   Authentication.

### 13.2 Git

Test:

-   Public and private clone.
-   HTTPS and SSH authentication.
-   Commit and push.
-   Fetch and pull.
-   Branch switching.
-   Merge conflicts.
-   Uncommitted changes during pull.
-   Interrupted network operations.
-   Missing Git executable.
-   Invalid repository.
-   Multiple remotes.

### 13.3 OpenAPI

Maintain fixture documents for:

-   OpenAPI 3.0.
-   OpenAPI 3.1.
-   Supported 3.2 documents after implementation.
-   JSON and YAML.
-   Local and external references.
-   Security schemes.
-   Multiple examples.
-   Multipart requests.
-   Complex schemas and compositions.
-   Invalid specifications.
-   Unknown vendor extensions.

Test import/export round trips and ensure unsupported features are
reported rather than silently lost.

### 13.4 Cross-platform

Run CI on:

-   Windows.
-   macOS.
-   Linux.

Test filesystem differences, credential storage, Git availability, path
handling, installers, updates and native networking behavior.

------------------------------------------------------------------------

## 14. Licensing and Distribution

The intended application licence should be permissive, such as MIT,
subject to a full dependency and licence review.

Requirements:

-   Publish source code.
-   Publish the collection format specification.
-   Avoid mandatory cloud services.
-   Avoid feature restrictions based on subscription.
-   Preserve all required third-party notices.
-   Maintain a software bill of materials where practical.
-   Review native libraries and bundled binaries.
-   Use independent product branding and check trademark availability
    before public release.

Possible distribution:

| Platform | Package |
|---|---|
| Windows | MSI / NSIS installer, Authenticode-signed |
| macOS | DMG, signed and notarized |
| Linux | AppImage / DEB / RPM |

Use automated release builds. macOS signing and notarization require
appropriate Apple developer credentials. Windows builds should be
Authenticode-signed to avoid SmartScreen warnings, which requires a
code-signing certificate or a cloud signing service. Budget for both
before the first public release.

### 14.1 Updates

**Proposed:** Use the Tauri updater plugin with signed update artifacts
and an update manifest published on GitHub Releases. This needs no
application server, so it fits the no-mandatory-hosting principle.

-   The updater signing key is a release secret. Store it in CI secrets
    and keep an offline backup, because losing it breaks the update
    path for existing installs.
-   The app checks for updates and asks before installing. Users can
    turn update checks off.
-   DEB and RPM installs are updated through the system package manager
    instead of the in-app updater.

### 14.2 Telemetry and crash reporting

**Proposed:** No telemetry by default. Crash reports are written
locally, and the user can choose to review them and send them or
attach them to an issue. Any future usage analytics must be opt-in,
documented and possible to disable completely.

------------------------------------------------------------------------

## 15. Explicit Non-Goals for Version 1

Avoid these until the core desktop application is stable:

-   Centralized cloud synchronization.
-   Mandatory user accounts.
-   Hosted workspace management.
-   Central application database.
-   Enterprise SSO and centralized RBAC.
-   Hosted mock servers.
-   AI features.
-   Complex team administration.
-   Custom Git hosting.
-   Every possible API protocol.

Git hosting providers already supply repository permissions, review
workflows and identity management. The application should integrate with
those systems rather than recreate them.

------------------------------------------------------------------------

## 16. Key Architectural Decisions to Finalize Before Coding

| Decision | Proposed direction | Details |
|---|---|---|
| Desktop framework | Tauri 2 | §4 |
| UI framework | React + TypeScript | §4 |
| Workspace model | Folder with `api-client.json`, at a repository root or in a subfolder | §8.1 |
| Collection format | Own documented, versioned JSON format with stable IDs | §8 |
| Environment secrets | `secret` flag; values in OS store; `*.local.json` overrides | §8.3 |
| Git implementation | System Git CLI behind a Rust abstraction; no bundled Git in 1.0 | §6.6 |
| Git credentials | Reuse the user's Git setup; app-held tokens via `GIT_ASKPASS` | §6.6 |
| HTTP engine | Rust reqwest | §4 |
| WebSocket engine | Tokio-compatible library | §4 |
| Scripting | QuickJS (via rquickjs) with a native API and a partial `pm.*` shim | §6.5 |
| Local database | SQLite for history, cookies and preferences only | §5.1 |
| History | Redacted before storage, with configurable retention | §9.4 |
| Secret storage | OS-native credential store; session-only fallback | §9.5 |
| OpenAPI | Maintained TypeScript parser in a Web Worker; I/O via Rust | §7.1 |
| Updates | Tauri updater with GitHub Releases | §14.1 |
| Telemetry | None by default; crash reports local and opt-in | §14.2 |
| Collaboration | Standard Git remotes and branches | §6.6 |
| Licensing | Permissive open-source licence after dependency review | §14 |

Directions marked "Proposed" in this document should be confirmed or
changed before M1. The workspace model, collection format and
environment secrets in particular determine the on-disk format and are
expensive to change later.

### Recommended implementation order

1.  Finalize the collection data model and file format.
2.  Define the Rust service interfaces and Tauri IPC contracts.
3.  Build and test the Rust HTTP engine.
4.  Implement local workspace and collection persistence.
5.  Build the React request editor and response viewer.
6.  Add environments and authentication.
7.  Implement the Git service and safe synchronization workflows.
8.  Add OpenAPI import and request generation.
9.  Add scripting and automated tests.
10. Complete export, compatibility, security and cross-platform release
    work.

The collection format and Git behavior should be designed before
extensive UI development. These decisions determine whether the
application remains portable, reviewable and easy to collaborate on.

------------------------------------------------------------------------

## 17. Definition of Success

The first stable release should allow a developer to:

1.  Install the application on Windows, macOS or Linux.
2.  Open it without creating an account.
3.  Clone a private Git repository.
4.  Import an OpenAPI specification or create a collection manually.
5.  Select an environment and configure local secrets.
6.  Execute API requests and inspect responses.
7.  Run scripts and assertions.
8.  Review collection changes.
9.  Commit and push changes to a private remote.
10. Have another developer pull those changes and continue working.

**The central product promise:** A capable, open-source desktop API
client that works offline, supports private Git collaboration and
OpenAPI, and does not require a hosted application backend or per-user
subscription.
