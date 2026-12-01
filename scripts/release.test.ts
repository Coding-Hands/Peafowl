import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript module without type declarations
import { changelogSection, isSemver, readVersions, releaseConfig, releaseNotesMarkdown, releaseNotesPlain, setVersions, unwrapMarkdown, versionProblems } from "./release-lib.mjs";

const files = {
  packageJson: '{\n  "name": "peafowl",\n  "private": true,\n  "version": "0.1.0",\n  "dependencies": { "x": "1.0.0" }\n}\n',
  tauriConf: '{\n  "productName": "Peafowl",\n  "version": "0.1.0",\n  "identifier": "x"\n}\n',
  cargoToml: '[package]\nname = "peafowl"\nversion = "0.1.0"\n\n[dependencies]\nserde = { version = "1" }\n',
  cargoLock: '[[package]]\nname = "aaa"\nversion = "0.1.0"\n\n[[package]]\nname = "peafowl"\nversion = "0.1.0"\ndependencies = []\n',
};

describe("release versions", () => {
  it("reads, sets and checks versions without touching anything else", () => {
    expect(readVersions(files)).toEqual({
      "package.json": "0.1.0",
      "src-tauri/tauri.conf.json": "0.1.0",
      "src-tauri/Cargo.toml": "0.1.0",
      "src-tauri/Cargo.lock": "0.1.0",
    });
    const next = setVersions(files, "1.2.0-beta.1");
    expect(readVersions(next)).toEqual({
      "package.json": "1.2.0-beta.1",
      "src-tauri/tauri.conf.json": "1.2.0-beta.1",
      "src-tauri/Cargo.toml": "1.2.0-beta.1",
      "src-tauri/Cargo.lock": "1.2.0-beta.1",
    });
    expect(next.cargoLock).toContain('name = "aaa"\nversion = "0.1.0"');
    expect(next.packageJson).toContain('"x": "1.0.0"');
    expect(next.cargoToml).toContain('serde = { version = "1" }');
    expect(() => setVersions(files, "v1.2")).toThrow(/semantic version/);
    expect(isSemver("1.0.0+build.5")).toBe(true);

    expect(versionProblems(readVersions(next), "refs/tags/v1.2.0-beta.1")).toEqual([]);
    expect(versionProblems(readVersions(next), "v1.2.0")).toEqual(["tag v1.2.0 doesn't match version v1.2.0-beta.1"]);
    expect(versionProblems({ ...readVersions(files), "src-tauri/Cargo.toml": "0.2.0" })).toEqual(["src-tauri/Cargo.toml has 0.2.0, package.json has 0.1.0"]);
  });

  it("matches the repository's real manifests", () => {
    const real = {
      packageJson: readFileSync("package.json", "utf8"),
      tauriConf: readFileSync("src-tauri/tauri.conf.json", "utf8"),
      cargoToml: readFileSync("src-tauri/Cargo.toml", "utf8"),
      cargoLock: readFileSync("src-tauri/Cargo.lock", "utf8"),
    };
    expect(versionProblems(readVersions(real))).toEqual([]);
  });
});

describe("release config", () => {
  it("configures the updater and Windows signing only when their secrets exist", () => {
    const none = releaseConfig({});
    expect(none.config).toEqual({ bundle: {}, plugins: {} });
    expect(none.notes.join(" ")).toMatch(/Updater not configured.*unsigned/s);

    // Without the private key the updater artifacts can't be signed.
    expect(releaseConfig({ TAURI_UPDATER_PUBKEY: "PUBKEY", GITHUB_REPOSITORY: "acme/peafowl" }).config.plugins).toEqual({});
    const full = releaseConfig({ TAURI_UPDATER_PUBKEY: "PUBKEY", TAURI_SIGNING_PRIVATE_KEY: "SECRET", GITHUB_REPOSITORY: "acme/peafowl", WINDOWS_CERTIFICATE_THUMBPRINT: "ABC123" });
    expect(full.notes).toEqual([]);
    expect(full.config).toEqual({
      bundle: {
        createUpdaterArtifacts: true,
        windows: { certificateThumbprint: "ABC123", digestAlgorithm: "sha256", timestampUrl: "http://timestamp.digicert.com" },
      },
      plugins: {
        updater: { pubkey: "PUBKEY", endpoints: ["https://github.com/acme/peafowl/releases/latest/download/latest.json"], windows: { installMode: "passive" } },
      },
    });

    const cloud = releaseConfig({ WINDOWS_SIGN_COMMAND: 'trusted-signing-cli -e https://x -a acct -c profile "%1"' });
    expect(cloud.config.bundle.windows).toEqual({ signCommand: 'trusted-signing-cli -e https://x -a acct -c profile "%1"' });
  });
});

describe("release notes", () => {
  const changelog = [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    "## [1.2.0] - 2027-01-15",
    "",
    "### Added",
    "",
    "- **Save and commit** (`Mod+Shift+S`): save, then",
    "  commit what changed. See [the docs](https://example.com).",
    "- Second item.",
    "",
    "A closing paragraph that is",
    "wrapped over two lines.",
    "",
    "## [1.1.0] - 2027-01-01",
    "",
    "- Older entry.",
    "",
    "[Unreleased]: https://github.com/acme/peafowl/compare/v1.2.0...HEAD",
    "[1.2.0]: https://github.com/acme/peafowl/compare/v1.1.0...v1.2.0",
    "[1.1.0]: https://github.com/acme/peafowl/releases/tag/v1.1.0",
    "",
  ].join("\r\n");

  it("finds a version's section and its compare link", () => {
    const section = changelogSection(changelog, "1.2.0");
    expect(section.link).toBe("https://github.com/acme/peafowl/compare/v1.1.0...v1.2.0");
    expect(section.body.startsWith("### Added")).toBe(true);
    expect(section.body).not.toContain("1.1.0");
    // The last section stops at the link references.
    expect(changelogSection(changelog, "1.1.0")?.body).toBe("- Older entry.");
    expect(changelogSection(changelog, "9.9.9")).toBeNull();
    expect(changelogSection(changelog, "Unreleased")).toBeNull(); // empty
  });

  it("unwraps hard-wrapped list items and paragraphs, but not code blocks", () => {
    expect(unwrapMarkdown("- one\n  two\n- three\n\npara\ngraph\n### Head\nnext")).toBe("- one two\n- three\n\npara graph\n### Head\nnext");
    expect(unwrapMarkdown("```\na\nb\n```")).toBe("```\na\nb\n```");
  });

  it("gives Markdown for GitHub and plain text for the update banner", () => {
    const section = changelogSection(changelog, "1.2.0");
    expect(releaseNotesMarkdown(section)).toBe(
      "### Added\n\n- **Save and commit** (`Mod+Shift+S`): save, then commit what changed. See [the docs](https://example.com).\n- Second item.\n\nA closing paragraph that is wrapped over two lines.\n\n**Full changelog:** https://github.com/acme/peafowl/compare/v1.1.0...v1.2.0\n",
    );
    expect(releaseNotesPlain(section)).toBe(
      "Added\n\n- Save and commit (Mod+Shift+S): save, then commit what changed. See the docs.\n- Second item.\n\nA closing paragraph that is wrapped over two lines.\n",
    );
  });

  it("has notes for the current version in the real CHANGELOG.md", () => {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    expect(changelogSection(readFileSync("CHANGELOG.md", "utf8"), version)).not.toBeNull();
  });
});
