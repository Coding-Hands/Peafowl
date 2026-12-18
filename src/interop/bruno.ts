// Bruno collections (plan §6.7): a folder with bruno.json, collection.bru,
// folder.bru files, one .bru file per request and environments/*.bru.
// Import maps what the app supports (assertions and post-response variables
// become test()/vars.set() code) and reports the rest; export writes .bru
// files and reports what Bruno can't represent.

import type { Auth, Body, KeyValue, MultipartField, OAuth2Config, RequestDoc, RequestExample, Variable } from "../lib/types";
import { bodyFromText, bodyText, exampleRequest, uniqueName } from "../lib/examples";
import { insertDisabled } from "../lib/http";
import {
  type CollectionPlan,
  type ExportData,
  type ExportFolder,
  type ExportItem,
  type Obj,
  type PlanEnvironment,
  type PlanFolder,
  type PlanItem,
  type PlanRequest,
  type TextFile,
  Notes,
  newFolder,
  newRequest,
  safeName,
} from "./plan";

// --- .bru syntax -------------------------------------------------------------------------------

export interface BruPair {
  key: string;
  value: string;
  enabled: boolean;
}

export type BruBlock =
  | { name: string; kind: "dict"; pairs: BruPair[] }
  | { name: string; kind: "text"; text: string }
  | { name: string; kind: "list"; items: string[] };

/**
 * Blocks whose content is free text (code, JSON, docs), not key: value
 * pairs. An `example` block has nested sections and is read separately.
 */
const TEXT_BLOCK = /^(body(:(json|text|xml|graphql|graphql:vars|sparql))?|script:.+|tests|docs|example)$/;

const dedent = (line: string) => (line.startsWith("  ") ? line.slice(2) : line.replace(/^\t/, ""));

/** Parses a .bru file into its blocks, in order. */
export function parseBru(source: string): BruBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: BruBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const open = /^([A-Za-z][\w:-]*)\s*([{[])\s*$/.exec(line);
    if (!open) {
      i++;
      continue;
    }
    const [, name, bracket] = open;
    const close = bracket === "{" ? "}" : "]";
    const body: string[] = [];
    i++;
    while (i < lines.length && lines[i].trimEnd() !== close) body.push(lines[i++]);
    i++; // closing line
    if (bracket === "[") {
      blocks.push({ name, kind: "list", items: body.map((l) => l.trim().replace(/,$/, "")).filter(Boolean) });
    } else if (TEXT_BLOCK.test(name) && !/^body$/.test(name)) {
      blocks.push({ name, kind: "text", text: body.map(dedent).join("\n").replace(/\n+$/, "") });
    } else {
      const pairs: BruPair[] = [];
      for (let j = 0; j < body.length; j++) {
        const raw = body[j].trim();
        if (!raw) continue;
        const m = /^(~?)("(?:[^"\\]|\\.)*"|[^:]+?)\s*:\s?(.*)$/.exec(raw);
        if (!m) continue;
        let key = m[2].trim();
        if (key.startsWith('"')) {
          try {
            key = JSON.parse(key);
          } catch {
            key = key.slice(1, -1);
          }
        }
        let value = m[3];
        // Multi-line value: key: ''' … '''
        if (value.trim() === "'''") {
          const parts: string[] = [];
          j++;
          while (j < body.length && body[j].trim() !== "'''") parts.push(body[j++].replace(/^ {4}/, ""));
          value = parts.join("\n");
        }
        pairs.push({ key, value, enabled: m[1] !== "~" });
      }
      blocks.push({ name, kind: "dict", pairs });
    }
  }
  return blocks;
}

const indent = (text: string) =>
  text
    .split("\n")
    .map((l) => (l ? `  ${l}` : ""))
    .join("\n");

function dictValue(value: string): string {
  if (!value.includes("\n")) return value;
  return `'''\n${value
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n")}\n  '''`;
}

function dictKey(key: string): string {
  return /^[^:"~\s][^:]*$/.test(key) && key.trim() === key ? key : JSON.stringify(key);
}

/** Serializes blocks as .bru text. Empty blocks are omitted. */
export function serializeBru(blocks: BruBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "dict") {
      if (!b.pairs.length) continue;
      out.push(`${b.name} {\n${b.pairs.map((p) => `  ${p.enabled ? "" : "~"}${dictKey(p.key)}: ${dictValue(p.value)}`).join("\n")}\n}`);
    } else if (b.kind === "text") {
      if (!b.text.trim()) continue;
      out.push(`${b.name} {\n${indent(b.text)}\n}`);
    } else {
      if (!b.items.length) continue;
      out.push(`${b.name} [\n${b.items.map((x) => `  ${x}`).join(",\n")}\n]`);
    }
  }
  return out.join("\n\n") + "\n";
}

const dict = (blocks: BruBlock[], name: string): BruPair[] => {
  const b = blocks.find((x) => x.name === name);
  return b?.kind === "dict" ? b.pairs : [];
};
const text = (blocks: BruBlock[], name: string): string => {
  const b = blocks.find((x) => x.name === name);
  return b?.kind === "text" ? b.text : "";
};
const get = (pairs: BruPair[], key: string): string => pairs.find((p) => p.key === key)?.value ?? "";

// --- Import ------------------------------------------------------------------------------------

const METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "connect", "trace"];

function importAuth(mode: string, blocks: BruBlock[], notes: Notes, where: string): Auth {
  switch (mode) {
    case "":
    case "inherit":
      return { type: "inherit" };
    case "none":
      return { type: "none" };
    case "basic": {
      const p = dict(blocks, "auth:basic");
      return { type: "basic", username: get(p, "username"), password: get(p, "password") };
    }
    case "bearer":
      return { type: "bearer", token: get(dict(blocks, "auth:bearer"), "token") };
    case "apikey": {
      const p = dict(blocks, "auth:apikey");
      return { type: "apiKey", key: get(p, "key"), value: get(p, "value"), in: get(p, "placement") === "queryparams" ? "query" : "header" };
    }
    case "oauth2": {
      const p = dict(blocks, "auth:oauth2");
      const grant = get(p, "grant_type");
      if (grant !== "authorization_code" && grant !== "client_credentials") {
        notes.add(`OAuth 2.0 ${grant || "unknown"} grant isn't supported; auth was set to none`);
        return { type: "none" };
      }
      const prefix = get(p, "token_header_prefix");
      const cfg: OAuth2Config = {
        grantType: grant === "client_credentials" ? "clientCredentials" : "authorizationCode",
        authUrl: get(p, "authorization_url") || undefined,
        tokenUrl: get(p, "access_token_url"),
        clientId: get(p, "client_id"),
        clientSecret: get(p, "client_secret") || undefined,
        scope: get(p, "scope") || undefined,
        usePkce: get(p, "pkce") === "true",
        redirectUri: get(p, "callback_url") || undefined,
        clientAuth: get(p, "credentials_placement") === "body" ? "body" : "basic",
        tokenPrefix: prefix && prefix !== "Bearer" ? prefix : undefined,
      };
      return { type: "oauth2", ...cfg };
    }
    default:
      notes.add(`${mode} authentication isn't supported; auth was set to none (${where})`);
      return { type: "none" };
  }
}

const kv = (pairs: BruPair[]): KeyValue[] => pairs.map((p) => ({ key: p.key, value: p.value, ...(p.enabled ? {} : { enabled: false }) }));
const vars = (pairs: BruPair[]): Variable[] =>
  pairs.map((p) => ({ name: p.key.replace(/^@/, ""), value: p.value, ...(p.enabled ? {} : { enabled: false }) }));

/** Bruno's `res.body` is the parsed body; here that is `res.getBody()`. */
export function convertResExpr(expr: string): string {
  return expr.replace(/\bres\.body\b(?!\s*\()/g, "res.getBody()").replace(/\bres\.responseTime\b/g, "res.time");
}

function literal(raw: string): string {
  const v = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(v) || v === "true" || v === "false" || v === "null" || v === "undefined") return v;
  if (/^(["']).*\1$/.test(v)) return JSON.stringify(v.slice(1, -1));
  return JSON.stringify(v);
}

const list = (raw: string) => `[${raw.split(",").map(literal).join(", ")}]`;

/** One Bruno assertion → a test() call, or null if the operator is unknown. */
export function assertionToTest(lhs: string, rhs: string): string | null {
  const m = /^(\w+)\s*(.*)$/.exec(rhs.trim());
  const op = m ? m[1] : "eq";
  const arg = m ? m[2] : rhs;
  const subject = convertResExpr(lhs.trim());
  const e = `expect(${subject})`;
  let check: string | null;
  switch (op) {
    case "eq":
      check = `${e}.to.eql(${literal(arg)})`;
      break;
    case "neq":
      check = `${e}.to.not.eql(${literal(arg)})`;
      break;
    case "gt":
      check = `${e}.to.be.above(${literal(arg)})`;
      break;
    case "gte":
      check = `${e}.to.be.at.least(${literal(arg)})`;
      break;
    case "lt":
      check = `${e}.to.be.below(${literal(arg)})`;
      break;
    case "lte":
      check = `${e}.to.be.at.most(${literal(arg)})`;
      break;
    case "in":
      check = `${e}.to.be.oneOf(${list(arg)})`;
      break;
    case "notIn":
      check = `${e}.to.not.be.oneOf(${list(arg)})`;
      break;
    case "contains":
      check = `${e}.to.include(${literal(arg)})`;
      break;
    case "notContains":
      check = `${e}.to.not.include(${literal(arg)})`;
      break;
    case "length":
      check = `${e}.to.have.lengthOf(${literal(arg)})`;
      break;
    case "matches":
      check = `${e}.to.match(new RegExp(${JSON.stringify(arg.trim())}))`;
      break;
    case "notMatches":
      check = `${e}.to.not.match(new RegExp(${JSON.stringify(arg.trim())}))`;
      break;
    case "startsWith":
      check = `expect(String(${subject}).startsWith(${literal(arg)})).to.be.true`;
      break;
    case "endsWith":
      check = `expect(String(${subject}).endsWith(${literal(arg)})).to.be.true`;
      break;
    case "between": {
      const [lo, hi] = arg.split(",").map(literal);
      check = `${e}.to.be.within(${lo}, ${hi})`;
      break;
    }
    case "isEmpty":
      check = `${e}.to.be.empty`;
      break;
    case "isNotEmpty":
      check = `${e}.to.not.be.empty`;
      break;
    case "isNull":
      check = `${e}.to.be.null`;
      break;
    case "isUndefined":
      check = `${e}.to.be.undefined`;
      break;
    case "isDefined":
      check = `${e}.to.exist`;
      break;
    case "isTruthy":
      check = `${e}.to.be.ok`;
      break;
    case "isFalsy":
      check = `${e}.to.not.be.ok`;
      break;
    case "isJson":
      check = `${e}.to.be.an("object")`;
      break;
    case "isNumber":
      check = `${e}.to.be.a("number")`;
      break;
    case "isString":
      check = `${e}.to.be.a("string")`;
      break;
    case "isBoolean":
      check = `${e}.to.be.a("boolean")`;
      break;
    case "isArray":
      check = `${e}.to.be.an("array")`;
      break;
    default:
      check = null;
  }
  if (!check) return null;
  return `test(${JSON.stringify(`${lhs.trim()} ${rhs.trim()}`)}, () => {\n  ${check};\n});`;
}

function postScript(blocks: BruBlock[], notes: Notes): string {
  const parts: string[] = [];
  const script = text(blocks, "script:post-response");
  if (script.trim()) parts.push(convertResExpr(script));
  const setVars = dict(blocks, "vars:post-response").filter((p) => p.enabled);
  if (setVars.length) parts.push(setVars.map((p) => `vars.set(${JSON.stringify(p.key.replace(/^@/, ""))}, ${convertResExpr(p.value)});`).join("\n"));
  const asserts: string[] = [];
  for (const a of dict(blocks, "assert")) {
    const t = assertionToTest(a.key, a.value);
    if (!t) {
      notes.add(`Assertion operator in "${a.key}: ${a.value}" isn't supported; it was left as a comment`);
      asserts.push(`// ${a.key}: ${a.value}`);
    } else asserts.push(a.enabled ? t : t.split("\n").map((l) => `// ${l}`).join("\n"));
  }
  if (asserts.length) parts.push(`// Assertions\n${asserts.join("\n")}`);
  const tests = text(blocks, "tests");
  if (tests.trim()) parts.push(`// Tests\n${convertResExpr(tests)}`);
  return parts.join("\n\n");
}

function importBody(mode: string, blocks: BruBlock[], notes: Notes): Body {
  switch (mode) {
    case "":
    case "none":
      return { type: "none" };
    case "json":
      return { type: "json", text: text(blocks, "body:json") };
    case "text":
      return { type: "text", text: text(blocks, "body:text") };
    case "xml":
      return { type: "xml", text: text(blocks, "body:xml") };
    case "formUrlEncoded":
      return { type: "formUrlEncoded", fields: kv(dict(blocks, "body:form-urlencoded")) };
    case "multipartForm":
      return {
        type: "multipart",
        fields: dict(blocks, "body:multipart-form").map((p): MultipartField => {
          const file = /^@file\((.*?)\)/.exec(p.value.trim());
          const off = p.enabled ? {} : { enabled: false };
          if (file) {
            const paths = file[1].split("|");
            if (paths.length > 1) notes.add("Form fields with several files keep only the first file");
            return { key: p.key, value: paths[0], type: "file", ...off };
          }
          return { key: p.key, value: p.value.replace(/\s*@contentType\(.*\)$/, ""), ...off };
        }),
      };
    case "graphql":
      return { type: "graphql", query: text(blocks, "body:graphql"), variables: text(blocks, "body:graphql:vars") };
    case "file": {
      const f = dict(blocks, "body:file").find((p) => p.enabled) ?? dict(blocks, "body:file")[0];
      const m = f ? /@file\((.*?)\)/.exec(f.value) : null;
      return { type: "binary", file: m ? m[1] : null };
    }
    default:
      notes.add(`${mode} bodies aren't supported and were dropped`);
      return { type: "none" };
  }
}

function importRequestFile(path: string, source: string, notes: Notes): { request: PlanRequest | null; seq: number } {
  const blocks = parseBru(source);
  const meta = dict(blocks, "meta");
  const type = get(meta, "type") || "http";
  const name = get(meta, "name") || path.split("/").pop()!.replace(/\.bru$/, "");
  const seq = Number(get(meta, "seq")) || Number.MAX_SAFE_INTEGER;
  if (type !== "http" && type !== "graphql") notes.add(`${type} requests are imported as plain HTTP requests`);
  const methodBlock = blocks.find((b) => METHODS.includes(b.name));
  if (!methodBlock || methodBlock.kind !== "dict") {
    notes.add(`${path}: no request found; skipped`);
    return { request: null, seq };
  }
  const r = newRequest(name);
  r.method = methodBlock.name.toUpperCase();
  let url = get(methodBlock.pairs, "url");
  // Path parameters: ":name" segments → {{name}} with request variables.
  const pathParams = dict(blocks, "params:path");
  const q = url.search(/[?#]/);
  const pathPart = q === -1 ? url : url.slice(0, q);
  url =
    pathPart.replace(/(\/):([A-Za-z_][\w.-]*)/g, (_, slash: string, n: string) => {
      if (!r.variables.some((v) => v.name === n)) r.variables.push({ name: n, value: pathParams.find((p) => p.key === n)?.value ?? "" });
      return `${slash}{{${n}}}`;
    }) + (q === -1 ? "" : url.slice(q));
  r.url = url;
  const disabledParams = dict(blocks, "params:query").flatMap((p, index) => (p.enabled ? [] : [{ key: p.key, value: p.value, index }]));
  if (disabledParams.length) r.disabledParams = disabledParams;
  r.headers = kv(dict(blocks, "headers"));
  r.body = importBody(get(methodBlock.pairs, "body"), blocks, notes);
  r.auth = importAuth(get(methodBlock.pairs, "auth"), blocks, notes, name);
  r.variables.push(...vars(dict(blocks, "vars:pre-request")).filter((v) => !r.variables.some((x) => x.name === v.name)));
  r.scripts = { preRequest: convertResExpr(text(blocks, "script:pre-request")), postResponse: postScript(blocks, notes) };
  r.description = text(blocks, "docs");
  const settings = dict(blocks, "settings");
  if (get(settings, "encodeUrl") === "true") notes.add("The encodeUrl setting isn't supported (URLs are sent as written)");
  const examples: RequestExample[] = [];
  for (const b of blocks) {
    if (b.name !== "example" || b.kind !== "text") continue;
    const ex = importExample(b.text, r, notes);
    examples.push({ ...ex, name: uniqueName(ex.name, examples.map((e) => e.name)) });
  }
  if (examples.length) r.examples = examples;
  r.source = { format: "bruno", file: path };
  return { request: r, seq };
}

// --- Examples ----------------------------------------------------------------------------------
//
// An `example { … }` block holds `name:`, `description:` and nested
// `request: { … }` and `response: { … }` sections, indented two spaces per
// level, with text bodies as `'''`-delimited values:
//
//   example {
//     name: Created
//     request: {
//       url: https://api.test/orders
//       method: post
//       mode: json
//       body:json: {
//         { "qty": 1 }
//       }
//     }
//     response: {
//       status: {
//         code: 201
//         text: Created
//       }
//       body: {
//         type: json
//         content: '''
//           { "id": 7 }
//         '''
//       }
//     }
//   }

interface Section {
  values: Map<string, string>;
  /** Nested `name: { … }` sections, as their (outdented) text. */
  sections: { name: string; text: string }[];
}

const leading = (line: string) => line.length - line.trimStart().length;

/** Removes the indentation every non-blank line shares. */
function outdent(lines: string[]): string {
  const widths = lines.filter((l) => l.trim()).map(leading);
  const min = widths.length ? Math.min(...widths) : 0;
  return lines
    .map((l) => l.slice(Math.min(min, leading(l))))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/** Reads one level of an example: `key: value`, `key: '''…'''` and `key: { … }` entries. */
function readSection(text: string): Section {
  const lines = outdent(text.split("\n")).split("\n");
  const out: Section = { values: new Map(), sections: [] };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || leading(line) > 0) continue;
    const open = /^(.+?):\s*\{\s*$/.exec(line);
    if (open) {
      const body: string[] = [];
      for (i++; i < lines.length && !(leading(lines[i]) === 0 && lines[i].trim() === "}"); i++) body.push(lines[i]);
      out.sections.push({ name: open[1].trim(), text: outdent(body) });
      continue;
    }
    const pair = /^([^:]+?):\s?(.*)$/.exec(line);
    if (!pair) continue;
    if (pair[2].trim() === "'''") {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i].trim() !== "'''"; i++) body.push(lines[i]);
      out.values.set(pair[1].trim(), outdent(body));
    } else {
      out.values.set(pair[1].trim(), pair[2].trim());
    }
  }
  return out;
}

/** Nested sections as ordinary .bru blocks, so the request parsers can read them. */
const asBlocks = (sections: Section["sections"]): BruBlock[] =>
  parseBru(sections.map((s) => `${s.name} {\n${indent(s.text)}\n}`).join("\n\n"));

function importExample(source: string, r: PlanRequest, notes: Notes): RequestExample {
  const top = readSection(source);
  const ex: RequestExample = { name: top.values.get("name") || "Example", summary: top.values.get("description") ?? "", body: r.body };
  const req = top.sections.find((s) => s.name === "request");
  if (req) {
    const section = readSection(req.text);
    const blocks = asBlocks(section.sections);
    const method = section.values.get("method");
    if (method) ex.method = method.toUpperCase();
    const url = section.values.get("url");
    if (url !== undefined) ex.url = url.replace(/(\/):([A-Za-z_][\w.-]*)/g, "$1{{$2}}");
    if (dict(blocks, "params:query").some((p) => !p.enabled)) {
      notes.add("Disabled query parameters of saved examples were dropped (examples store what was sent)");
    }
    ex.headers = kv(dict(blocks, "headers"));
    ex.body = importBody(section.values.get("mode") ?? "none", blocks, notes);
  }
  const res = top.sections.find((s) => s.name === "response");
  if (res) {
    const section = readSection(res.text);
    const part = (name: string) => readSection(section.sections.find((s) => s.name === name)?.text ?? "");
    const status = part("status");
    const body = part("body");
    const headers = kv(dict(asBlocks(section.sections.filter((s) => s.name === "headers")), "headers"));
    const code = Number(status.values.get("code"));
    const contentType = headers.find((h) => h.key.toLowerCase() === "content-type")?.value ?? null;
    ex.response = {
      status: Number.isInteger(code) && code > 0 && code < 1000 ? code : 200,
      statusText: status.values.get("text") ?? "",
      headers,
      body: bodyFromText(body.values.get("content") ?? "", contentType, body.values.get("type")),
    };
  }
  return ex;
}

function containerScripts(blocks: BruBlock[], notes: Notes, what: string): Obj | undefined {
  const pre = text(blocks, "script:pre-request");
  const post = text(blocks, "script:post-response");
  const tests = text(blocks, "tests");
  if (!pre.trim() && !post.trim() && !tests.trim()) return undefined;
  notes.add(`${what}-level scripts aren't run by this app; they were kept in the file's importedFrom data`);
  return { ...(pre.trim() ? { preRequest: pre } : {}), ...(post.trim() ? { postResponse: post } : {}), ...(tests.trim() ? { tests } : {}) };
}

/** Imports a Bruno collection folder (files as read by `import_open_bruno_folder`). */
export function importBruno(files: TextFile[], folderName: string): { plan: CollectionPlan; notes: string[] } {
  const notes = new Notes();
  const byPath = new Map(files.map((f) => [f.path, f.text]));
  let config: Obj = {};
  try {
    config = JSON.parse(byPath.get("bruno.json") ?? "{}");
  } catch {
    notes.add("bruno.json couldn't be read; the folder name was used");
  }
  const collection = parseBru(byPath.get("collection.bru") ?? "");
  const plan: CollectionPlan = {
    name: (typeof config.name === "string" && config.name) || folderName || "Bruno collection",
    description: text(collection, "docs"),
    headers: kv(dict(collection, "headers")),
    auth: importAuth(get(dict(collection, "auth"), "mode"), collection, notes, "collection"),
    variables: vars(dict(collection, "vars:pre-request")),
    items: [],
    environments: [],
    source: { format: "bruno" },
  };
  if (plan.auth.type === "inherit") plan.auth = { type: "none" };
  const cs = containerScripts(collection, notes, "Collection");
  if (cs) (plan.source as Obj).scripts = cs;

  // Build the folder tree from paths.
  type Node = { folder: PlanFolder; seq: number; children: Map<string, Node>; requests: { r: PlanRequest; seq: number }[] };
  const rootNode: Node = { folder: newFolder(""), seq: 0, children: new Map(), requests: [] };
  const nodeFor = (dirs: string[]): Node => {
    let n = rootNode;
    let path = "";
    for (const d of dirs) {
      path = path ? `${path}/${d}` : d;
      let child = n.children.get(d);
      if (!child) {
        const f = newFolder(d);
        let seq = Number.MAX_SAFE_INTEGER;
        const meta = byPath.get(`${path}/folder.bru`);
        if (meta !== undefined) {
          const blocks = parseBru(meta);
          const m = dict(blocks, "meta");
          f.name = get(m, "name") || d;
          seq = Number(get(m, "seq")) || seq;
          f.headers = kv(dict(blocks, "headers"));
          f.auth = importAuth(get(dict(blocks, "auth"), "mode"), blocks, notes, f.name);
          f.variables = vars(dict(blocks, "vars:pre-request"));
          f.description = text(blocks, "docs");
          const s = containerScripts(blocks, notes, "Folder");
          f.source = { format: "bruno", ...(s ? { scripts: s } : {}) };
        }
        child = { folder: f, seq, children: new Map(), requests: [] };
        n.children.set(d, child);
      }
      n = child;
    }
    return n;
  };

  for (const f of files) {
    if (!f.path.endsWith(".bru")) continue;
    const parts = f.path.split("/");
    const file = parts.pop()!;
    if (parts[0] === "environments" && parts.length === 1) {
      const blocks = parseBru(f.text);
      const secretNames = new Set(blocks.filter((b) => b.name === "vars:secret" && b.kind === "list").flatMap((b) => (b.kind === "list" ? b.items : [])));
      const env: PlanEnvironment = {
        name: file.replace(/\.bru$/, ""),
        variables: [
          ...dict(blocks, "vars").map((p) => ({ name: p.key, value: p.value, secret: false, enabled: p.enabled })),
          ...[...secretNames].map((n) => ({ name: n.replace(/^~/, ""), value: "", secret: true, enabled: !n.startsWith("~") })),
        ],
      };
      if (secretNames.size) notes.add("Bruno doesn't export secret values; secret variables were created without values");
      plan.environments.push(env);
      continue;
    }
    if (file === "collection.bru" && parts.length === 0) continue;
    if (file === "folder.bru") {
      nodeFor(parts);
      continue;
    }
    const { request, seq } = importRequestFile(f.path, f.text, notes);
    if (request) nodeFor(parts).requests.push({ r: request, seq });
  }

  const toItems = (n: Node): PlanItem[] => {
    const entries: { seq: number; name: string; item: PlanItem }[] = [
      ...[...n.children.values()].map((c) => ({ seq: c.seq, name: c.folder.name, item: { ...c.folder, items: toItems(c) } as PlanItem })),
      ...n.requests.map((x) => ({ seq: x.seq, name: x.r.name, item: x.r as PlanItem })),
    ];
    entries.sort((a, b) => a.seq - b.seq || a.name.localeCompare(b.name));
    return entries.map((e) => e.item);
  };
  plan.items = toItems(rootNode);
  return { plan, notes: notes.list() };
}

// --- Export ------------------------------------------------------------------------------------

function authBlocks(auth: Auth, notes: Notes): { mode: string; blocks: BruBlock[] } {
  const d = (name: string, pairs: [string, string][]): BruBlock => ({ name, kind: "dict", pairs: pairs.map(([key, value]) => ({ key, value, enabled: true })) });
  switch (auth.type) {
    case "inherit":
      return { mode: "inherit", blocks: [] };
    case "none":
      return { mode: "none", blocks: [] };
    case "basic":
      return { mode: "basic", blocks: [d("auth:basic", [["username", auth.username], ["password", auth.password]])] };
    case "bearer":
      if (auth.prefix && auth.prefix !== "Bearer") notes.add("Custom bearer token prefixes aren't supported by Bruno");
      return { mode: "bearer", blocks: [d("auth:bearer", [["token", auth.token]])] };
    case "apiKey":
      return {
        mode: "apikey",
        blocks: [d("auth:apikey", [["key", auth.key], ["value", auth.value], ["placement", auth.in === "query" ? "queryparams" : "header"]])],
      };
    case "oauth2": {
      const pairs: [string, string][] = [
        ["grant_type", auth.grantType === "clientCredentials" ? "client_credentials" : "authorization_code"],
        ["access_token_url", auth.tokenUrl],
        ["client_id", auth.clientId],
        ["client_secret", auth.clientSecret ?? ""],
        ["scope", auth.scope ?? ""],
      ];
      if (auth.grantType === "authorizationCode") {
        pairs.push(["authorization_url", auth.authUrl ?? ""], ["callback_url", auth.redirectUri ?? ""], ["pkce", String(auth.usePkce)]);
      }
      pairs.push(["credentials_placement", auth.clientAuth === "body" ? "body" : "basic_auth_header"]);
      if (auth.tokenPrefix && auth.tokenPrefix !== "-") pairs.push(["token_header_prefix", auth.tokenPrefix]);
      return { mode: "oauth2", blocks: [d("auth:oauth2", pairs)] };
    }
  }
}

/** Translates this app's `vars.*` calls to Bruno's `bru.*`. */
export function scriptForBruno(code: string, notes: Notes): string {
  if (!code.trim()) return code;
  const out = code
    .replace(/\bvars\.get\(/g, "bru.getVar(")
    .replace(/\bvars\.set\(/g, "bru.setVar(")
    .replace(/\bvars\.has\(/g, "bru.hasVar(")
    .replace(/\bvars\.unset\(/g, "bru.deleteVar(")
    .replace(/\bvars\.replace\(/g, "bru.interpolate(");
  if (/\b(vars|info|utils)\.|\bpm\./.test(out)) notes.add("Some scripts use calls Bruno doesn't have (vars.all, info, utils or pm.*)");
  return out;
}

const pairsOf = (items: { key: string; value: string; enabled?: boolean }[]): BruPair[] =>
  items.filter((x) => x.key.trim()).map((x) => ({ key: x.key, value: x.value, enabled: x.enabled !== false }));
const varPairs = (vs: Variable[]): BruPair[] => vs.map((v) => ({ key: v.name, value: v.value, enabled: v.enabled !== false }));

function bodyBlocks(body: Body): { mode: string; blocks: BruBlock[] } {
  switch (body.type) {
    case "none":
      return { mode: "none", blocks: [] };
    case "json":
    case "text":
    case "xml":
      return { mode: body.type, blocks: [{ name: `body:${body.type}`, kind: "text", text: body.text }] };
    case "formUrlEncoded":
      return { mode: "formUrlEncoded", blocks: [{ name: "body:form-urlencoded", kind: "dict", pairs: pairsOf(body.fields) }] };
    case "multipart":
      return {
        mode: "multipartForm",
        blocks: [
          {
            name: "body:multipart-form",
            kind: "dict",
            pairs: body.fields
              .filter((f) => f.key.trim())
              .map((f) => ({ key: f.key, value: f.type === "file" ? `@file(${f.value})` : f.value, enabled: f.enabled !== false })),
          },
        ],
      };
    case "binary":
      return { mode: "file", blocks: [{ name: "body:file", kind: "dict", pairs: body.file ? [{ key: "file", value: `@file(${body.file})`, enabled: true }] : [] }] };
    case "graphql":
      return {
        mode: "graphql",
        blocks: [
          { name: "body:graphql", kind: "text", text: body.query },
          { name: "body:graphql:vars", kind: "text", text: body.variables },
        ],
      };
  }
}

/** Request variables used as whole path segments become Bruno path params (`/:name`). */
function brunoUrl(raw: string, variables: Variable[]): { url: string; query: string; pathVars: Variable[] } {
  const q = raw.search(/[?#]/);
  const pathPart = q === -1 ? raw : raw.slice(0, q);
  const query = q === -1 ? "" : raw.slice(q);
  const pathVars: Variable[] = [];
  const url =
    pathPart.replace(/\/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}(?=\/|$)/g, (whole, name: string) => {
      const v = variables.find((x) => x.name === name && x.enabled !== false);
      if (!v) return whole;
      if (!pathVars.includes(v)) pathVars.push(v);
      return `/:${name}`;
    }) + query;
  return { url, query, pathVars };
}

/** A block nested inside an example (`name: { … }`), indented two spaces. */
function nestedBlock(b: BruBlock): string | null {
  if (b.kind === "text") return b.text.trim() ? `${b.name}: {\n${indent(b.text)}\n}` : null;
  if (b.kind === "dict") {
    if (!b.pairs.length) return null;
    const lines = b.pairs.map((p) => `  ${p.enabled ? "" : "~"}${dictKey(p.key)}: ${p.value.replace(/\r?\n/g, " ")}`);
    return `${b.name}: {\n${lines.join("\n")}\n}`;
  }
  return null;
}

/** An example as the content of an `example { … }` block (see "Examples" above). */
function exampleBru(doc: RequestDoc, ex: RequestExample, notes: Notes): string {
  const sent = exampleRequest(doc, ex);
  const method = sent.method.toLowerCase();
  const body = bodyBlocks(sent.body);
  if (!METHODS.includes(method)) notes.add(`Custom methods aren't supported by Bruno (${sent.method} was exported as GET)`);
  const request = [
    `url: ${brunoUrl(sent.url, doc.variables).url}`,
    `method: ${METHODS.includes(method) ? method : "get"}`,
    `mode: ${body.mode}`,
    ...[{ name: "headers", kind: "dict" as const, pairs: pairsOf(sent.headers) }, ...body.blocks]
      .map(nestedBlock)
      .filter((b): b is string => b !== null),
  ];
  const parts = [`name: ${ex.name.replace(/\r?\n/g, " ")}`];
  if (ex.summary.trim()) parts.push(`description: ${ex.summary.includes("\n") ? `'''\n${indent(ex.summary)}\n'''` : ex.summary}`);
  parts.push("", `request: {\n${indent(request.join("\n"))}\n}`);
  const r = ex.response;
  if (r) {
    const response: string[] = [];
    const headers = nestedBlock({ name: "headers", kind: "dict", pairs: pairsOf(r.headers.map((h) => ({ ...h, enabled: true }))) });
    if (headers) response.push(headers);
    response.push(`status: {\n  code: ${r.status}${r.statusText ? `\n  text: ${r.statusText}` : ""}\n}`);
    const content = bodyText(r.body);
    if (r.body.type !== "none") response.push(`body: {\n  type: ${r.body.type}\n  content: '''\n${indent(indent(content))}\n  '''\n}`);
    parts.push("", `response: {\n${indent(response.join("\n\n"))}\n}`);
  }
  return parts.join("\n");
}

function requestBru(doc: RequestDoc, seq: number, notes: Notes): string {
  const { url, query, pathVars } = brunoUrl(doc.url, doc.variables);
  const otherVars = doc.variables.filter((v) => !pathVars.includes(v));
  const sentPairs: BruPair[] = query.startsWith("?")
    ? query
        .slice(1)
        .split("#")[0]
        .split("&")
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf("=");
          return { key: eq === -1 ? pair : pair.slice(0, eq), value: eq === -1 ? "" : pair.slice(eq + 1), enabled: true };
        })
    : [];
  const queryPairs = insertDisabled<BruPair>(
    sentPairs,
    doc.disabledParams.filter((p) => p.key.trim()),
    ({ key, value }) => ({ key, value, enabled: false }),
  );
  const body = bodyBlocks(doc.body);
  const auth = authBlocks(doc.auth, notes);
  const method = doc.method.toLowerCase();
  if (!METHODS.includes(method)) notes.add(`Custom methods aren't supported by Bruno (${doc.method} was exported as GET)`);
  if (doc.settings.timeoutMs !== undefined || doc.settings.followRedirects === false || doc.settings.verifyTls === false) {
    notes.add("Per-request timeout, redirect and TLS settings aren't exported");
  }
  const blocks: BruBlock[] = [
    { name: "meta", kind: "dict", pairs: pairsOf([{ key: "name", value: doc.name }, { key: "type", value: doc.body.type === "graphql" ? "graphql" : "http" }, { key: "seq", value: String(seq) }]) },
    {
      name: METHODS.includes(method) ? method : "get",
      kind: "dict",
      pairs: pairsOf([{ key: "url", value: url }, { key: "body", value: body.mode }, { key: "auth", value: auth.mode }]),
    },
    { name: "params:query", kind: "dict", pairs: queryPairs },
    { name: "params:path", kind: "dict", pairs: varPairs(pathVars) },
    { name: "headers", kind: "dict", pairs: pairsOf(doc.headers) },
    ...auth.blocks,
    ...body.blocks,
    { name: "vars:pre-request", kind: "dict", pairs: varPairs(otherVars) },
    { name: "script:pre-request", kind: "text", text: scriptForBruno(doc.scripts.preRequest, notes) },
    { name: "script:post-response", kind: "text", text: scriptForBruno(doc.scripts.postResponse, notes) },
    { name: "docs", kind: "text", text: doc.description },
    ...doc.examples.map((ex): BruBlock => ({ name: "example", kind: "text", text: exampleBru(doc, ex, notes) })),
  ];
  return serializeBru(blocks);
}

function containerBru(folder: ExportFolder, meta: [string, string][], notes: Notes): string {
  const auth = authBlocks(folder.auth, notes);
  return serializeBru([
    { name: "meta", kind: "dict", pairs: pairsOf(meta.map(([key, value]) => ({ key, value }))) },
    { name: "headers", kind: "dict", pairs: pairsOf(folder.headers) },
    { name: "auth", kind: "dict", pairs: [{ key: "mode", value: auth.mode, enabled: true }] },
    ...auth.blocks,
    { name: "vars:pre-request", kind: "dict", pairs: varPairs(folder.variables) },
    { name: "docs", kind: "text", text: folder.description },
  ]);
}

export function exportBruno(data: ExportData): { folderName: string; files: TextFile[]; notes: string[] } {
  const notes = new Notes();
  const root = data.root;
  if (data.kind === "folder") notes.add("Settings this folder inherits from its collection aren't included");
  const files: TextFile[] = [
    { path: "bruno.json", text: JSON.stringify({ version: "1", name: root.name, type: "collection", ignore: ["node_modules", ".git"] }, null, 2) + "\n" },
    { path: "collection.bru", text: containerBru(root, [], notes) },
  ];
  const used = new Set<string>();
  const unique = (dir: string, name: string, ext: string) => {
    let candidate = `${dir}${safeName(name)}${ext}`;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${dir}${safeName(name)} ${n}${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
  used.add("bruno.json");
  used.add("collection.bru");
  used.add("environments");
  const walk = (items: ExportItem[], dir: string) => {
    items.forEach((item, i) => {
      const seq = i + 1;
      if (item.kind === "request") {
        files.push({ path: unique(dir, item.doc.name, ".bru"), text: requestBru(item.doc, seq, notes) });
      } else {
        const sub = `${unique(dir, item.name, "")}/`;
        files.push({ path: `${sub}folder.bru`, text: containerBru(item, [["name", item.name], ["seq", String(seq)]], notes) });
        walk(item.items, sub);
      }
    });
  };
  walk(root.items, "");
  for (const env of data.environments) {
    const secrets = env.variables.filter((v) => v.secret);
    if (secrets.length) notes.add("Secret values aren't exported; secret variables are listed by name only");
    files.push({
      path: `environments/${safeName(env.name)}.bru`,
      text: serializeBru([
        { name: "vars", kind: "dict", pairs: env.variables.filter((v) => !v.secret).map((v) => ({ key: v.name, value: v.value, enabled: v.enabled })) },
        { name: "vars:secret", kind: "list", items: secrets.map((v) => (v.enabled ? v.name : `~${v.name}`)) },
      ]),
    });
  }
  for (const p of data.problems) notes.add(`Not exported (couldn't be read): ${p}`);
  return { folderName: safeName(root.name), files, notes: notes.list() };
}
