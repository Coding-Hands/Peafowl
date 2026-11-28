// Loads an OpenAPI document: parse (YAML or JSON), resolve external $refs
// through an injected reader (the app's Rust side), upgrade Swagger 2.0,
// validate, dereference and convert. Runs inside a Web Worker.

import { bundle } from "@scalar/json-magic/bundle";
import { dereference, upgrade, validate } from "@scalar/openapi-parser";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { convert, type ConvertOptions, type ConvertResult } from "./convert";

/** Where the root document came from. */
export type SpecSource = { kind: "file"; fileName: string } | { kind: "url"; url: string };

/** Reads a referenced document: a path relative to the spec's folder, or a URL. */
export type RefReader = (ref: { kind: "file"; path: string } | { kind: "url"; url: string }) => Promise<string>;

export interface LoadInput {
  text: string;
  source: SpecSource;
  /** Hosts the user agreed to fetch remote $refs from. */
  allowedHosts: string[];
  options: ConvertOptions;
}

export type LoadOutput =
  | { status: "needsHosts"; hosts: string[] }
  | {
      status: "ok";
      specVersion: string;
      upgradedFrom: string | null;
      errors: string[];
      result: ConvertResult;
    }
  | { status: "error"; message: string };

const FILE_ORIGIN = "/spec/";

export function parseDocument(text: string): unknown {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(text);
  return parseYaml(text, { maxAliasCount: 1000 });
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function versionOf(doc: Record<string, unknown>): string {
  return String(doc.openapi ?? doc.swagger ?? "");
}

export type DocumentOutput =
  | { status: "needsHosts"; hosts: string[] }
  | { status: "error"; message: string }
  | {
      status: "ok";
      /** External references inlined, not dereferenced (what the spec copy stores). */
      bundled: Record<string, unknown>;
      /** Fully dereferenced (may contain cycles). */
      doc: Record<string, unknown>;
      specVersion: string;
      upgradedFrom: string | null;
      errors: string[];
    };

/** Parses, bundles, upgrades, validates and dereferences a document. */
export async function loadDocument(input: Omit<LoadInput, "options">, readRef: RefReader): Promise<DocumentOutput> {
  let root: unknown;
  try {
    root = parseDocument(input.text);
  } catch (e) {
    return { status: "error", message: `The file isn't valid YAML or JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    return { status: "error", message: "The file doesn't contain an OpenAPI document." };
  }
  const original = versionOf(root as Record<string, unknown>);
  if (!original) return { status: "error", message: "This doesn't look like an OpenAPI document (no `openapi` or `swagger` field)." };
  if (!/^(2\.0|3\.[0-2](\.\d+)?)$/.test(original)) {
    return { status: "error", message: `OpenAPI version "${original}" isn't supported. Supported: 3.0, 3.1 (and Swagger 2.0, converted).` };
  }

  const blocked = new Set<string>();
  const allowed = new Set(input.allowedHosts);
  // References on the spec's own host need no extra confirmation.
  if (input.source.kind === "url") allowed.add(new URL(input.source.url).host);
  const origin = input.source.kind === "url" ? input.source.url : `${FILE_ORIGIN}${input.source.fileName}`;
  const loader = {
    type: "loader" as const,
    validate: (value: string) => !value.startsWith("#"),
    exec: async (value: string) => {
      try {
        let text: string;
        if (/^https?:\/\//i.test(value)) {
          const host = new URL(value).host;
          if (!allowed.has(host)) {
            blocked.add(host);
            return { ok: false as const };
          }
          text = await readRef({ kind: "url", url: value.split("#")[0] });
        } else if (value.startsWith(FILE_ORIGIN) && input.source.kind === "file") {
          text = await readRef({ kind: "file", path: value.slice(FILE_ORIGIN.length).split("#")[0] });
        } else {
          return { ok: false as const };
        }
        return { ok: true as const, data: parseDocument(text), raw: text };
      } catch {
        return { ok: false as const };
      }
    },
  };

  let bundled = (await bundle(root as Record<string, unknown>, { plugins: [loader], treeShake: false, origin })) as Record<string, unknown>;
  if (blocked.size) return { status: "needsHosts", hosts: [...blocked] };

  let upgradedFrom: string | null = null;
  if (original === "2.0") {
    const up = upgrade(bundled);
    if (!up.specification) return { status: "error", message: "The Swagger 2.0 document couldn't be converted." };
    bundled = up.specification as unknown as Record<string, unknown>;
    upgradedFrom = "2.0";
  }

  const validation = await validate(bundled);
  const errors = (validation.errors ?? []).map((e) => {
    const where = Array.isArray(e.path) ? e.path.join("/") : (e.path ?? "");
    return where ? `${e.message} (at ${where})` : e.message;
  });
  const deref = dereference(bundled);
  const doc = (deref.schema ?? deref.specification) as Record<string, unknown> | undefined;
  if (!doc) return { status: "error", message: errors[0] ?? "The document couldn't be resolved." };
  return { status: "ok", bundled, doc, specVersion: versionOf(bundled), upgradedFrom, errors };
}

export async function loadSpec(input: LoadInput, readRef: RefReader): Promise<LoadOutput> {
  const loaded = await loadDocument(input, readRef);
  if (loaded.status !== "ok") return loaded;
  return buildResult(input, loaded);
}

/** Converts a loaded document into an import plan with source metadata and a spec copy. */
export async function buildResult(input: LoadInput, loaded: Extract<DocumentOutput, { status: "ok" }>): Promise<Extract<LoadOutput, { status: "ok" }>> {
  const { bundled, doc, specVersion, upgradedFrom, errors } = loaded;
  const result = convert(doc, { ...input.options, specUrl: input.source.kind === "url" ? input.source.url : undefined });
  if (specVersion.startsWith("3.2")) {
    result.notes.unshift("OpenAPI 3.2 isn't fully supported yet; 3.2-only features may be missing.");
  }
  if (upgradedFrom) result.notes.unshift("Converted from Swagger 2.0 to OpenAPI 3.1 for import.");

  // Record the source for later spec sync (plan §7.5), and keep a
  // self-contained copy (external references inlined).
  const fileName =
    input.source.kind === "file"
      ? input.source.fileName
      : (new URL(input.source.url).pathname.split("/").pop() || "openapi.yaml");
  result.plan.openapi = {
    ...result.plan.openapi,
    specVersion,
    ...(upgradedFrom ? { convertedFrom: upgradedFrom } : {}),
    source: input.source.kind === "url" ? { url: input.source.url } : { file: input.source.fileName },
    sha256: await sha256(input.text),
    importedAt: new Date().toISOString(),
  };
  const asJson = /\.json$/i.test(fileName);
  result.plan.specCopy = [fileName, asJson ? JSON.stringify(bundled, null, 2) + "\n" : toYaml(bundled)];
  return { status: "ok", specVersion, upgradedFrom, errors, result };
}
