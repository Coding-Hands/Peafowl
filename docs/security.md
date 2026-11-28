# Security model

Peafowl works with credentials and with workspaces cloned from other
people, so it's designed to keep secrets out of Git and to treat workspace
content as untrusted. To report a vulnerability, see
[SECURITY.md](../SECURITY.md).

## Secrets

- Environment variables marked **secret** keep only their name in the
  workspace. The value is stored in the OS credential store (Windows
  Credential Manager, macOS Keychain, Secret Service on Linux). If no
  credential store is available, secrets are kept in memory for the session
  only.
- A secret value found in a committed environment file is flagged and moved
  to the credential store on save.
- OAuth 2.0 tokens and per-host Git access tokens are stored in the
  credential store too. Git tokens are passed to Git through `GIT_ASKPASS`,
  never in URLs or command lines.
- Credentials typed directly into auth fields are flagged, with a one-click
  move to a secret variable.
- Before every commit, staged changes are scanned for likely secrets
  (private keys, cloud and GitHub tokens, JWTs, credentials in auth fields,
  secret values in environment files, `*.local.json` files). Findings need
  an explicit "Commit anyway".
- Exports never include secret values.

## Untrusted workspaces

- Scripts only run in workspaces you've trusted on this computer.
  Workspaces you create are trusted; cloned or opened ones show a banner
  until you review and trust them. Imported scripts are only kept in a
  trusted workspace if you choose to.
- Scripts run in a QuickJS sandbox inside the Rust process, with no file,
  process or network access, a 5 second time limit and a 64 MB memory limit.
- OpenAPI imports only follow external `$ref`s to files in the spec's own
  folder; other web hosts need your confirmation.

## The app itself

- The UI runs in the system webview with a strict Content Security Policy
  (`src-tauri/tauri.conf.json`). It has no direct filesystem or network
  access: file access, HTTP, Git and the credential store go through Rust
  commands.
- Request files can only be read or written inside the workspace's
  `collections/` folder. Response bodies, reports and exports are saved only
  to a location picked in a native dialog, and files written by an export
  can't escape the folder it creates.
- The UI is granted only these platform permissions: native open and
  confirmation dialogs, and its own window controls (drag, minimize,
  maximize, close).
- Requests are sent from Rust, so browser CORS rules don't apply, and TLS
  uses the operating system's trusted certificates. Turning certificate
  verification off for a request shows a clear warning.

## Privacy

- No account, no telemetry and no analytics.
- Settings (recent workspaces, theme, trusted workspaces) are stored in the
  OS app-config folder and never written to a workspace.
- Crash reports are written to the app's log folder and never sent. They
  contain the version, OS, panic message and backtrace, and no request data.
- The only network request the app makes on its own is the update check
  at startup, which can be turned off in Settings.

## Updates

Updates are downloaded from GitHub Releases and verified against a public
key built into the app before they're installed; tampered or unsigned
updates are rejected. Nothing is downloaded or installed without your
click. See [releasing](releasing.md#how-updates-reach-users).
