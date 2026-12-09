<p align="center">
  <img src="assets/brand/peafowl.svg" width="112" alt="Peafowl logo">
</p>

<h1 align="center">Peafowl</h1>

<p align="center">
  <strong>An open-source, local-first Postman alternative where requests are files you review in pull requests.</strong>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/features.md">Features</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/screenshot-dark.png">
    <img src="docs/images/screenshot-light.png" width="900" alt="Peafowl showing a POST request with a JSON body and its 201 Created response">
  </picture>
</p>

Peafowl is a desktop app for building, testing and sharing HTTP APIs. Your
requests, collections and environments are plain JSON files in a folder,
so you share them through the Git hosting you already use and review
changes in pull requests. No account, cloud sync or subscription.

## Why Peafowl?

- **Git-native.** One readable file per request, stable IDs and a fixed key
  order make for clean diffs and few merge conflicts. Stage, commit, pull,
  push and switch branches without leaving the app.
- **Local-first and private.** Everything works offline. No sign-in, no
  telemetry; the only network request Peafowl makes on its own is the
  update check at startup, which you can turn off in Settings. Secrets
  stay in your OS credential store and never land in the repository, and
  a pre-commit scan catches the ones that try.
- **OpenAPI in both directions.** Import a spec into a collection, export
  a collection as OpenAPI 3.1, and sync a collection with a new spec
  version without losing your edits.
- **Small and native.** Built with [Tauri](https://tauri.app/) and Rust:
  an installer of about 5 MB on Windows, the system webview instead of a bundled browser, and
  requests sent from Rust, so browser CORS rules never get in the way.

### Coming from Postman?

Import your Postman v2.0/v2.1 collections, environments and globals; auth,
variables, saved examples and scripts come along, and a `pm.*` shim runs
common Postman tests. You can export back to Postman v2.1 at any time. See
[Migrating from Postman](docs/migrating-from-postman.md) and the
[comparison with Postman, Insomnia and Bruno](docs/comparison.md).

## Features

- **Requests:** any HTTP method; JSON, XML, text, form, multipart, binary
  and GraphQL bodies; WebSocket connections and live server-sent events.
- **Responses:** pretty and raw bodies with syntax highlighting, headers,
  cookies, timing, and saving large or binary bodies to a file.
- **Collections and environments:** nested folders with inherited headers,
  auth and variables; environments with per-person overrides and secret
  variables.
- **Authentication:** Basic, Bearer, API key and OAuth 2.0 (authorization
  code with PKCE, client credentials) with automatic token refresh.
- **Scripts and tests:** JavaScript pre-request and post-response scripts in
  a sandbox, chai-style assertions, and a collection runner with data files
  and JUnit reports for CI.
- **Import and export:** OpenAPI 3.x and Swagger 2.0, Postman collections
  (v2.0/v2.1) and environments, Bruno and cURL. Copy any request as cURL or generate code.
- **Git:** status, diffs, staging, commits, branches, fetch, pull and push,
  using your installed Git and its credentials.
- **Comfortable to use:** command palette, keyboard shortcuts, light and
  dark themes, and signed automatic updates.

See [all features](docs/features.md).

## Install

Download the latest version for your platform from the
[Releases](../../releases) page:

| Platform | Download |
| --- | --- |
| Windows 10/11 | `.exe` installer (recommended) or `.msi` |
| macOS 10.15+ | `.dmg` (Apple silicon and Intel) |
| Linux | `.AppImage`, `.deb` or `.rpm` |

Peafowl updates itself on Windows, macOS and AppImage installs, and always
asks first. DEB and RPM installs are updated by your package manager.

You'll also want [Git](https://git-scm.com/) 2.25 or newer for the Git
features.

## Getting started

**Just want to look around?** Choose **Clone repository** on the start
screen and paste `https://github.com/Coding-Hands/sample-workspace.git`.
The [sample workspace](https://github.com/Coding-Hands/sample-workspace)
is a guided tour that works straight away against free public APIs.

To start your own:

1. **Create a workspace:** choose **New workspace** and pick an empty
   folder, or **Clone repository** to start from a shared one.
2. **Add requests:** create a collection and requests from the sidebar,
   paste a cURL command into the URL field, or import an OpenAPI, Postman
   or Bruno file.
3. **Add an environment** with variables such as `baseUrl`, and use them
   as `{{baseUrl}}` in URLs, headers and bodies. Mark tokens and passwords
   as **secret**.
4. **Send** with `Ctrl+Enter` (`Cmd+Enter` on macOS).
5. **Share:** commit and push from the Source control tab. Teammates pull
   and get the same requests; each enters their own secrets once.

A workspace looks like this on disk:

```text
my-api/
├── api-client.json
├── collections/
│   └── Store API/
│       ├── _collection.json
│       └── Products/
│           ├── _folder.json
│           └── Create product.request.json
└── environments/
    ├── Development.json
    └── Development.local.json   # your own overrides, gitignored
```

The [workspace format](docs/workspace-format.md) is documented, so you can
edit files by hand, generate them, or review them in pull requests.

## Documentation

- [Features and keyboard shortcuts](docs/features.md)
- [Workspace format](docs/workspace-format.md)
- [Scripting API](docs/scripting.md)
- [Import and export](docs/import-export.md)
- [GraphQL, WebSocket and server-sent events](docs/protocols.md)
- [Security model](docs/security.md)

## Building from source

You need Node.js 22.12+, pnpm 10, Rust (stable) and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```sh
git clone https://github.com/Coding-Hands/Peafowl.git
cd Peafowl
pnpm install
pnpm tauri dev      # run with hot reload
pnpm tauri build    # build installers for your OS
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks, project structure and
guidelines.

## Contributing

Bug reports, ideas and pull requests are welcome. Please read the
[contributing guide](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md). To report a security issue, see
[SECURITY.md](SECURITY.md).

## License

Peafowl is released under the [MIT License](LICENSE).
