#!/usr/bin/env node
// Writes src-tauri/tauri.release.conf.json (gitignored) from the release
// environment, for `tauri build --config src-tauri/tauri.release.conf.json`.
// See docs/releasing.md for the variables and secrets.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseConfig } from "./release-lib.mjs";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "tauri.release.conf.json");
const { config, notes } = releaseConfig(process.env);
writeFileSync(out, JSON.stringify(config, null, 2) + "\n");
for (const n of notes) console.warn(`::warning::${n}`);
console.log(`Wrote ${out}`);
