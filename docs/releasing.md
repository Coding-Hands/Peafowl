# Releasing

Releases are built by `.github/workflows/release.yml` when a version tag is
pushed. It builds on Windows, macOS (universal) and Linux, signs what it has
credentials for, and uploads everything to a **draft** GitHub release, which
you review and publish.

| Platform | Artifacts | Signing |
| --- | --- | --- |
| Windows | NSIS installer (`.exe`), MSI | Authenticode (certificate or cloud signing) |
| macOS | `.dmg`, `.app` (universal: Apple silicon and Intel) | Developer ID, notarized |
| Linux | AppImage, `.deb`, `.rpm` | — |
| All | `latest.json` and `.sig` files for the in-app updater | Updater key (minisign) |

The workflow also attaches a CycloneDX software bill of materials for the
Rust dependencies and a licence list for the npm dependencies.

## Before the first public release

- [ ] Check that "Peafowl" is available as a trademark for software
      ([plan §14](design/plan.md#14-licensing-and-distribution); e.g. USPTO and EUIPO, classes 9 and 42).
- [ ] Set up the secrets below. Without them the workflow still builds, but
      installers are unsigned and the app can't update itself.
- [ ] Review third-party notices from the SBOM and licence list.
- [ ] Once there's a dedicated reporting address, put it in
      CODE_OF_CONDUCT.md (it currently points to the maintainers' GitHub
      profiles).

## Later, if the project gets traction

- [ ] Set up `conduct@peafowl.dev` (for example with Cloudflare Email
      Routing) and use it in CODE_OF_CONDUCT.md.

## One-time setup

The build job runs in the `release` environment (Settings → Environments):
only `v*` tags and `main` can use it, and a repository admin approves each
run before it starts. Add the **secrets** below to that environment, not
to the repository, so no other workflow can read them. **Variables** (such
as `TAURI_UPDATER_PUBKEY`) aren't sensitive and can stay at repository
level.

### Updater signing key (required for in-app updates)

```sh
pnpm tauri signer generate -w ~/.tauri/peafowl.key
```

- Repository **secret** `TAURI_SIGNING_PRIVATE_KEY`: the contents of
  `peafowl.key`. Secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its
  password.
- Repository **variable** `TAURI_UPDATER_PUBKEY`: the contents of
  `peafowl.key.pub`.
- **Keep an offline backup of the private key and password.** If they're
  lost, installed copies can never be updated again; users would have to
  reinstall manually.

The updater endpoint is derived from the repository:
`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`.
"Latest" means the most recent published, non-prerelease release.

### macOS signing and notarization

You need an Apple Developer account and a **Developer ID Application**
certificate.

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | The certificate exported as `.p12`, base64-encoded (`base64 -i cert.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | The `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | The Apple ID used for notarization |
| `APPLE_PASSWORD` | An app-specific password for that Apple ID |
| `APPLE_TEAM_ID` | Your team ID |

### Windows code signing

Either:

- **A certificate file** (OV or EV, exported as `.pfx`): secret
  `WINDOWS_CERTIFICATE` (base64 of the `.pfx`) and
  `WINDOWS_CERTIFICATE_PASSWORD`. The workflow imports it and signs with
  SHA-256 and a timestamp. Optionally set variable `WINDOWS_TIMESTAMP_URL`.
- **Cloud signing** (for example Azure Trusted Signing): set the repository
  variable `WINDOWS_SIGN_COMMAND` to the signing command, with `%1` for the
  file, and add whatever credentials that tool needs as secrets/environment.

Unsigned Windows installers trigger SmartScreen warnings.

## Making a release

1. Set the version everywhere:
   ```sh
   node scripts/version.mjs 0.2.0
   ```
   This updates `package.json`, `src-tauri/tauri.conf.json`,
   `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`.
   `node scripts/version.mjs --check` (also run in CI) verifies they agree.
2. In `CHANGELOG.md`, move the "Unreleased" entries under a heading for
   the new version (for example `## [0.2.0] - 2027-01-15`) and add its
   `[0.2.0]: …/compare/v0.1.0...v0.2.0` link at the bottom, then commit
   on a branch and open a pull request. These entries become the release
   notes: the workflow stops if the version has none. Preview them with
   `node scripts/release-notes.mjs 0.2.0` (add `--plain` for the
   update banner's version).
3. Once that change is merged into `main` (through a pull request), tag
   the merge commit and push the tag. Only repository admins can push
   `v*` tags:
   ```sh
   git switch main && git pull
   git tag v0.2.0
   git push origin v0.2.0
   ```
   Then approve the run under Actions → the Release run → Review
   deployments.
   The workflow refuses a tag that doesn't match the version. A tag with a
   pre-release suffix (`v0.2.0-beta.1`) creates a pre-release, which the
   in-app updater ignores.
4. When the workflow finishes, review the draft release (installers,
   `latest.json`, SBOM, notes) and publish it. The notes are filled in
   from `CHANGELOG.md`: as Markdown on the release page, and as plain
   text in `latest.json`, which is what the in-app update banner shows.
   Editing the release page afterwards doesn't change the banner.

## How updates reach users

- At startup (unless turned off in Settings → Updates) the app checks the
  endpoint. If a newer version is published, a banner offers **Install and
  restart**; nothing is downloaded or installed without that click.
- The update is verified against the public key built into the app before
  it's installed. A tampered or unsigned update is rejected.
- Windows installs update through the same installer type they were
  installed with (passive mode: a progress window, no prompts).
- AppImage installs update in place. **DEB and RPM installs are updated by
  the system package manager**; the app says so instead of checking.
- Development builds (no updater key) report that updates aren't configured.

## Crash reports

A panic writes a report to the app's log folder (`crash-reports/`, newest
20 kept). Reports contain the version, OS, panic message and backtrace, and
no request data. Nothing is sent: users can open the folder from Settings
and attach a report to an issue.

## Building locally

```sh
pnpm tauri build                     # installers for this OS, unsigned
pnpm tauri build --debug --no-bundle # just the app, for testing
```

To test the release configuration locally, create
`src-tauri/tauri.release.conf.json` with `node scripts/release-config.mjs`
(it reads the same environment variables as the workflow) and pass it with
`--config src-tauri/tauri.release.conf.json`. The file is gitignored.
