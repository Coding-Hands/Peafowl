import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript module without type declarations
import { isSemver, readVersions, releaseConfig, setVersions, versionProblems } from "./release-lib.mjs";

const files = {
  packageJson: '{\n  "name": "chapi-client",\n  "private": true,\n  "version": "0.1.0",\n  "dependencies": { "x": "1.0.0" }\n}\n',
  tauriConf: '{\n  "productName": "CHAPI Client",\n  "version": "0.1.0",\n  "identifier": "x"\n}\n',
  cargoToml: '[package]\nname = "chapi-client"\nversion = "0.1.0"\n\n[dependencies]\nserde = { version = "1" }\n',
  cargoLock: '[[package]]\nname = "aaa"\nversion = "0.1.0"\n\n[[package]]\nname = "chapi-client"\nversion = "0.1.0"\ndependencies = []\n',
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
    expect(releaseConfig({ TAURI_UPDATER_PUBKEY: "PUBKEY", GITHUB_REPOSITORY: "acme/chapi" }).config.plugins).toEqual({});
    const full = releaseConfig({ TAURI_UPDATER_PUBKEY: "PUBKEY", TAURI_SIGNING_PRIVATE_KEY: "SECRET", GITHUB_REPOSITORY: "acme/chapi", WINDOWS_CERTIFICATE_THUMBPRINT: "ABC123" });
    expect(full.notes).toEqual([]);
    expect(full.config).toEqual({
      bundle: {
        createUpdaterArtifacts: true,
        windows: { certificateThumbprint: "ABC123", digestAlgorithm: "sha256", timestampUrl: "http://timestamp.digicert.com" },
      },
      plugins: {
        updater: { pubkey: "PUBKEY", endpoints: ["https://github.com/acme/chapi/releases/latest/download/latest.json"], windows: { installMode: "passive" } },
      },
    });

    const cloud = releaseConfig({ WINDOWS_SIGN_COMMAND: 'trusted-signing-cli -e https://x -a acct -c profile "%1"' });
    expect(cloud.config.bundle.windows).toEqual({ signCommand: 'trusted-signing-cli -e https://x -a acct -c profile "%1"' });
  });
});
