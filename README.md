# CHAPI Client

An open-source, local-first desktop API client. Collections are plain files
designed to live in Git, so teams collaborate with the Git hosting they
already use. No account, server or subscription is required.

> **Status:** early development, milestone M1 (desktop shell, settings and
> workspace navigation). The product and technical plan is in
> [api_client_product_technical_plan.md](api_client_product_technical_plan.md).
> "CHAPI Client" is a working name.

## What works today (M1)

- Open a workspace folder, or initialize a new one (`api-client.json`,
  `collections/`, `environments/`, `.gitignore` entry for `*.local.json`).
- Browse collections, folders and requests from disk, sorted as described in
  plan §8.2. Malformed files show as warnings instead of hiding the workspace.
- Open requests in tabs (read-only until the M2 request editor).
- Command palette, recent workspaces, light/dark/system theme, resizable
  sidebar, and window size and position remembered between runs.

### Keyboard shortcuts

`Mod` is Ctrl on Windows and Linux, and Cmd on macOS.

| Shortcut | Action |
|---|---|
| `Mod+K` | Command palette (search requests and commands) |
| `Mod+O` | Open workspace |
| `Mod+R` | Reload workspace from disk |
| `Mod+W` | Close tab |
| `Mod+,` | Settings |
| Arrow keys, `Home`, `End`, `Enter` | Navigate the collection tree |

## Workspace layout

```text
my-api/
├── api-client.json            # workspace manifest (format version, id, name)
├── environments/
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

## Project structure

| Path | Contents |
|---|---|
| `src/` | React + TypeScript UI (Zustand store, components, IPC wrappers) |
| `src-tauri/src/workspace.rs` | Workspace loading and initialization (collection format) |
| `src-tauri/src/settings.rs` | Local preferences and recent workspaces |
| `src-tauri/src/lib.rs` | Tauri commands and app setup |
| `src-tauri/capabilities/` | Frontend permissions (only the native folder picker) |

## Security notes

- The frontend has no direct filesystem access. All file reads and writes go
  through the Rust commands, and the only plugin permission granted to the
  UI is the native folder picker.
- A strict Content Security Policy is set in `src-tauri/tauri.conf.json`.
- Settings are stored locally in the OS app-config directory and never
  written to a workspace.
