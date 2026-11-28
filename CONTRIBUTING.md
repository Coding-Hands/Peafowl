# Contributing to Peafowl

Thanks for your interest in improving Peafowl! Bug reports, ideas, docs and
code are all welcome.

- **Questions and ideas:** open an issue using the feature request template.
- **Bugs:** open an issue using the bug report template. Please don't
  include secrets in requests, responses or screenshots.
- **Security vulnerabilities:** report them privately, as described in
  [SECURITY.md](SECURITY.md).

By participating you agree to follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Contributions are accepted under the
project's [MIT License](LICENSE).

## Before you start

For anything bigger than a small fix, please open an issue first so we can
agree on the approach. Changes to the [workspace file format](docs/workspace-format.md)
need particular care: files are shared through Git between people running
different versions of the app.

## Development setup

Prerequisites:

- [Node.js](https://nodejs.org/) 22.12 or newer and [pnpm](https://pnpm.io/) 10
- [Rust](https://www.rust-lang.org/tools/install) (stable)
- The [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your
  OS (on Windows: Microsoft C++ Build Tools and WebView2; on Linux:
  `libwebkit2gtk-4.1-dev` and friends)
- [Git](https://git-scm.com/) 2.25 or newer (the app uses it at runtime)

```sh
pnpm install
pnpm tauri dev        # run the app with hot reload
```

The first Rust build takes a few minutes. Frontend changes reload
instantly; Rust changes rebuild and restart the app.

## Checks

CI runs these on Windows, macOS and Linux. Please run them before opening
a pull request:

```sh
pnpm typecheck
pnpm test                 # Vitest (frontend and scripts)
pnpm build                # frontend build; the Rust crate embeds dist/
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Other useful commands:

| Command | What it does |
| --- | --- |
| `pnpm tauri build --debug --no-bundle` | Debug build of the app, without installers |
| `pnpm tauri build` | Installers for your OS (unsigned) |
| `node scripts/version.mjs <x.y.z>` | Set the version in every manifest |
| `node scripts/icons.mjs` | Regenerate `src-tauri/icons/` from `assets/brand/` |

## Project structure

Peafowl is a [Tauri 2](https://tauri.app/) app: a React + TypeScript UI in
a system webview, and a Rust core that does all file, network, Git and
credential-store access. The UI has no direct filesystem or network access;
it calls Rust commands over IPC.

| Path | Contents |
| --- | --- |
| `src/` | React UI: components, Zustand stores, IPC wrappers |
| `src/lib/` | Shared types, HTTP helpers, code snippets, reports |
| `src/interop/` | Postman, Bruno and cURL conversion |
| `src/openapi/` | OpenAPI loading, conversion, diff and export (runs in a Web Worker) |
| `src-tauri/src/lib.rs` | Tauri commands and app setup |
| `src-tauri/src/workspace.rs`, `items.rs`, `containers.rs`, `request_doc.rs`, `env.rs` | Workspace files: loading, editing, saving |
| `src-tauri/src/http.rs`, `exec.rs`, `sending.rs` | HTTP engine and running a request end to end |
| `src-tauri/src/vars.rs`, `context.rs` | Variables, scopes and inherited settings |
| `src-tauri/src/auth.rs`, `oauth.rs`, `secrets.rs` | Authentication and the OS credential store |
| `src-tauri/src/git.rs`, `git_commands.rs`, `secret_scan.rs` | Git integration and the pre-commit secret scan |
| `src-tauri/src/scripting/`, `runner.rs` | Script sandbox (QuickJS) and the collection runner |
| `src-tauri/src/openapi.rs`, `interop.rs` | Import/export file access |
| `src-tauri/src/ws.rs` | WebSocket client |
| `src-tauri/src/updates.rs`, `crash.rs` | In-app updates and local crash reports |
| `src-tauri/capabilities/` | Permissions granted to the UI |
| `scripts/` | Release, version and icon tooling |
| `assets/brand/` | Logo sources (SVG) |
| `docs/` | User and contributor documentation |

The original design document is [docs/design/plan.md](docs/design/plan.md).
Code comments cite it as "plan §x".

## Guidelines

- **Tests:** add or update tests for behaviour changes. Rust tests live
  next to the code (`#[cfg(test)]`); frontend tests are `*.test.ts(x)` files
  next to what they test.
- **File format:** keep reading older files working, preserve fields the
  app doesn't understand, and keep key order stable so diffs stay small.
  Update [docs/workspace-format.md](docs/workspace-format.md).
- **Security:** never write secret values into workspace files, never log
  them, and keep new file access inside the Rust core with paths validated
  (see `src-tauri/src/paths.rs`). New UI permissions in
  `src-tauri/capabilities/` need a good reason.
- **UI:** follow the existing components in `src/components/ui.tsx` and
  the colour tokens in `src/index.css` so light and dark themes stay
  consistent. Keep everything usable from the keyboard.
- **Commits:** write a short imperative summary line ("Fix tab order after
  rename"), with details in the body when useful.
- **Changelog:** add user-facing changes to the "Unreleased" section of
  [CHANGELOG.md](CHANGELOG.md).

## Releases

Maintainers release by pushing a version tag; see
[docs/releasing.md](docs/releasing.md).
