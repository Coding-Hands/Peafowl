import type { Body, BodyType, InheritedHeader, KeyValue, RequestDoc, VariableInfo } from "./types";

export const COMMON_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const DEFAULT_TIMEOUT_MS = 30_000;

export function emptyRequest(): RequestDoc {
  return {
    id: null,
    name: "Untitled request",
    description: "",
    method: "GET",
    url: "",
    headers: [],
    body: { type: "none" },
    examples: [],
    auth: { type: "inherit" },
    variables: [],
    scripts: { preRequest: "", postResponse: "" },
    settings: {},
  };
}

/** Structural equality for drafts (all plain JSON data). */
export function sameDoc(a: RequestDoc, b: RequestDoc): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const isEnabled = (kv: { enabled?: boolean }) => kv.enabled !== false;

// --- Query string <-> URL ----------------------------------------------------

export interface SplitUrl {
  base: string;
  params: KeyValue[];
  hash: string;
}

/**
 * Splits a URL into base, query parameters and fragment. Values are kept
 * exactly as written (not decoded) so `{{variables}}` and existing encoding
 * survive a round trip through the Params table.
 */
export function splitUrl(url: string): SplitUrl {
  const hashAt = url.indexOf("#");
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = beforeHash.indexOf("?");
  if (queryAt === -1) return { base: beforeHash, params: [], hash };
  const query = beforeHash.slice(queryAt + 1);
  const params = query
    .split("&")
    .filter((part) => part !== "")
    .map((part) => {
      const eq = part.indexOf("=");
      return eq === -1 ? { key: part, value: "" } : { key: part.slice(0, eq), value: part.slice(eq + 1) };
    });
  return { base: beforeHash.slice(0, queryAt), params, hash };
}

export function joinUrl({ base, params, hash }: SplitUrl): string {
  const query = params
    .filter((p) => p.key !== "" || p.value !== "")
    .map((p) => (p.value === "" ? p.key : `${p.key}=${p.value}`))
    .join("&");
  return `${base}${query ? `?${query}` : ""}${hash}`;
}

// --- Body helpers ------------------------------------------------------------

/** Text-based bodies keep their text when switching between them. */
export function changeBodyType(body: Body, type: BodyType): Body {
  const text = "text" in body ? body.text : "";
  switch (type) {
    case "none":
      return { type };
    case "json":
    case "text":
    case "xml":
      return { type, text };
    case "formUrlEncoded":
      return { type, fields: body.type === "multipart" ? body.fields.filter((f) => f.type !== "file").map(({ type: _t, ...kv }) => kv) : [] };
    case "multipart":
      return { type, fields: body.type === "formUrlEncoded" ? [...body.fields] : [] };
    case "binary":
      return { type, file: null };
  }
}

/** The Content-Type the engine adds when the user hasn't set one. */
export function defaultContentType(body: Body): string | null {
  switch (body.type) {
    case "json":
      return body.text ? "application/json" : null;
    case "text":
      return body.text ? "text/plain; charset=utf-8" : null;
    case "xml":
      return body.text ? "application/xml" : null;
    case "formUrlEncoded":
      return "application/x-www-form-urlencoded";
    case "multipart":
      return "multipart/form-data; boundary=…";
    case "binary":
      return "application/octet-stream";
    default:
      return null;
  }
}

export function hasHeader(headers: KeyValue[], name: string): boolean {
  const lower = name.toLowerCase();
  return headers.some((h) => isEnabled(h) && h.key.trim().toLowerCase() === lower);
}

/**
 * The request with the headers it inherits from its collection and folders
 * added (as sent: the request's own enabled header wins), for code snippets.
 */
export function withInheritedHeaders(doc: RequestDoc, inherited: InheritedHeader[] | undefined): RequestDoc {
  if (!inherited?.length) return doc;
  const extra = inherited.filter((h) => !hasHeader(doc.headers, h.key)).map((h) => ({ key: h.key, value: h.value }));
  return extra.length ? { ...doc, headers: [...extra, ...doc.headers] } : doc;
}

/** Distinct `{{variable}}` names used anywhere in a request. */
export function variablesIn(doc: RequestDoc): string[] {
  const texts = [doc.url, ...doc.headers.filter(isEnabled).flatMap((h) => [h.key, h.value])];
  const b = doc.body;
  if ("text" in b) texts.push(b.text);
  if ("fields" in b) texts.push(...b.fields.filter(isEnabled).flatMap((f) => [f.key, f.value]));
  if (b.type === "binary" && b.file) texts.push(b.file);
  const names = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) names.add(m[1]);
  return [...names];
}

// --- JSON formatting ---------------------------------------------------------

/**
 * Re-indents JSON without parsing it into JavaScript values, so numbers
 * beyond 2^53, long decimals and escape sequences are preserved exactly.
 * Returns null if the text is not valid JSON.
 */
export function formatJson(text: string, indent = 2): string | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const pad = (n: number) => " ".repeat(n * indent);
  let out = "";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    switch (c) {
      case '"':
        inString = true;
        out += c;
        break;
      case "{":
      case "[": {
        // Keep empty containers on one line.
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === (c === "{" ? "}" : "]")) {
          out += c + text[j];
          i = j;
        } else {
          depth++;
          out += c + "\n" + pad(depth);
        }
        break;
      }
      case "}":
      case "]":
        depth--;
        out += "\n" + pad(depth) + c;
        break;
      case ",":
        out += ",\n" + pad(depth);
        break;
      case ":":
        out += ": ";
        break;
      default:
        if (!/\s/.test(c)) out += c;
    }
  }
  return out;
}

export function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const essence = contentType.split(";")[0].trim().toLowerCase();
  return essence === "application/json" || essence.endsWith("+json");
}

export type ViewerLanguage = "json" | "xml" | "html" | "text";

export function languageFor(contentType: string | null, text: string): ViewerLanguage {
  const essence = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (isJsonContentType(contentType)) return "json";
  if (essence === "text/html") return "html";
  if (essence.endsWith("/xml") || essence.endsWith("+xml")) return "xml";
  if (!contentType) {
    const t = text.trimStart();
    if (t.startsWith("{") || t.startsWith("[")) return formatJson(text) !== null ? "json" : "text";
    if (t.startsWith("<")) return "xml";
  }
  return "text";
}

// --- Formatting --------------------------------------------------------------

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export type StatusTone = "success" | "redirect" | "client" | "server" | "info";

export function statusTone(status: number): StatusTone {
  if (status >= 500) return "server";
  if (status >= 400) return "client";
  if (status >= 300) return "redirect";
  if (status >= 200) return "success";
  return "info";
}

// --- Cookies -----------------------------------------------------------------

export interface ParsedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: string;
  maxAge?: string;
  sameSite?: string;
  secure: boolean;
  httpOnly: boolean;
}

/** Parses one Set-Cookie header value (RFC 6265 §5.2, leniently). */
export function parseSetCookie(header: string): ParsedCookie | null {
  const [pair, ...attrs] = header.split(";");
  const eq = pair.indexOf("=");
  if (eq === -1) return null;
  const cookie: ParsedCookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    secure: false,
    httpOnly: false,
  };
  if (!cookie.name) return null;
  for (const attr of attrs) {
    const i = attr.indexOf("=");
    const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
    const val = i === -1 ? "" : attr.slice(i + 1).trim();
    if (key === "domain") cookie.domain = val;
    else if (key === "path") cookie.path = val;
    else if (key === "expires") cookie.expires = val;
    else if (key === "max-age") cookie.maxAge = val;
    else if (key === "samesite") cookie.sameSite = val;
    else if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
  }
  return cookie;
}

// --- Variables -----------------------------------------------------------------

const VAR_PATTERN = /\{\{([^{}]*)\}\}/g;

/**
 * Substitutes known variables for display. Mirrors the Rust resolver: values
 * are inserted once (not re-expanded) and unknown names are kept as written.
 * Secret values arrive masked, so the preview never shows them.
 */
export function previewResolve(text: string, variables: VariableInfo[]): { text: string; unresolved: string[] } {
  const byName = new Map(variables.map((v) => [v.name, v.value]));
  const unresolved = new Set<string>();
  const out = text.replace(VAR_PATTERN, (whole, raw: string) => {
    const name = raw.trim();
    if (!name) return whole;
    const value = byName.get(name);
    if (value === undefined) {
      unresolved.add(name);
      return whole;
    }
    return value;
  });
  return { text: out, unresolved: [...unresolved] };
}

/** Rewrites `path` if it is `from` or inside it; otherwise returns it unchanged. */
export function remapPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length);
  return path;
}

export function isUnder(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}
