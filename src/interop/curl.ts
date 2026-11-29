// Converts a cURL command line into a request (plan §6.7). Handles POSIX
// shell quoting (including $'…'), the Windows cmd style browsers produce
// ("Copy as cURL (cmd)", with ^ escapes) and PowerShell backtick line
// continuations. Options that can't be represented are reported.

import { DEFAULT_TIMEOUT_MS } from "../lib/http";
import type { Body, KeyValue, MultipartField } from "../lib/types";
import { newRequest, type PlanRequest } from "./plan";

export interface CurlResult {
  request: PlanRequest;
  notes: string[];
}

/** Whether pasted text looks like a cURL command. */
export function looksLikeCurl(text: string): boolean {
  return /^\s*(\$\s+)?curl(\.exe)?\s/i.test(text);
}

// --- Tokenizing ------------------------------------------------------------------------

function ansiC(body: string): string {
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|.)/gs, (_, e: string) => {
    switch (e[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "a":
        return "\u0007";
      case "b":
        return "\b";
      case "e":
      case "E":
        return "\u001b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "x":
        return String.fromCharCode(parseInt(e.slice(1), 16));
      case "u":
      case "U":
        return String.fromCodePoint(parseInt(e.slice(1), 16));
      default:
        return /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : e;
    }
  });
}

/** Splits a command line into arguments (POSIX shell rules). */
export function tokenize(input: string): string[] {
  let text = input.replace(/\r\n/g, "\n");
  // Windows cmd style: ^ escapes the next character and continues lines.
  if (/\^"/.test(text) || /\s\^\n/.test(text)) {
    text = text.replace(/\^\n/g, " ").replace(/\^(.)/g, "$1");
  }
  // PowerShell line continuation.
  text = text.replace(/`\n/g, " ");

  const out: string[] = [];
  let cur = "";
  let has = false;
  let i = 0;
  const push = () => {
    if (has) out.push(cur);
    cur = "";
    has = false;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\\" && text[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      i++;
      continue;
    }
    has = true;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end === -1 ? text.length : end;
      cur += text.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === "$" && text[i + 1] === "'") {
      let j = i + 2;
      let body = "";
      while (j < text.length && text[j] !== "'") {
        if (text[j] === "\\" && j + 1 < text.length) {
          body += text.slice(j, j + 2);
          j += 2;
        } else body += text[j++];
      }
      cur += ansiC(body);
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\" && j + 1 < text.length && '"\\$`\n'.includes(text[j + 1])) {
          if (text[j + 1] !== "\n") cur += text[j + 1];
          j += 2;
        } else cur += text[j++];
      }
      i = j + 1;
    } else if (c === "\\" && i + 1 < text.length) {
      cur += text[i + 1];
      i += 2;
    } else if ((c === "&" || c === "|" || c === ";") && !cur.length) {
      // A second command (&&, ||, ;, |) ends this one.
      out.push("\u0000end");
      break;
    } else {
      cur += c;
      i++;
    }
  }
  push();
  return out;
}

// --- Options ------------------------------------------------------------------------------

/** Short options that take a value. */
const SHORT_WITH_VALUE = new Set("XHdFuAbeExmoTCrwUyYzcKDQtP".split(""));

const LONG_ALIASES: Record<string, string> = {
  X: "request",
  H: "header",
  d: "data",
  F: "form",
  u: "user",
  A: "user-agent",
  b: "cookie",
  e: "referer",
  G: "get",
  I: "head",
  L: "location",
  k: "insecure",
  m: "max-time",
  x: "proxy",
  E: "cert",
  o: "output",
  T: "upload-file",
  c: "cookie-jar",
  U: "proxy-user",
};

const LONG_WITH_VALUE = new Set([
  "request",
  "header",
  "data",
  "data-raw",
  "data-binary",
  "data-ascii",
  "data-urlencode",
  "json",
  "form",
  "form-string",
  "user",
  "user-agent",
  "cookie",
  "referer",
  "max-time",
  "connect-timeout",
  "url",
  "proxy",
  "proxy-user",
  "cert",
  "key",
  "cacert",
  "capath",
  "output",
  "upload-file",
  "cookie-jar",
  "oauth2-bearer",
  "resolve",
  "connect-to",
  "interface",
  "retry",
  "limit-rate",
  "max-redirs",
  "write-out",
  "range",
  "aws-sigv4",
  "request-target",
  "unix-socket",
  "cert-type",
  "key-type",
  "pass",
  "dns-servers",
  "local-port",
  "trace",
  "trace-ascii",
  "config",
  "header-file",
]);

/** Options that change nothing the app models (output, verbosity, protocol). */
const IGNORED = new Set([
  "silent",
  "show-error",
  "verbose",
  "include",
  "fail",
  "fail-with-body",
  "globoff",
  "no-buffer",
  "progress-bar",
  "http1.1",
  "http1.0",
  "http2",
  "http2-prior-knowledge",
  "http3",
  "compressed",
  "tr-encoding",
  "path-as-is",
  "output",
  "write-out",
  "remote-name",
  "remote-header-name",
  "no-progress-meter",
  "location-trusted",
  "max-redirs",
  "connect-timeout",
  "retry",
  "trace",
  "trace-ascii",
]);

interface Parsed {
  method: string | null;
  url: string | null;
  headers: KeyValue[];
  data: { kind: "data" | "raw" | "binary" | "urlencode" | "json"; value: string }[];
  form: MultipartField[];
  user: string | null;
  bearer: string | null;
  get: boolean;
  head: boolean;
  insecure: boolean;
  maxTime: number | null;
}

function encodeComponent(s: string): string {
  return encodeURIComponent(s).replace(/%20/g, "+");
}

/** --data-urlencode forms: "content", "=content", "name=content", "@file", "name@file". */
function urlencodeArg(value: string, notes: string[]): string {
  const eq = value.indexOf("=");
  const at = value.indexOf("@");
  if (eq === 0) return encodeComponent(value.slice(1));
  if (eq > 0 && (at === -1 || eq < at)) return `${value.slice(0, eq)}=${encodeComponent(value.slice(eq + 1))}`;
  if (at >= 0) {
    notes.push(`--data-urlencode ${value}: reading data from a file isn't supported; add the content yourself.`);
    return "";
  }
  return encodeComponent(value);
}

function decodeForm(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

function headerValue(headers: KeyValue[], name: string): string | null {
  const h = headers.find((x) => x.key.toLowerCase() === name.toLowerCase());
  return h ? h.value : null;
}

/** The URL's path: the tree already shows the method next to the name. */
function requestName(url: string): string {
  return (url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/)[0] || "/").slice(0, 80);
}

export function parseCurl(command: string): CurlResult {
  const notes: string[] = [];
  let args = tokenize(command.trim().replace(/^\$\s+/, ""));
  const end = args.indexOf("\u0000end");
  if (end !== -1) {
    args = args.slice(0, end);
    notes.push("Only the first command was imported.");
  }
  if (!args.length || !/^curl(\.exe)?$/i.test(args[0])) {
    throw new Error("This doesn't look like a cURL command (it should start with “curl”).");
  }
  const p: Parsed = {
    method: null,
    url: null,
    headers: [],
    data: [],
    form: [],
    user: null,
    bearer: null,
    get: false,
    head: false,
    insecure: false,
    maxTime: null,
  };
  const unsupported = new Set<string>();

  const apply = (name: string, value: string | null) => {
    switch (name) {
      case "request":
        p.method = (value ?? "").toUpperCase();
        break;
      case "header": {
        const v = value ?? "";
        if (v.startsWith("@")) {
          unsupported.add("headers from a file (-H @file)");
          break;
        }
        const colon = v.indexOf(":");
        if (colon === -1) {
          // "Name;" sends an empty header.
          if (v.endsWith(";")) p.headers.push({ key: v.slice(0, -1).trim(), value: "" });
          break;
        }
        const key = v.slice(0, colon).trim();
        const val = v.slice(colon + 1).trim();
        // "Name:" with no value removes a header curl would add; nothing to do.
        if (key && val) p.headers.push({ key, value: val });
        break;
      }
      case "data":
      case "data-ascii":
        p.data.push({ kind: "data", value: value ?? "" });
        break;
      case "data-raw":
        p.data.push({ kind: "raw", value: value ?? "" });
        break;
      case "data-binary":
        p.data.push({ kind: "binary", value: value ?? "" });
        break;
      case "data-urlencode":
        p.data.push({ kind: "urlencode", value: urlencodeArg(value ?? "", notes) });
        break;
      case "json":
        p.data.push({ kind: "json", value: value ?? "" });
        break;
      case "form":
      case "form-string": {
        const v = value ?? "";
        const eq = v.indexOf("=");
        if (eq <= 0) break;
        const key = v.slice(0, eq);
        let val = v.slice(eq + 1);
        if (name === "form" && val.startsWith("@")) {
          p.form.push({ key, value: val.slice(1).split(";")[0], type: "file" });
        } else if (name === "form" && val.startsWith("<")) {
          notes.push(`--form ${key}=<file: reading a field's text from a file isn't supported; the field was left empty.`);
          p.form.push({ key, value: "" });
        } else {
          if (name === "form") val = val.replace(/;type=[^;]*$/, "");
          p.form.push({ key, value: val });
        }
        break;
      }
      case "user":
        p.user = value ?? "";
        break;
      case "oauth2-bearer":
        p.bearer = value ?? "";
        break;
      case "user-agent":
        p.headers.push({ key: "User-Agent", value: value ?? "" });
        break;
      case "cookie":
        if (value && !value.includes("=")) unsupported.add("cookies from a file (-b file)");
        else if (value) p.headers.push({ key: "Cookie", value });
        break;
      case "referer":
        p.headers.push({ key: "Referer", value: value ?? "" });
        break;
      case "get":
        p.get = true;
        break;
      case "head":
        p.head = true;
        break;
      case "location":
        break; // The app follows redirects by default.
      case "insecure":
        p.insecure = true;
        break;
      case "max-time":
        p.maxTime = Number(value);
        break;
      case "url":
        p.url = value;
        break;
      case "proxy":
      case "proxy-user":
        unsupported.add("proxies (the system proxy is used)");
        break;
      case "cert":
      case "key":
      case "cacert":
      case "capath":
      case "cert-type":
      case "key-type":
      case "pass":
        unsupported.add("client certificates and custom CAs");
        break;
      case "digest":
      case "ntlm":
      case "negotiate":
      case "anyauth":
      case "aws-sigv4":
        unsupported.add(`--${name} authentication`);
        break;
      case "upload-file":
        unsupported.add("--upload-file");
        break;
      default:
        if (!IGNORED.has(name)) unsupported.add(`--${name}`);
    }
  };

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      let name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (name.startsWith("no-") && !LONG_WITH_VALUE.has(name) && name !== "no-buffer" && name !== "no-progress-meter") {
        continue; // --no-xxx turns a default off; nothing to model.
      }
      name = name.toLowerCase();
      if (LONG_WITH_VALUE.has(name)) {
        const value = eq === -1 ? (args[++i] ?? "") : a.slice(eq + 1);
        apply(name, value);
      } else apply(name, null);
    } else if (a.startsWith("-") && a.length > 1) {
      // Short options, possibly combined (-sSL) or with an attached value (-XPOST).
      for (let j = 1; j < a.length; j++) {
        const ch = a[j];
        const name = LONG_ALIASES[ch] ?? null;
        if (SHORT_WITH_VALUE.has(ch)) {
          const rest = a.slice(j + 1);
          const value = rest.length ? rest : (args[++i] ?? "");
          if (name) apply(name, value);
          else unsupported.add(`-${ch}`);
          break;
        }
        if (name) apply(name, null);
        else if (!"sSvifgN#0123456jlnOqRZ".includes(ch)) unsupported.add(`-${ch}`);
      }
    } else if (p.url === null) {
      p.url = a;
    } else {
      notes.push(`Only the first URL was imported (ignored ${a}).`);
    }
  }

  if (!p.url) throw new Error("The cURL command has no URL.");
  let url = p.url;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith("{{")) {
    url = `http://${url}`;
    notes.push("The URL had no scheme; http:// was assumed, as curl does.");
  }

  const r = newRequest("");
  const headers = p.headers;
  let body: Body = { type: "none" };

  if (p.form.length) {
    body = { type: "multipart", fields: p.form };
    // The engine sets the multipart boundary itself.
    const i = headers.findIndex((h) => h.key.toLowerCase() === "content-type" && h.value.toLowerCase().startsWith("multipart/"));
    if (i !== -1) headers.splice(i, 1);
  } else if (p.data.length) {
    for (const d of p.data) {
      if ((d.kind === "data" || d.kind === "binary" || d.kind === "json") && d.value.startsWith("@")) {
        if (d.kind === "binary" && p.data.length === 1) {
          body = { type: "binary", file: d.value.slice(1) };
        } else notes.push(`${d.value}: reading the body from a file isn't supported; add the content yourself.`);
      }
    }
    const inline = p.data.filter((d) => !(d.kind !== "raw" && d.kind !== "urlencode" && d.value.startsWith("@")));
    if (body.type === "none" && inline.length) {
      const joined = inline.map((d) => d.value).join("&");
      if (p.get) {
        url += (url.includes("?") ? "&" : "?") + joined;
      } else {
        const ct = (headerValue(headers, "content-type") ?? "").toLowerCase();
        const isJson = p.data.some((d) => d.kind === "json") || ct.includes("json") || (!ct && /^\s*[[{]/.test(joined) && isJsonText(joined));
        if (p.data.some((d) => d.kind === "json")) {
          if (headerValue(headers, "content-type") === null) headers.push({ key: "Content-Type", value: "application/json" });
          if (headerValue(headers, "accept") === null) headers.push({ key: "Accept", value: "application/json" });
        }
        if (isJson) body = { type: "json", text: joined };
        else if (ct.includes("xml")) body = { type: "xml", text: joined };
        else if ((ct.includes("x-www-form-urlencoded") || !ct) && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(joined)) {
          body = {
            type: "formUrlEncoded",
            fields: joined.split("&").map((pair) => {
              const eq = pair.indexOf("=");
              return { key: decodeForm(pair.slice(0, eq)), value: decodeForm(pair.slice(eq + 1)) };
            }),
          };
        } else body = { type: "text", text: joined };
        // The app sets these Content-Types itself for these body types.
        if ((body.type === "formUrlEncoded" && ct.includes("x-www-form-urlencoded")) || (body.type === "json" && ct === "application/json")) {
          const i = headers.findIndex((h) => h.key.toLowerCase() === "content-type");
          headers.splice(i, 1);
        }
      }
    }
  }

  const method = p.method || (p.head ? "HEAD" : (p.data.length || p.form.length) && !p.get ? "POST" : "GET");

  if (p.user !== null) {
    const colon = p.user.indexOf(":");
    r.auth =
      colon === -1
        ? { type: "basic", username: p.user, password: "" }
        : { type: "basic", username: p.user.slice(0, colon), password: p.user.slice(colon + 1) };
  } else if (p.bearer !== null) {
    r.auth = { type: "bearer", token: p.bearer };
  }
  // Otherwise the request inherits its collection's auth; an Authorization
  // header from the command still takes precedence.

  if (p.insecure) r.settings.verifyTls = false;
  if (p.maxTime !== null && Number.isFinite(p.maxTime) && p.maxTime > 0 && p.maxTime * 1000 !== DEFAULT_TIMEOUT_MS) {
    r.settings.timeoutMs = Math.round(p.maxTime * 1000);
  }
  if (unsupported.size) notes.push(`Not supported and ignored: ${[...unsupported].join(", ")}.`);

  r.method = method;
  r.url = url;
  r.headers = headers;
  r.body = body;
  r.name = requestName(url);
  r.source = { format: "curl" };
  return { request: r, notes };
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
