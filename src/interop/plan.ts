// Import plans and export data shared by the Postman, Bruno and cURL
// converters (written and read by src-tauri/src/interop.rs).

import type { Auth, Body, DisabledParam, KeyValue, RequestDoc, RequestExample, RequestSettings, Scripts, Variable } from "../lib/types";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

export interface PlanRequest {
  kind: "request";
  name: string;
  description: string;
  method: string;
  url: string;
  disabledParams?: DisabledParam[];
  headers: KeyValue[];
  body: Body;
  auth: Auth;
  variables: Variable[];
  scripts: Scripts;
  settings: RequestSettings;
  examples?: RequestExample[];
  /** Source metadata (format, original ID). */
  source?: Obj;
}

export interface PlanFolder {
  kind: "folder";
  name: string;
  description: string;
  headers: KeyValue[];
  auth: Auth;
  variables: Variable[];
  items: PlanItem[];
  source?: Obj;
}

export type PlanItem = PlanFolder | PlanRequest;

export interface PlanEnvVar {
  name: string;
  value: string;
  secret: boolean;
  enabled: boolean;
}

export interface PlanEnvironment {
  name: string;
  variables: PlanEnvVar[];
}

export interface CollectionPlan {
  name: string;
  description: string;
  headers: KeyValue[];
  auth: Auth;
  variables: Variable[];
  items: PlanItem[];
  environments: PlanEnvironment[];
  source?: Obj;
}

/** Counts repeated notes ("… (3 requests)") instead of listing each one. */
export class Notes {
  private counts = new Map<string, number>();
  private order: string[] = [];
  add(note: string) {
    if (!this.counts.has(note)) this.order.push(note);
    this.counts.set(note, (this.counts.get(note) ?? 0) + 1);
  }
  list(): string[] {
    return this.order.map((n) => {
      const c = this.counts.get(n)!;
      return c > 1 ? `${n} (${c} times)` : n;
    });
  }
}

export const NO_SCRIPTS: Scripts = { preRequest: "", postResponse: "" };

export function newRequest(name: string): PlanRequest {
  return {
    kind: "request",
    name,
    description: "",
    method: "GET",
    url: "",
    headers: [],
    body: { type: "none" },
    auth: { type: "inherit" },
    variables: [],
    scripts: { ...NO_SCRIPTS },
    settings: {},
  };
}

export function newFolder(name: string): PlanFolder {
  return { kind: "folder", name, description: "", headers: [], auth: { type: "inherit" }, variables: [], items: [] };
}

/** Counts of what a plan will create, for the import preview. */
export function planStats(plan: CollectionPlan): { requests: number; folders: number; scripts: number } {
  let requests = 0;
  let folders = 0;
  let scripts = 0;
  const walk = (items: PlanItem[]) => {
    for (const item of items) {
      if (item.kind === "folder") {
        folders++;
        walk(item.items);
      } else {
        requests++;
        if (item.scripts.preRequest.trim()) scripts++;
        if (item.scripts.postResponse.trim()) scripts++;
      }
    }
  };
  walk(plan.items);
  return { requests, folders, scripts };
}

/** Removes every script from a plan (when the user chooses not to import them). */
export function withoutScripts(plan: CollectionPlan): CollectionPlan {
  const strip = (items: PlanItem[]): PlanItem[] =>
    items.map((i) => (i.kind === "folder" ? { ...i, items: strip(i.items) } : { ...i, scripts: { ...NO_SCRIPTS } }));
  return { ...plan, items: strip(plan.items) };
}

/** Calls the script sandbox doesn't support, found in imported scripts (plan §6.5). */
const UNSUPPORTED_CALLS: [RegExp, string][] = [
  [/\bpm\.sendRequest\b/, "pm.sendRequest"],
  [/\bbru\.sendRequest\b/, "bru.sendRequest"],
  [/\bpm\.cookies\b/, "pm.cookies"],
  [/\bpm\.visualizer\b/, "pm.visualizer"],
  [/\bpm\.vault\b/, "pm.vault"],
  [/\bpm\.require\b/, "pm.require"],
  [/\bsetNextRequest\b/, "setNextRequest"],
  [/\bbru\.getProcessEnv\b/, "bru.getProcessEnv"],
  [/\bbru\.sleep\b/, "bru.sleep"],
  [/\bbru\.runner\b/, "bru.runner"],
  [/\brequire\s*\(/, "require()"],
  [/\bawait\b/, "await (scripts run synchronously)"],
  [/\bsetTimeout\b/, "setTimeout"],
  [/\bxml2Json\b/, "xml2Json"],
  [/\bcheerio\b/, "cheerio"],
];

export function unsupportedCalls(code: string): string[] {
  return UNSUPPORTED_CALLS.filter(([re]) => re.test(code)).map(([, name]) => name);
}

/** Notes for scripts using unsupported calls, e.g. "Login: pm.sendRequest". */
export function scriptNotes(plan: CollectionPlan): string[] {
  const notes: string[] = [];
  const walk = (items: PlanItem[], trail: string) => {
    for (const item of items) {
      const where = trail ? `${trail} / ${item.name}` : item.name;
      if (item.kind === "folder") walk(item.items, where);
      else {
        const calls = unsupportedCalls(`${item.scripts.preRequest}\n${item.scripts.postResponse}`);
        if (calls.length) notes.push(`${where}: script uses ${calls.join(", ")}, which isn't supported and will fail when run.`);
      }
    }
  };
  walk(plan.items, "");
  return notes;
}

// --- Export data (interop::export_data) ---------------------------------------------------

export interface ExportFolder {
  path: string;
  name: string;
  description: string;
  headers: KeyValue[];
  auth: Auth;
  variables: Variable[];
  items: ExportItem[];
  /** OpenAPI source metadata (collections imported from a spec). */
  openapi?: unknown;
}

export type ExportItem = ({ kind: "folder" } & ExportFolder) | { kind: "request"; path: string; doc: RequestDoc; openapi?: unknown };

export interface ExportEnvironment {
  name: string;
  variables: { name: string; value: string; secret: boolean; enabled: boolean }[];
}

export interface ExportData {
  kind: "collection" | "folder";
  root: ExportFolder;
  environments: ExportEnvironment[];
  problems: string[];
  /** The saved copy of the spec the collection was imported from. */
  specCopy?: string | null;
}

export interface TextFile {
  path: string;
  text: string;
}

/** A file or folder name that is safe on every OS. */
export function safeName(name: string, fallback = "Untitled"): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned) return fallback;
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `${cleaned}_` : cleaned;
}
