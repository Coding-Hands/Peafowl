# Changelog

All notable changes to Peafowl are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Each version's entry becomes
its release notes, on the GitHub release and in the in-app updater.

## [Unreleased]

## [0.5.0] - 2026-12-18

### Added

- **Switch query parameters off:** each row in the Params tab has a
  checkbox, as headers do. An unticked parameter leaves the URL and isn't
  sent, but keeps its place in the table and is saved with the request.
  Parameters disabled in Postman or Bruno now stay disabled on import, and
  on export, instead of being dropped.

## [0.4.0] - 2026-12-07

### Added

- **Header suggestions:** header names offer a list of common request
  headers, and the value field offers typical values for the chosen header
  (for example `application/json` for Content-Type). Any other name or
  value can still be typed.
- **Save and commit button:** the Save button of a request, collection,
  folder, environment or workspace settings has a menu with **Save and
  commit…** when the workspace is in a Git repository. It works when
  everything is already saved, too, to commit that file.

## [0.3.2] - 2026-12-03

### Changed

- The macOS app is now signed with a Developer ID certificate and notarized
  by Apple.

## [0.3.1] - 2026-12-03

### Fixed

- Text selected within a single line of a response body or editor is now
  highlighted; the current-line background was covering it. Other
  matches of the selected text use a softer purple instead of bright green.
- Staging, unstaging, discarding or committing hundreds of files at once no
  longer fails on Windows with "The filename or extension is too long".
- The secret scan before a commit is much faster with many changed files.

## [0.3.0] - 2026-12-01

### Added

- **Save and commit** (`Mod+Shift+S` or the command palette): save, then
  commit just the files that save changed, with a suggested message. The
  secret scan still runs before the commit.
- **Git identity in the top bar:** your initials show who commits are
  recorded as; hover for the name and email, click to change them. A
  warning shows when Git has no name or email yet.
- **Stay up to date from anywhere:** remotes are fetched in the background
  (on open, on focus and every 5 minutes; never opens a sign-in window). A
  bar shows new commits on the remote, who made them and what they change,
  with Pull; the sidebar marks requests that changed. The ↓/↑ counts next
  to the branch button sync in one click (`Mod+Shift+Y`, or Git: Sync, Pull,
  Push and Fetch in the palette). Optional auto-pull when nothing can be
  lost (Settings → Git sync).

### Changed

- **Safer pulls:** a pull that would change a file open with unsaved edits
  asks whether to take theirs or keep yours, and uncommitted changes in the
  way are set aside and put back instead of stopping the pull.
- **Commit without staging:** with nothing staged, the commit button reads
  "Commit all N files" and stages every listed change before committing.
  Once there is nothing left to commit, it becomes **Sync changes** (pull,
  then push) or **Publish branch**.
- Fetch, Pull and Push now sit beside the branch picker in the Source
  control toolbar, above the commit box.
- **Commit & Push:** the commit button has a menu with **Commit & Push**,
  and the Save and commit dialog has a **Commit & push** button. The push
  only happens once the commit goes through (after "Commit anyway", if the
  secret scan stopped it). If the push fails, the commit is kept and the
  error is shown. A branch that isn't published yet is published, asking
  where to when there are several remotes.
- **Clearer commit messages:** a missing message shows a visible error under
  the box until you type, the draft is kept while you switch tabs, a first
  line over 72 characters gets a gentle hint, and Mod+Enter with nothing to
  commit says so.
- **Safer commits from Source control:** committing without a Git name and
  email opens the identity dialog instead of failing, and open tabs with
  unsaved edits ask whether to save them first, commit without them, or
  cancel.
- The Source control toolbar hides the ↑ 0 ↓ 0 counts when the branch is up
  to date, and Push is disabled when there is nothing to push.
- **Reload workspace** now sits next to the workspace name, and the
  workspace menu lists it as "Reload from disk".
- The Windows and macOS installers show Peafowl artwork.

### Fixed

- On Windows, an SSH key path written with a lowercase or uppercase drive
  letter (`c:\…`, `C:\…`, `/c/…`) is recognized as the same key.

## [0.2.0] - 2026-11-30

### Added

- **Remotes:** add, rename, change the URL of and remove Git remotes from
  the Source control tab ("Add remote…" when there is none, the cloud
  button, or the command palette). A new branch is published on its first
  push, and with several remotes you choose where. A branch can start
  tracking a remote branch of the same name, and fetch updates every remote.
- **Branches:** rename and delete branches (unmerged ones only after
  confirming), merge another branch into the current one, check out a remote
  branch as a local tracking branch, and delete a branch on the remote. Each
  branch shows what it tracks and how far ahead or behind it is.
- **Stash:** set all changes aside (including new files) and restore, apply
  or drop them later. When local changes block a branch switch or merge, the
  error offers to stash them.
- **Amend** the last commit until it's pushed.
- **History:** click a commit to see its details and changes, and load older
  commits on demand.
- **Conflict resolution:** keep your version or theirs, open the file in
  your editor, or mark it resolved. Marking resolved is refused while the
  file still has conflict markers or isn't valid JSON.
- **SSH key passphrases** can be saved in Settings (in the OS credential
  store) for keys that aren't in ssh-agent.
- **Inline variables:** `{{variables}}` are highlighted in the URL bar,
  params, headers, form and auth fields, with undefined ones in amber.
  Hovering one shows where its value comes from; environment and request
  variables can be edited in place, and an undefined variable can be added
  to the selected environment or the request.

### Changed

- Remote URLs with a password or token in them are refused; add the token
  in Settings instead.
- Switching to a remote branch no longer depends on Git guessing the remote,
  so it works when several remotes have a branch with the same name.

### Fixed

- Error hints now tell an unknown SSH host apart from a rejected key.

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

[Unreleased]: https://github.com/Coding-Hands/Peafowl/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/Coding-Hands/Peafowl/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Coding-Hands/Peafowl/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/Coding-Hands/Peafowl/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Coding-Hands/Peafowl/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Coding-Hands/Peafowl/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Coding-Hands/Peafowl/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Coding-Hands/Peafowl/releases/tag/v0.1.0
