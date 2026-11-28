# Changelog

All notable changes are listed here. Versions follow
[semantic versioning](https://semver.org/). The in-app updater shows the
release notes of the GitHub release, so paste the entry there too.

## Unreleased (0.1.0)

First release candidate, built milestone by milestone (plan §11).

### Brand

- The app is now **Peafowl** (it was developed as "CHAPI Client"), with
  its own logo, app icons and a purple accent colour. App ID
  `dev.peafowl.app`; the default User-Agent is `Peafowl/<version>`.

### Workspaces, requests and collections (M1–M3)

- Workspaces are folders of plain JSON files designed for Git, with stable
  IDs and preserved unknown fields.
- HTTP requests run in Rust: all common methods and body types, timeouts,
  cancellation, redirects, TLS options, response viewer with pretty JSON,
  headers, cookies, timing and saving bodies.
- Collections and folders with inherited headers and variables;
  environments with local overrides and secrets in the OS credential store.

### Authentication (M4)

- Basic, Bearer, API key and OAuth 2.0 (authorization code with PKCE,
  client credentials), inherited from collections and folders.

### Git (M5)

- Clone, status, diff, stage, commit, branches, fetch, pull and push using
  the system Git, with a pre-commit secret scan.

### OpenAPI (M6, M9)

- Import OpenAPI 3.0/3.1 and Swagger 2.0 from files or URLs.
- Export collections as OpenAPI 3.1 (YAML or JSON), validated.
- Check an imported collection against a new spec version and apply
  reviewed changes, keeping your edits.

### Scripts and the collection runner (M7)

- Pre-request and post-response scripts in a sandbox, with tests,
  assertions and runtime variables; workspace trust.
- Collection runner with iterations, CSV/JSON data, reports (JSON, JUnit).

### Postman, Bruno and cURL (M8)

- Import and export Postman v2.1 and Bruno collections; import cURL
  commands and copy requests as cURL.

### Protocols (M10)

- GraphQL bodies, WebSocket connections, and live server-sent events.

### Packaging and updates (M11)

- Installers for Windows (NSIS, MSI), macOS (universal DMG) and Linux
  (AppImage, DEB, RPM), built and signed by the release workflow.
- Signed in-app updates from GitHub Releases, offered at startup and only
  installed when you choose; update checks can be turned off.
- Local crash reports.

### Window

- The app draws its own title bar (workspace, search, Git, environment,
  settings and window controls) in place of the native frame. macOS keeps
  its traffic-light buttons over the bar.
