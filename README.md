<p align="center"><img src="assets/brand/peafowl.svg" width="128" alt=""></p>

<h1 align="center">Peafowl</h1>

An open-source, local-first desktop API client. Collections are plain files
designed to live in Git, so teams collaborate with the Git hosting they
already use. No account, server or subscription is required.

> **Status:** early development, milestone M11 (packaging and release automation). The product and technical plan is in
> [api_client_product_technical_plan.md](api_client_product_technical_plan.md).

## What works today

**Workspaces (M1)**

- Open a workspace folder, or initialize a new one (`api-client.json`,
  `collections/`, `environments/`, `.gitignore` entry for `*.local.json`).
- Browse collections, folders and requests from disk, sorted as described in
  plan §8.2. Malformed files show as warnings instead of hiding the workspace.
- Command palette, recent workspaces, light/dark/system theme, resizable
  panels, and window size and position remembered between runs.

**Requests and responses (M2)**

- Requests run in Rust (reqwest), not the webview, so browser CORS rules
  don't apply. TLS uses the operating system's trusted certificates, and the
  system proxy is used automatically.
- Any HTTP method, including custom ones. Query parameters (kept in sync with
  the URL), headers that can be switched off individually, and JSON, XML,
  text, URL-encoded form, multipart (with files) and binary-file bodies.
- Per-request timeout (default 30 s), redirect following and certificate
  verification, with a clear warning when verification is off.
- Send and cancel at any time. Errors are classified as timeout, connection,
  TLS, invalid request or unresolved variables, with readable messages.
- Response status, time (and time to first byte), size, HTTP version, headers,
  parsed cookies, and pretty or raw bodies with syntax highlighting. Binary
  and very large bodies can be saved to a file. Response bodies are capped at
  100 MB.
- Save edits to request files (`Mod+S`). Fields the app doesn't edit,
  including unknown fields from newer versions, are preserved, and keys are
  written in a fixed order for clean diffs. Unsaved changes are marked on
  tabs, and the app asks before discarding them (closing a tab, switching
  workspace or quitting).
- Scratch requests (`Mod+N`) for quick one-off calls.
- Generate code for the current request: cURL, JavaScript `fetch`, Python
  `requests`.
- Numbers are never rounded: large integers and long decimals in JSON bodies
  are kept exactly as typed, both on disk and in pretty-printed responses.

**Collections, variables and environments (M3)**

- Create, rename, duplicate, move, reorder and delete collections, folders
  and requests from the tree's context menu or keyboard. IDs never change;
  file names follow display names. Deleting moves items to the OS trash.
  Open tabs, including ones with unsaved edits, follow renames and moves.
- Collection and folder settings: description, headers inherited by every
  request inside (a deeper level replaces a header of the same name), and
  variables. Workspace settings hold workspace-wide variables. Requests have
  their own variables and a description.
- `{{variables}}` resolve in Rust with this precedence, lowest to highest:
  workspace → collection → environment → folders (outer to inner) → request
  → runner data row → runtime variables set by scripts.
- Environments in `environments/*.json`, switched from the top bar (your
  choice is remembered on this computer only). Variables can have:
  - a shared value, committed to Git;
  - a local override, saved in the gitignored `<name>.local.json`;
  - or be marked **secret**: the name is committed, the value is stored in
    the OS credential store (Windows Credential Manager, macOS Keychain,
    Secret Service on Linux) and never written to the workspace. If no
    credential store is available, secrets are kept for the session only.
    A secret value found in a committed file is flagged and moved to the
    credential store on save.
- The editor shows the resolved URL, inherited headers, every variable in
  scope with where it comes from (secrets masked), and which variables are
  undefined.

**Authentication (M4)**

- Basic, Bearer token, API key (header or query parameter) and OAuth 2.0.
- Set auth on a collection or folder and every request inside inherits it;
  a request can override it or turn it off. An explicit `Authorization`
  header on the request still wins.
- OAuth 2.0:
  - **Authorization code with PKCE**: "Get new access token" opens your
    browser to sign in, and the app receives the redirect on a loopback
    address (`http://127.0.0.1:<port>/callback`, or a fixed loopback URI
    you register with the provider). The app never sees your password.
  - **Client credentials**: tokens are fetched automatically when you send.
  - Tokens live in the OS credential store (per environment), are renewed
    with the refresh token when they expire, and can be cleared.
- Credential fields warn when a value is typed in directly (it would be
  committed to Git) and offer **Move to secret variable**, which stores it
  as a secret in the selected environment and replaces it with
  `{{variable}}`.
- Generated code includes the request's auth.

**Git (M5)**

- Uses your installed Git (2.25 or newer), so behaviour matches your
  terminal: same config, credential helper, SSH agent and hooks.
- Source control tab (top-bar branch button or the palette): changes in this
  workspace (or the whole repository), stage, unstage, discard (new files go
  to the trash), diffs, commit, history, ahead/behind, fetch, pull, push,
  switch and create branches. Initialize a repository, or clone one from the
  welcome screen.
- Safe by default: pull only fast-forwards; merging diverged branches is an
  explicit button, and a conflicted merge can be aborted. Git's own refusal
  to overwrite local changes is shown as-is. Network operations time out and
  can be cancelled, and Git never waits on a hidden prompt.
- Before each commit, staged changes are scanned for likely secrets (private
  keys, cloud and GitHub tokens, JWTs, credentials typed into auth fields,
  secret values in environment files, `*.local.json` files). Findings need
  an explicit "Commit anyway".
- Optional access tokens per HTTPS host (Settings), stored in the OS
  credential store and passed to Git through `GIT_ASKPASS`, never in URLs.
- New workspaces get a `.gitattributes` rule keeping JSON files LF, so diffs
  stay clean across Windows, macOS and Linux.

**OpenAPI import (M6)**

- Import OpenAPI 3.0 and 3.1 (YAML or JSON) from a file or URL; Swagger 2.0
  is converted. 3.2 imports with a warning.
- Preview first: title, version, operation count, servers, validation
  problems, and a list of anything that won't be imported.
- Creates a collection with a folder per tag and a request per operation:
  path parameters become request variables, required query parameters go in
  the URL (optional ones are listed in the request's Docs), header
  parameters become headers, and bodies come from the spec's examples or are
  generated from the schema. Named examples can be loaded from the Body tab.
- Security schemes map to Basic, Bearer, API key and OAuth 2.0 auth, on the
  collection or per operation, using `{{variables}}` for credentials.
- Servers set `{{baseUrl}}` and can become environments.
- External `$ref`s: files only from the spec's own folder; other web hosts
  only after you confirm. Parsing runs in a background worker.
- Records the spec's version and SHA-256 on the collection (for the coming
  spec diff) and can save a self-contained copy in `openapi/`.

**Scripts, tests and the collection runner (M7)**

- Pre-request and post-response scripts in JavaScript, edited in the
  request's Scripts tab and saved in the request file (one line per array
  element, so diffs stay readable). See the
  [scripting API reference](docs/scripting.md) (API version 1).
- `req`, `res`, `vars`, `test()` and a chai-style `expect()`, plus a
  best-effort `pm.*` shim for common Postman scripts. Unsupported Postman
  calls fail with a clear error.
- Pre-request scripts can change the method, URL, headers and text bodies,
  and set variables; if one throws, the request isn't sent. Post-response
  scripts run tests and set variables for later requests. Results appear in
  the response's Tests and Console tabs.
- Runtime variables set by scripts stay in memory for the session (per
  workspace), override every other level, and are never saved.
- Sandboxed: QuickJS with no file, process or network access, a 5 s time
  limit and a 64 MB memory limit per script.
- Scripts only run in workspaces you trust on this computer. Workspaces you
  create are trusted; cloned or opened ones show a banner until you review
  and trust them.
- Collection and folder runner: every request in tree order, a number of
  iterations or one per row of a CSV or JSON data file, optional delay,
  stop on first failure, live results, and JSON or JUnit XML reports.

**Postman, Bruno and cURL (M8)**

- Import Postman Collection v2.0/v2.1 files and Postman environment files,
  Bruno collection folders, and cURL commands (bash, Windows cmd or
  PowerShell; paste one straight into a URL field to fill in the request).
- Export a collection or folder as a Postman v2.1 collection or a Bruno
  collection folder, optionally with environments (never secret values).
  Copy any request as cURL from the tree.
- Nested folders, headers, path variables, bodies, auth, variables, scripts
  and environments carry over. Bruno assertions become tests.
- Every import and export lists what couldn't be carried over. Imported
  scripts don't run unless the workspace is trusted, and in a trusted
  workspace they're only imported if you choose to.
- Details: [docs/import-export.md](docs/import-export.md).

**OpenAPI export and spec sync (M9)**

- Export a collection or folder as an OpenAPI 3.1 document (YAML or JSON),
  validated after export. Collections imported from a spec keep that spec's
  responses, components and extensions.
- Check an imported collection against a new version of its spec: review
  added, removed and changed operations, then apply selected changes. Edited
  fields, scripts and settings are kept. See
  [docs/import-export.md](docs/import-export.md).

**GraphQL, WebSocket and server-sent events (M10)**

- GraphQL body type: query and variables editors, sent as JSON.
- WebSocket requests: connect with resolved headers and auth, send saved
  messages with variables, and see a timestamped message log.
- `text/event-stream` responses are shown as they arrive and can be stopped
  without losing what was received; an Events tab lists them.
- Details: [docs/protocols.md](docs/protocols.md). gRPC and MQTT aren't
  supported.

**Packaging and updates (M11)**

- Installers for Windows (NSIS, MSI), macOS (universal DMG, signed and
  notarized when credentials are configured) and Linux (AppImage, DEB, RPM),
  built by the release workflow on a version tag.
- Signed in-app updates from GitHub Releases: checked at startup (can be
  turned off in Settings), installed only when you click Install.
- Crash reports are saved locally and never sent.
- How to release: [docs/releasing.md](docs/releasing.md). Changes:
  [CHANGELOG.md](CHANGELOG.md).

**Not yet:** resolving merge conflicts inside the app (planned for the
release candidate; use your editor for now), managing remotes, SSH key
passphrase prompts (use ssh-agent), OAuth device-code and password grants,
collection- and folder-level scripts, request history and a persistent
cookie jar, HTML preview, client certificates and manual proxy settings.

### Keyboard shortcuts

`Mod` is Ctrl on Windows and Linux, and Cmd on macOS.

| Shortcut | Action |
|---|---|
| `Mod+K` | Command palette (search requests and commands) |
| `Mod+Enter` | Send request (also `Enter` in the URL field) |
| `Mod+S` | Save request |
| `Mod+N` | New scratch request |
| `Mod+O` | Open workspace |
| `Mod+R` | Reload workspace from disk |
| `Mod+W` | Close tab |
| `Mod+,` | Settings |
| Arrow keys, `Home`, `End`, `Enter` | Navigate the collection tree |
| `F2` / `Delete` | Rename / move to trash (in the tree) |
| `Alt+↑` / `Alt+↓` | Move the selected tree item up or down |
| `Shift+F10` or the Menu key | Context menu for the selected tree item |

## Workspace layout

```text
my-api/
├── api-client.json            # workspace manifest (format version, id, name)
├── environments/
│   ├── Dev.json               # shared values; secrets marked, values not stored
│   └── Dev.local.json         # your overrides (gitignored)
├── collections/
│   └── Orders/                # each folder here is a collection
│       ├── _collection.json
│       ├── GetOrders.request.json
│       └── Admin/
│           ├── _folder.json
│           └── CancelOrder.request.json
└── .gitignore                 # includes *.local.json
```

Items have a stable `id` and an optional numeric `order`. See plan §8 for the
full proposed format.

## Development

Prerequisites: Node.js 22.12+, pnpm, Rust (stable), and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS
(on Windows: Microsoft C++ Build Tools and WebView2).

```sh
pnpm install
pnpm tauri dev          # run the app with hot reload
```

Checks (the same ones CI runs on Windows, macOS and Linux):

```sh
pnpm typecheck
pnpm test               # Vitest
pnpm build              # frontend production build (needed before cargo commands)
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Build a debug binary without installers: `pnpm tauri build --debug --no-bundle`.
Build installers for your OS: `pnpm tauri build`. Releases are built and
signed by CI; see [docs/releasing.md](docs/releasing.md).

The logo lives in `assets/brand/` as SVG: `peafowl.svg` (full logo),
`peafowl-mark.svg` (simplified for 32 px and below) and
`peafowl-app-icon.svg` (on a tile, for macOS). After changing them, run
`node scripts/icons.mjs` to regenerate `src-tauri/icons/`.

## Project structure

| Path | Contents |
|---|---|
| `src/` | React + TypeScript UI (Zustand store, components, IPC wrappers) |
| `src-tauri/src/workspace.rs` | Workspace loading and initialization (collection format) |
| `src-tauri/src/request_doc.rs` | Reading and saving `*.request.json` files |
| `src-tauri/src/http.rs` | HTTP engine: execution, cancellation, limits, error classification |
| `src-tauri/src/vars.rs` | `{{variable}}` substitution |
| `src-tauri/src/auth.rs` | Auth types, inheritance, Basic/Bearer/API key |
| `src-tauri/src/oauth.rs` | OAuth 2.0 flows (PKCE, loopback redirect), token storage and refresh |
| `src-tauri/src/sending.rs` | Applies a request's effective auth when sending |
| `src-tauri/src/git.rs` | Git CLI runner, status parsing and operations |
| `src-tauri/src/git_commands.rs` | Git commands for the UI, askpass helper |
| `src-tauri/src/secret_scan.rs` | Pre-commit secret scan |
| `src-tauri/src/openapi.rs` | Spec file and URL access for OpenAPI import |
| `src/openapi/` | OpenAPI loading, conversion and sample generation (runs in a Web Worker) |
| `src-tauri/src/scripting/` | Script sandbox (QuickJS) and the script API prelude |
| `src-tauri/src/exec.rs` | Runs a request end to end: variables, scripts, auth, HTTP; runtime variables |
| `src-tauri/src/runner.rs` | Collection runner, data files |
| `src-tauri/src/ws.rs` | WebSocket client |
| `src-tauri/src/updates.rs`, `crash.rs` | In-app updates, local crash reports |
| `scripts/` | Version bump/check, release configuration, icon generation |
| `assets/brand/` | Logo sources (SVG) |
| `.github/workflows/` | CI (all platforms) and the release workflow |
| `src/lib/reports.ts` | JSON and JUnit XML run reports |
| `src/interop/` | Postman, Bruno and cURL conversion |
| `src-tauri/src/interop.rs` | Writing imports as collections, reading collections for export, Bruno folder I/O |
| `src-tauri/src/context.rs` | Variable scopes and inherited headers for a request |
| `src-tauri/src/env.rs` | Environments, local overrides and secret handling |
| `src-tauri/src/secrets.rs` | OS credential store with session-only fallback |
| `src-tauri/src/items.rs` | Create, rename, duplicate, move, reorder, delete |
| `src-tauri/src/containers.rs` | Collection, folder and workspace settings |
| `src-tauri/src/paths.rs` | Validation of paths received from the UI |
| `src-tauri/src/settings.rs` | Local preferences and recent workspaces |
| `src-tauri/src/lib.rs` | Tauri commands and app setup |
| `src-tauri/capabilities/` | Frontend permissions (native dialogs and the title bar's window controls) |

## Security notes

- The frontend has no direct filesystem or network access. File reads and
  writes and HTTP requests go through the Rust commands. Request files can
  only be read or written inside the workspace's `collections/` folder, and
  response bodies, reports and exports are saved only to a location picked
  in the native dialog. Files written by an export can't escape the folder
  it creates.
- Scripts run in Rust-hosted QuickJS sandboxes with no host APIs added, and
  only in workspaces the user has trusted on this computer.
- Plugin permissions granted to the UI: the native open dialog, the native
  confirmation dialog, and destroying its own window (needed to finish
  closing after the unsaved-changes check).
- A strict Content Security Policy is set in `src-tauri/tauri.conf.json`.
- Settings are stored locally in the OS app-config directory and never
  written to a workspace.
