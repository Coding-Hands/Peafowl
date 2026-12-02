#!/usr/bin/env node
// Prints the release notes for a version from CHANGELOG.md.
//
//   node scripts/release-notes.mjs 1.2.0           Markdown, for the GitHub release
//   node scripts/release-notes.mjs 1.2.0 --plain   plain text, for the in-app update banner
//
// Fails when CHANGELOG.md has no "## [1.2.0]" section, so a release can't go
// out without notes.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changelogSection, releaseNotesMarkdown, releaseNotesPlain } from "./release-lib.mjs";

const [version, flag] = process.argv.slice(2);
if (!version) {
  console.error("Usage: node scripts/release-notes.mjs <version> [--plain]");
  process.exit(2);
}
const changelog = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "CHANGELOG.md"), "utf8");
const section = changelogSection(changelog, version.replace(/^v/, ""));
if (!section) {
  console.error(`CHANGELOG.md has no entries under "## [${version.replace(/^v/, "")}]". Add them before releasing (docs/releasing.md).`);
  process.exit(1);
}
process.stdout.write(flag === "--plain" ? releaseNotesPlain(section) : releaseNotesMarkdown(section));
