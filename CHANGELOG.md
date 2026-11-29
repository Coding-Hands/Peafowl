# Changelog

All notable changes to Peafowl are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). The in-app updater shows the
notes of the GitHub release, so paste each entry there too.

## [Unreleased]

## [0.1.0] - 2026-11-29

First public beta.

### Added

- **Workspaces** are folders of plain JSON files designed for Git: stable
  IDs, a fixed key order for clean diffs, and lossless saves (unknown
  fields are kept and numbers are never rounded).
- **HTTP requests** run in Rust: any method, JSON/XML/text/form/multipart/
  binary bodies, timeouts, cancellation, redirects and TLS options. The
  response viewer shows pretty and raw bodies, headers, cookies and timing,
  and can save bodies to a file.
- **Examples:** save a request and its response as a named example,
  listed under the request in the tree and editable like a request.
  Imported from and exported to Postman saved responses, Bruno `example`
  blocks and OpenAPI request and response examples.
- **Collections and folders** with inherited headers, auth and variables;
  **environments** with per-user local overrides and secrets kept in the
  OS credential store.
- **Authentication:** Basic, Bearer, API key and OAuth 2.0 (authorization
  code with PKCE, client credentials).
- **Git:** clone, status, diff, stage, commit, branches, fetch, pull and
  push using your installed Git, with a pre-commit secret scan.
- **OpenAPI:** import OpenAPI 3.0/3.1 and Swagger 2.0 from files or URLs;
  export collections as OpenAPI 3.1 (YAML or JSON); check an imported
  collection against a new spec version and apply reviewed changes while
  keeping your edits.
- **Scripts and tests:** sandboxed pre-request and post-response scripts
  with tests, assertions and runtime variables, gated by workspace trust.
- **Collection runner** with iterations, CSV/JSON data files and JSON or
  JUnit reports.
- **Import and export** of Postman v2.1 and Bruno collections; import cURL
  commands and copy requests as cURL.
- **Protocols:** GraphQL bodies, WebSocket connections and live
  server-sent events.
- **Installers** for Windows (NSIS, MSI), macOS (universal DMG) and Linux
  (AppImage, DEB, RPM), with signed in-app updates from GitHub Releases
  (offered at startup, installed only when you choose, and can be turned
  off) and local crash reports.
- A compact title bar with workspace switcher, search, Git and environment
  controls; light, dark and system themes; command palette and keyboard
  shortcuts.
- A **Beta** badge in the title bar, on the welcome screen and next to the
  version in Settings, and a **Report an issue** button in Settings that
  opens the GitHub issue tracker.

[Unreleased]: https://github.com/Coding-Hands/Peafowl/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Coding-Hands/Peafowl/releases/tag/v0.1.0
