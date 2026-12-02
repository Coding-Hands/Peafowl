// Pure helpers for the release scripts (tested in release.test.ts).

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

export function isSemver(v) {
  return SEMVER.test(v);
}

/** The app version in each manifest. */
export function readVersions({ packageJson, tauriConf, cargoToml, cargoLock }) {
  const pkgSection = cargoToml.match(/\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  const lock = cargoLock?.match(/\[\[package\]\]\s*\nname = "peafowl"\s*\nversion = "([^"]+)"/);
  return {
    "package.json": JSON.parse(packageJson).version,
    "src-tauri/tauri.conf.json": JSON.parse(tauriConf).version,
    "src-tauri/Cargo.toml": pkgSection?.[1],
    ...(cargoLock !== undefined ? { "src-tauri/Cargo.lock": lock?.[1] } : {}),
  };
}

/** Sets the app version in each manifest, changing nothing else. */
export function setVersions(files, version) {
  if (!isSemver(version)) throw new Error(`"${version}" isn't a semantic version (for example 1.2.3 or 1.3.0-beta.1).`);
  const replaceOnce = (text, re, label) => {
    if (!re.test(text)) throw new Error(`Couldn't find the version in ${label}.`);
    return text.replace(re, (_, a, b) => `${a}${version}${b}`);
  };
  return {
    packageJson: replaceOnce(files.packageJson, /^(\s*"version":\s*")[^"]+(")/m, "package.json"),
    tauriConf: replaceOnce(files.tauriConf, /^(\s*"version":\s*")[^"]+(")/m, "tauri.conf.json"),
    cargoToml: replaceOnce(files.cargoToml, /(\[package\][\s\S]*?^version\s*=\s*")[^"]+(")/m, "Cargo.toml"),
    ...(files.cargoLock !== undefined
      ? { cargoLock: replaceOnce(files.cargoLock, /(\[\[package\]\]\s*\nname = "peafowl"\s*\nversion = ")[^"]+(")/, "Cargo.lock") }
      : {}),
  };
}

/** Problems with the versions: mismatches, or a tag that doesn't match. */
export function versionProblems(versions, tag) {
  const problems = [];
  const values = Object.values(versions);
  const first = values[0];
  for (const [file, v] of Object.entries(versions)) {
    if (!v) problems.push(`${file}: no version found`);
    else if (v !== first) problems.push(`${file} has ${v}, package.json has ${first}`);
  }
  if (first && !isSemver(first)) problems.push(`"${first}" isn't a semantic version`);
  if (tag && tag.replace(/^refs\/tags\//, "") !== `v${first}`) problems.push(`tag ${tag} doesn't match version v${first}`);
  return problems;
}

/**
 * Release-only Tauri config: the updater's public key and endpoint, signed
 * updater artifacts, and Windows code signing when a certificate is set up.
 * Returns null fields when the corresponding secret isn't available.
 */
export function releaseConfig(env) {
  const config = { bundle: {}, plugins: {} };
  const notes = [];
  const pubkey = (env.TAURI_UPDATER_PUBKEY ?? "").trim();
  const repo = (env.GITHUB_REPOSITORY ?? "").trim();
  const privateKey = (env.TAURI_SIGNING_PRIVATE_KEY ?? "").trim();
  if (pubkey && repo && privateKey) {
    config.plugins.updater = {
      pubkey,
      endpoints: [`https://github.com/${repo}/releases/latest/download/latest.json`],
      windows: { installMode: "passive" },
    };
    config.bundle.createUpdaterArtifacts = true;
  } else {
    notes.push("Updater not configured (TAURI_UPDATER_PUBKEY, TAURI_SIGNING_PRIVATE_KEY or GITHUB_REPOSITORY missing): this build won't update itself.");
  }
  const thumbprint = (env.WINDOWS_CERTIFICATE_THUMBPRINT ?? "").trim();
  if (thumbprint) {
    config.bundle.windows = {
      certificateThumbprint: thumbprint,
      digestAlgorithm: "sha256",
      timestampUrl: env.WINDOWS_TIMESTAMP_URL || "http://timestamp.digicert.com",
    };
  } else if ((env.WINDOWS_SIGN_COMMAND ?? "").trim()) {
    // For cloud signing (e.g. Azure Trusted Signing): "%1" is the file.
    config.bundle.windows = { signCommand: env.WINDOWS_SIGN_COMMAND.trim() };
  } else {
    notes.push("Windows code signing not configured: installers will be unsigned (SmartScreen warnings).");
  }
  if (!config.plugins.updater) delete config.plugins.updater;
  return { config, notes };
}

/**
 * The body of a version's section in CHANGELOG.md (between "## [x.y.z]" and
 * the next "## [" heading), or null when there is no such section. The
 * "Full changelog" compare link comes from the "[x.y.z]: …" reference at the
 * bottom of the file, when there is one.
 */
export function changelogSection(changelog, version) {
  const text = changelog.replace(/\r\n/g, "\n");
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, "m").exec(text);
  if (!heading) return null;
  const rest = text.slice(heading.index + heading[0].length);
  const next = rest.search(/^## \[|^\[[^\]]+\]: /m);
  const body = (next === -1 ? rest : rest.slice(0, next)).trim();
  if (!body) return null;
  const link = new RegExp(`^\\[${escaped}\\]: (\\S+)`, "m").exec(text)?.[1];
  return { body, link };
}

/**
 * Joins hard-wrapped lines: GitHub release notes and the in-app update
 * banner both show every newline, so a list item or paragraph must be one
 * line.
 */
export function unwrapMarkdown(markdown) {
  const out = [];
  let inFence = false;
  let joinable = false; // whether the previous line is prose that can take a continuation
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      joinable = false;
      continue;
    }
    const blank = line.trim() === "";
    const starts = /^\s*([-*+] |\d+\. |#|>)/.test(line);
    if (!inFence && joinable && !blank && !starts) {
      out[out.length - 1] += ` ${line.trim()}`;
      continue;
    }
    out.push(line);
    joinable = !inFence && !blank && !/^\s*#/.test(line);
  }
  return out.join("\n");
}

/** Release notes for GitHub: the changelog section as Markdown. */
export function releaseNotesMarkdown(section) {
  const body = unwrapMarkdown(section.body);
  return section.link ? `${body}\n\n**Full changelog:** ${section.link}\n` : `${body}\n`;
}

/**
 * Release notes for the in-app update banner, which shows plain text: no
 * Markdown emphasis, code spans, link syntax or heading markers.
 */
export function releaseNotesPlain(section) {
  return (
    unwrapMarkdown(section.body)
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/`([^`]+)`/g, "$1")
      .trim() + "\n"
  );
}
