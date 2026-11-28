#!/usr/bin/env node
// Sets or checks the app version in package.json, tauri.conf.json,
// Cargo.toml and Cargo.lock.
//
//   node scripts/version.mjs 1.2.0          set the version
//   node scripts/version.mjs --check        all files agree
//   node scripts/version.mjs --check v1.2.0 ... and match this tag

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readVersions, setVersions, versionProblems } from "./release-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const paths = {
  packageJson: join(root, "package.json"),
  tauriConf: join(root, "src-tauri", "tauri.conf.json"),
  cargoToml: join(root, "src-tauri", "Cargo.toml"),
  cargoLock: join(root, "src-tauri", "Cargo.lock"),
};
const files = Object.fromEntries(Object.entries(paths).map(([k, p]) => [k, readFileSync(p, "utf8")]));
const [arg, tag] = process.argv.slice(2);

if (!arg || arg === "--check") {
  const versions = readVersions(files);
  const problems = versionProblems(versions, arg === "--check" ? tag : undefined);
  if (problems.length) {
    console.error(`Version problems:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Version ${versions["package.json"]}${tag ? ` matches ${tag}` : ""} in all manifests.`);
} else {
  const updated = setVersions(files, arg);
  for (const [k, text] of Object.entries(updated)) writeFileSync(paths[k], text);
  console.log(`Set version ${arg}. Next: update CHANGELOG.md, commit, then tag v${arg} and push the tag to start the release build.`);
}
