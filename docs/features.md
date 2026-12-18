# Features

A detailed tour of what Peafowl does today. For the file layout of a
workspace, see the [workspace format](workspace-format.md).

## Workspaces

- Open a workspace folder, or initialize a new one (`api-client.json`,
  `collections/`, `environments/`, `.gitignore` entry for `*.local.json`).
- The workspace name in the title bar opens a menu to switch to a recent
  workspace, open, create or clone one, or close the workspace and go back
  to the start screen.
- Browse collections, folders and requests from disk, sorted as described in the
  [workspace format](workspace-format.md#ordering-and-file-names). Malformed files show as warnings instead of hiding the workspace.
- Command palette, recent workspaces, light/dark/system theme, resizable
  panels, a compact title bar, and window size and position remembered
  between runs.

## Requests and responses

- Requests run in Rust (reqwest), not the webview, so browser CORS rules
  don't apply. TLS uses the operating system's trusted certificates, and the
  system proxy is used automatically.
- Any HTTP method, including custom ones. Query parameters (kept in sync with
  the URL) and headers (with suggested common names and values), each of
  which can be switched off without deleting it, and JSON, XML,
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
- Examples: save the request and its response as a named example ("Save as
  example" on the response), or add one from the request's menu in the tree.
  Examples are listed under their request in the tree; each shows the
  request it sent and the response it got, both editable, and "Use in
  request" copies its method, URL, headers and body into the request.
  Adding, renaming, duplicating and deleting examples writes the request
  file straight away; edits inside an example are saved with the request.
- Scratch requests (`Mod+N`) for quick one-off calls.
- Generate code for the current request: cURL, JavaScript `fetch`, Python
  `requests`.
- Numbers are never rounded: large integers and long decimals in JSON bodies
  are kept exactly as typed, both on disk and in pretty-printed responses.

## Collections, variables and environments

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
- `{{variables}}` are highlighted in the URL bar, params, headers, form
  fields and auth fields (undefined ones in amber). Hovering one shows where
  its value comes from. An environment variable shows its shared value and
  local override, and the pencil edits both in place (a secret gets a new
  value; its current one can be revealed). A request variable is edited in
  the draft. Workspace, collection and folder variables link to their
  settings. An undefined variable can be added to the selected environment
  or the request's Vars.

## Authentication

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

## Git

- Uses your installed Git (2.25 or newer), so behaviour matches your
  terminal: same config, credential helper, SSH agent and hooks.
- Source control tab (top-bar branch button or the palette): changes in this
  workspace (or the whole repository), stage, unstage, discard (new files go
  to the trash), diffs, commit or amend the last commit (until it's pushed),
  ahead/behind, fetch, pull and push. With nothing staged, Commit commits
  every listed change; with nothing to commit, the same button syncs (pull,
  then push) or publishes the branch. Initialize a repository, or clone one
  from the welcome screen.
- Committing from Source control:
  - A commit message is required; the draft is kept while you switch tabs.
    A first line over 72 characters gets a hint, but never blocks the commit.
  - Without a Git name and email, Commit opens the identity dialog instead.
  - Open tabs with unsaved edits are not part of a commit, so you are asked
    to save them and commit, commit without them, or cancel.
  - The arrow next to the Commit button offers **Commit & Push**. The push
    happens only after the commit succeeds (and after "Commit anyway" if the
    secret scan stops it). If it fails, for example because the remote has
    new commits, the commit is kept: use Sync changes. An unpublished branch
    is published, or you choose the remote when there are several; with no
    remote, only the commit is made.
  - Push is disabled when there is nothing to push, and the ↑/↓ counts are
    hidden when the branch is up to date.
- Staying up to date without opening Source control:
  - Remotes are fetched in the background when a workspace opens, when the
    window regains focus (at most every 2 minutes) and every 5 minutes. These
    fetches never open a sign-in window; if one fails, the branch button
    shows a warning icon with the reason. Turn it off in Settings.
  - When the branch is behind, a bar under the top bar says how many commits
    arrived, from whom and how many requests they change ("What's new" lists
    them), with Pull. Requests and folders with incoming changes are marked
    in the sidebar.
  - The ↓/↑ counts next to the branch button sync in one click, as does
    `Mod+Shift+Y` or Git: Sync in the palette (also Git: Pull, Push, Fetch).
    If something needs a decision, such as a merge, Source control opens.
  - A pull that would change files open with unsaved edits asks first: take
    theirs (drop your edits) or keep yours. Uncommitted changes in the way
    are set aside, pulled over and put back.
  - Optionally (Settings), new commits are pulled automatically, but only
    when nothing can be lost: no uncommitted, unpushed or unsaved changes.
- Save and commit (`Mod+Shift+S`, the palette, or the menu on the Save
  button): saves the open request,
  collection, folder, environment or workspace settings, then offers to
  commit just the files that save changed, with a suggested message. Files
  already staged are committed too, and the dialog says how many. **Commit
  & push** commits and then pushes. The
  secret scan runs as usual; if it finds something, Source control opens
  with the findings.
- The top bar shows who Git records as the author of your commits, as
  initials (hover for the name and email). Click it to change them, saved
  in your global Git config. It warns when no name or email is set.
- Remotes: add, rename, change the URL of and remove remotes (the cloud
  button, "Add remote…" when there is none, or the palette). A new branch is
  published on its first push; with several remotes you choose where. A
  branch can start tracking a remote branch of the same name. Fetch updates
  every remote. URLs with a password or token in them are refused.
- Branches: create, switch, rename and delete branches, check out a remote
  branch as a local tracking branch, delete a branch on the remote, and merge
  another branch into the current one (Manage branches…). Deleting a branch
  with unmerged commits asks first.
- History: click a commit to see its details and changes; load older commits
  on demand.
- Stash: set all changes aside (including new files) to switch branches or
  pull, then restore, apply or drop them. When local changes block a switch
  or merge, the error offers to stash them.
- Conflicts: for each conflicted file, keep your version or theirs, open it
  in your editor, or mark it resolved. Marking resolved is refused while the
  file still has conflict markers or, for JSON files, doesn't parse, so a
  broken request file is never committed.
- Safe by default: pull only fast-forwards; merging diverged branches or
  another branch is an explicit action that needs a clean working tree, and a
  conflicted merge can be aborted. Git's own refusal to overwrite local
  changes is shown as-is. Network operations time out and can be cancelled,
  and Git never waits on a hidden prompt.
- Before each commit, staged changes are scanned for likely secrets (private
  keys, cloud and GitHub tokens, JWTs, credentials typed into auth fields,
  secret values in environment files, `*.local.json` files). Findings need
  an explicit "Commit anyway".
- Optional access tokens per HTTPS host (Settings), stored in the OS
  credential store and passed to Git through `GIT_ASKPASS`, never in URLs.
- Optional SSH key passphrases (Settings) for keys that aren't in ssh-agent,
  stored in the OS credential store and given to SSH through `SSH_ASKPASS`
  (needs OpenSSH 8.4 or newer; Git for Windows includes it). Only passphrase
  prompts are answered: an unknown host key must be accepted once in a
  terminal.
- New workspaces get a `.gitattributes` rule keeping JSON files LF, so diffs
  stay clean across Windows, macOS and Linux.

## OpenAPI import

- Import OpenAPI 3.0 and 3.1 (YAML or JSON) from a file or URL; Swagger 2.0
  is converted. 3.2 imports with a warning.
- Preview first: title, version, operation count, servers, validation
  problems, and a list of anything that won't be imported.
- Creates a collection with a folder per tag and a request per operation:
  path parameters become request variables, required query parameters go in
  the URL (optional ones are listed in the request's Docs), header
  parameters become headers, and bodies come from the spec's examples or are
  generated from the schema. The spec's named request body examples and its
  response examples become request examples (paired by name), listed under
  the request in the tree.
- Security schemes map to Basic, Bearer, API key and OAuth 2.0 auth, on the
  collection or per operation, using `{{variables}}` for credentials.
- Servers set `{{baseUrl}}` and can become environments.
- External `$ref`s: files only from the spec's own folder; other web hosts
  only after you confirm. Parsing runs in a background worker.
- Records the spec's version and SHA-256 on the collection (used by spec
  sync) and can save a self-contained copy in `openapi/`.

## Scripts, tests and the collection runner

- Pre-request and post-response scripts in JavaScript, edited in the
  request's Scripts tab and saved in the request file (one line per array
  element, so diffs stay readable). See the
  [scripting API reference](scripting.md) (API version 1).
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

## Postman, Bruno and cURL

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
- Details: [Import and export](import-export.md).

## OpenAPI export and spec sync

- Export a collection or folder as an OpenAPI 3.1 document (YAML or JSON),
  validated after export. Collections imported from a spec keep that spec's
  responses, components and extensions.
- Check an imported collection against a new version of its spec: review
  added, removed and changed operations, then apply selected changes. Edited
  fields, scripts and settings are kept. See
  [Import and export](import-export.md).

## GraphQL, WebSocket and server-sent events

- GraphQL body type: query and variables editors, sent as JSON.
- WebSocket requests: connect with resolved headers and auth, send saved
  messages with variables, and see a timestamped message log.
- `text/event-stream` responses are shown as they arrive and can be stopped
  without losing what was received; an Events tab lists them.
- Details: [Protocols](protocols.md). gRPC and MQTT aren't
  supported.

## Installers and updates

- Installers for Windows (NSIS, MSI), macOS (universal DMG, signed and
  notarized when credentials are configured) and Linux (AppImage, DEB, RPM),
  built by the release workflow on a version tag.
- Signed in-app updates from GitHub Releases: checked at startup (can be
  turned off in Settings), installed only when you click Install.
- Crash reports are saved locally and never sent.
- Release notes: [CHANGELOG.md](../CHANGELOG.md).

## Not supported yet

Rebase, tags, force push, a line-by-line merge editor (use "Open" and your
editor), OAuth device-code and password grants,
collection- and folder-level scripts, request history and a persistent
cookie jar, HTML preview, client certificates and manual proxy settings.

## Keyboard shortcuts

`Mod` is Ctrl on Windows and Linux, and Cmd on macOS.

| Shortcut | Action |
|---|---|
| `Mod+K` | Command palette (search requests and commands) |
| `Mod+Enter` | Send request (also `Enter` in the URL field) |
| `Mod+S` | Save request |
| `Mod+Shift+S` | Save and commit the saved files |
| `Mod+N` | New scratch request |
| `Mod+O` | Open workspace |
| `Mod+R` | Reload workspace from disk |
| `Mod+W` | Close tab |
| `Mod+,` | Settings |
| Arrow keys, `Home`, `End`, `Enter` | Navigate the collection tree |
| `F2` / `Delete` | Rename / move to trash (in the tree) |
| `Alt+↑` / `Alt+↓` | Move the selected tree item up or down |
| `Shift+F10` or the Menu key | Context menu for the selected tree item |
