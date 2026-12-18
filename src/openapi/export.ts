// Exports a collection as an OpenAPI 3.1 document (plan §7.4): paths and
// operations, parameters, request bodies (with schemas inferred from JSON
// examples), auth as security schemes, folders as tags, descriptions and
// examples. If the collection was imported from a spec, that spec's
// components, responses and extensions are carried over for matching
// operations. Anything that can't be represented is reported.

import type { Auth, Body, KeyValue, RequestDoc, RequestExample } from "../lib/types";
import type { ExportData, ExportFolder, ExportItem } from "../interop/plan";
import { bodyText, responseContentType } from "../lib/examples";
import { reasonPhrase, responseExampleName } from "./convert";
import { fingerprint, matchOps } from "./diff";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export interface OpenApiExport {
  doc: Obj;
  notes: string[];
}

/** A JSON schema describing an example value. */
export function inferSchema(value: unknown, depth = 0): Obj {
  if (depth > 20) return {};
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) return value.length ? { type: "array", items: inferSchema(value[0], depth + 1) } : { type: "array" };
  switch (typeof value) {
    case "string":
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ? { type: "string", format: "date-time" } : { type: "string" };
    case "number":
      return { type: Number.isInteger(value) ? "integer" : "number" };
    case "boolean":
      return { type: "boolean" };
    case "object":
      return {
        type: "object",
        properties: Object.fromEntries(Object.entries(value as Obj).map(([k, v]) => [k, inferSchema(v, depth + 1)])),
      };
    default:
      return {};
  }
}

const HAS_VAR = /\{\{\s*[^}]+\s*\}\}/;
const IGNORED_HEADERS = new Set(["content-type", "accept", "authorization"]);

function operationIdFrom(name: string, used: Set<string>): string {
  const words = name.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  let id = words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join("") || "operation";
  if (/^\d/.test(id)) id = `op${id}`;
  let unique = id;
  for (let n = 2; used.has(unique); n++) unique = `${id}${n}`;
  used.add(unique);
  return unique;
}

/** Security scheme name and definition for an auth config. */
function scheme(auth: Auth): [string, Obj] | null {
  switch (auth.type) {
    case "basic":
      return ["basicAuth", { type: "http", scheme: "basic" }];
    case "bearer":
      return ["bearerAuth", { type: "http", scheme: "bearer" }];
    case "apiKey":
      return [`apiKey_${auth.key.replace(/[^A-Za-z0-9_-]/g, "_")}`, { type: "apiKey", in: auth.in, name: auth.key }];
    case "oauth2": {
      const scopes = Object.fromEntries((auth.scope ?? "").split(/\s+/).filter(Boolean).map((s) => [s, ""]));
      const flows =
        auth.grantType === "clientCredentials"
          ? { clientCredentials: { tokenUrl: auth.tokenUrl, scopes } }
          : { authorizationCode: { authorizationUrl: auth.authUrl ?? "", tokenUrl: auth.tokenUrl, scopes } };
      return ["oauth2", { type: "oauth2", flows }];
    }
    default:
      return null;
  }
}

function requirement(auth: Auth, schemes: Map<string, Obj>, notes: Set<string>): Obj[] | undefined {
  if (auth.type === "none") return [];
  const s = scheme(auth);
  if (!s) return undefined;
  let [name, def] = s;
  // Different configs of the same kind get distinct names.
  const existing = schemes.get(name);
  if (existing && JSON.stringify(existing) !== JSON.stringify(def)) {
    let n = 2;
    while (schemes.has(`${name}${n}`) && JSON.stringify(schemes.get(`${name}${n}`)) !== JSON.stringify(def)) n++;
    name = `${name}${n}`;
  }
  schemes.set(name, def);
  if (auth.type === "oauth2" && auth.audience) notes.add("The OAuth 2.0 audience parameter can't be expressed in OpenAPI.");
  return [{ [name]: auth.type === "oauth2" ? (auth.scope ?? "").split(/\s+/).filter(Boolean) : [] }];
}

function contentFor(body: Body, headers: KeyValue[], examples: RequestDoc["examples"], notes: Set<string>): Obj | undefined {
  const ct = headers.find((h) => h.enabled !== false && h.key.toLowerCase() === "content-type")?.value.split(";")[0].trim();
  const named = (toValue: (b: Body) => unknown) =>
    examples.length > 1
      ? {
          examples: Object.fromEntries(
            examples.map((e) => [e.name.replace(/[^A-Za-z0-9._-]/g, "_") || "example", { ...(e.summary ? { summary: e.summary } : {}), value: toValue(e.body) }]),
          ),
        }
      : {};
  switch (body.type) {
    case "none":
      return undefined;
    case "json": {
      const parse = (b: Body) => {
        if (b.type !== "json") return undefined;
        try {
          return JSON.parse(b.text);
        } catch {
          return b.text;
        }
      };
      const value = parse(body);
      if (typeof value === "string" && body.text.trim()) notes.add("Some JSON bodies aren't valid JSON (for example because of {{variables}}); they were exported as string examples.");
      return {
        [ct || "application/json"]: {
          ...(typeof value === "string" ? {} : { schema: inferSchema(value) }),
          ...(body.text.trim() ? { example: value } : {}),
          ...named(parse),
        },
      };
    }
    case "xml":
    case "text":
      return { [ct || (body.type === "xml" ? "application/xml" : "text/plain")]: { schema: { type: "string" }, ...(body.text ? { example: body.text } : {}) } };
    case "formUrlEncoded":
    case "multipart": {
      const fields = body.fields.filter((f) => f.key.trim());
      const properties = Object.fromEntries(
        fields.map((f) => [f.key, "type" in f && f.type === "file" ? { type: "string", format: "binary" } : { type: "string" }]),
      );
      const required = fields.filter((f) => f.enabled !== false).map((f) => f.key);
      const example = Object.fromEntries(fields.filter((f) => !("type" in f && f.type === "file")).map((f) => [f.key, f.value]));
      return {
        [body.type === "multipart" ? "multipart/form-data" : "application/x-www-form-urlencoded"]: {
          schema: { type: "object", properties, ...(required.length ? { required } : {}) },
          ...(Object.keys(example).length ? { example } : {}),
        },
      };
    }
    case "binary":
      return { [ct || "application/octet-stream"]: { schema: { type: "string", format: "binary" } } };
    case "graphql": {
      let variables: unknown;
      try {
        variables = body.variables.trim() ? JSON.parse(body.variables) : undefined;
      } catch {
        variables = body.variables;
      }
      const example = { query: body.query, ...(variables !== undefined ? { variables } : {}) };
      return {
        "application/json": {
          schema: { type: "object", required: ["query"], properties: { query: { type: "string" }, variables: { type: "object" } } },
          example,
        },
      };
    }
  }
}

/**
 * The examples whose bodies are request body examples: all examples with a
 * body, unless only examples without a response vary the body (then the
 * others just repeat the request's body and are left out).
 */
function requestBodyExamples(doc: RequestDoc): RequestExample[] {
  const withBody = doc.examples.filter((e) => e.body.type !== "none");
  const varies = withBody.some((e) => e.response && fingerprint(e.body) !== fingerprint(doc.body));
  return withBody.filter((e) => !e.response || varies);
}

const exampleKey = (name: string) => name.replace(/[^A-Za-z0-9._-]/g, "_") || "example";

function responseValue(body: Body): unknown {
  if (body.type !== "json") return bodyText(body);
  try {
    return JSON.parse(body.text);
  } catch {
    return body.text;
  }
}

/**
 * The operation's responses with the request's response examples added,
 * grouped by status code and content type. Responses from the source spec
 * keep everything else they had.
 */
function withResponseExamples(source: Obj, doc: RequestDoc, notes: Set<string>): Obj {
  const out: Obj = { ...source };
  const groups = new Map<string, { code: string; type: string | null; examples: RequestExample[] }>();
  for (const ex of doc.examples) {
    const r = ex.response;
    if (!r) continue;
    const code = String(r.status);
    const type = r.body.type === "none" ? null : (responseContentType(r) ?? "text/plain").split(";")[0].trim();
    const key = `${code} ${type ?? ""}`;
    if (!groups.has(key)) groups.set(key, { code, type, examples: [] });
    groups.get(key)!.examples.push(ex);
    if (r.headers.some((h) => h.key.trim() && h.key.toLowerCase() !== "content-type")) {
      notes.add("Example response headers aren't exported (OpenAPI describes response headers with schemas).");
    }
    if ((ex.method != null && ex.method !== doc.method) || (ex.url != null && ex.url !== doc.url)) {
      notes.add("Examples sent with a different method or URL are exported under their request's operation.");
    }
  }
  for (const { code, type, examples } of groups.values()) {
    const prev = isObj(out[code]) ? (out[code] as Obj) : undefined;
    if (prev && "$ref" in prev) {
      notes.add("Examples of responses defined by $ref weren't exported.");
      continue;
    }
    const first = examples[0].response!;
    const response: Obj = { ...(prev ?? { description: first.statusText || reasonPhrase(code) || "Response" }) };
    out[code] = response;
    if (!type) continue;
    const content: Obj = { ...(isObj(response.content) ? response.content : {}) };
    const media: Obj = { ...(isObj(content[type]) ? (content[type] as Obj) : {}) };
    const description = str(response.description);
    const single = examples.length === 1 && media.examples === undefined && examples[0].name === responseExampleName(code, description);
    if (single) {
      media.example = responseValue(examples[0].response!.body);
    } else {
      const named: Obj = { ...(isObj(media.examples) ? media.examples : {}) };
      for (const ex of examples) {
        const k = exampleKey(ex.name);
        const old = isObj(named[k]) && !("$ref" in named[k]) ? (named[k] as Obj) : {};
        const summary = ex.summary.trim() && ex.summary !== description ? { summary: ex.summary } : {};
        const { summary: _old, ...rest } = old;
        named[k] = { ...rest, ...summary, value: responseValue(ex.response!.body) };
      }
      media.examples = named;
    }
    if (media.schema === undefined) {
      const value = responseValue(first.body);
      media.schema = first.body.type === "json" && typeof value !== "string" ? inferSchema(value) : { type: "string" };
    }
    content[type] = media;
    response.content = content;
  }
  return out;
}

interface Walked {
  doc: RequestDoc;
  openapi: Obj | null;
  auth: Auth;
  headers: KeyValue[];
  tag: string | null;
}

function walk(folder: ExportFolder, auth: Auth, headers: KeyValue[], tag: string | null, out: Walked[], tags: Map<string, string>) {
  const effective = folder.auth.type === "inherit" ? auth : folder.auth;
  const own = folder.headers.filter((h) => h.enabled !== false && h.key.trim());
  const names = new Set(own.map((h) => h.key.toLowerCase()));
  const merged = [...headers.filter((h) => !names.has(h.key.toLowerCase())), ...own];
  for (const item of folder.items as ExportItem[]) {
    if (item.kind === "request") {
      out.push({
        doc: item.doc,
        openapi: isObj((item as { openapi?: unknown }).openapi) ? ((item as { openapi?: unknown }).openapi as Obj) : null,
        auth: item.doc.auth.type === "inherit" ? effective : item.doc.auth,
        headers: merged,
        tag,
      });
    } else {
      const t = tag ? `${tag} / ${item.name}` : item.name;
      if (!tags.has(t)) tags.set(t, item.description);
      walk(item, effective, merged, t, out, tags);
    }
  }
}

/** Query text as plain text; kept as written if it isn't valid encoding. */
function decodeQuery(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

/** Server URL and path for a request URL; `prefix` is the leading `{{var}}`, if any. */
function splitUrl(url: string): { prefix: string | null; origin: string | null; path: string; query: [string, string][] } {
  const [beforeHash] = url.split("#");
  const q = beforeHash.indexOf("?");
  const base = q === -1 ? beforeHash : beforeHash.slice(0, q);
  const query: [string, string][] =
    q === -1
      ? []
      : beforeHash
          .slice(q + 1)
          .split("&")
          .filter(Boolean)
          .map((pair) => {
            const eq = pair.indexOf("=");
            return eq === -1 ? [decodeQuery(pair), ""] : [decodeQuery(pair.slice(0, eq)), decodeQuery(pair.slice(eq + 1))];
          });
  const varPrefix = /^\{\{\s*([^}]+?)\s*\}\}/.exec(base);
  if (varPrefix) return { prefix: varPrefix[1], origin: null, path: base.slice(varPrefix[0].length) || "/", query };
  const abs = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(.*)$/i.exec(base);
  if (abs) return { prefix: null, origin: abs[1], path: abs[2] || "/", query };
  return { prefix: null, origin: null, path: base.startsWith("/") ? base : `/${base}`, query };
}

export function toOpenApi(data: ExportData, source: Obj | null): OpenApiExport {
  const notes = new Set<string>();
  const root = data.root;
  const meta = isObj((root as { openapi?: unknown }).openapi) ? ((root as { openapi?: unknown }).openapi as Obj) : {};
  if (data.kind === "folder") notes.add("Settings this folder inherits from its collection aren't included.");

  const tags = new Map<string, string>();
  const walked: Walked[] = [];
  walk(root, root.auth.type === "inherit" ? { type: "none" } : root.auth, [], null, walked, tags);

  // Servers: the collection's and environments' baseUrl (or other leading variable).
  const prefixes = new Map<string, number>();
  const origins = new Set<string>();
  for (const w of walked) {
    const u = splitUrl(w.doc.url);
    if (u.prefix) prefixes.set(u.prefix, (prefixes.get(u.prefix) ?? 0) + 1);
    if (u.origin) origins.add(u.origin);
  }
  const mainPrefix = [...prefixes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const servers: Obj[] = [];
  const varValue = (name: string) => root.variables.find((v) => v.name === name && v.enabled !== false)?.value;
  if (mainPrefix) {
    const base = varValue(mainPrefix);
    if (base && !HAS_VAR.test(base)) servers.push({ url: base, description: root.name });
    for (const env of data.environments) {
      const v = env.variables.find((x) => x.name === mainPrefix && !x.secret)?.value;
      if (v && !HAS_VAR.test(v) && !servers.some((s) => s.url === v)) servers.push({ url: v, description: env.name });
    }
    if (!servers.length) servers.push({ url: `{${mainPrefix}}`, variables: { [mainPrefix]: { default: "" } } });
  }
  for (const o of origins) if (!servers.some((s) => s.url === o)) servers.push({ url: o });
  if (prefixes.size > 1) notes.add(`Requests use different base URL variables (${[...prefixes.keys()].join(", ")}); only {{${mainPrefix}}} became the server URL.`);
  if (origins.size && mainPrefix) notes.add("Some requests use absolute URLs; their hosts were added as extra servers.");

  // Source spec operations, for responses, components and extensions.
  const srcOps: { method: string; path: string; operationId?: string; op: Obj }[] = [];
  if (source && isObj(source.paths)) {
    for (const [path, item] of Object.entries(source.paths)) {
      if (!isObj(item)) continue;
      for (const [method, op] of Object.entries(item)) {
        if (isObj(op) && ["get", "put", "post", "delete", "options", "head", "patch", "trace"].includes(method)) {
          srcOps.push({ method, path, ...(str(op.operationId) ? { operationId: str(op.operationId) } : {}), op });
        }
      }
    }
  }

  const schemes = new Map<string, Obj>();
  const rootSecurity = requirement(root.auth.type === "inherit" ? { type: "none" } : root.auth, schemes, notes);
  const paths: Record<string, Obj> = {};
  const usedIds = new Set<string>();
  let scripts = 0;
  let settings = 0;
  let placeholders = 0;

  for (const w of walked) {
    const { doc } = w;
    const u = splitUrl(doc.url);
    const pathParams: Obj[] = [];
    const path = u.path.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, name: string) => {
      const v = doc.variables.find((x) => x.name === name && x.enabled !== false);
      if (!pathParams.some((p) => p.name === name)) {
        pathParams.push({ name, in: "path", required: true, schema: { type: "string" }, ...(v && !HAS_VAR.test(v.value) && v.value ? { example: v.value } : {}) });
      }
      return `{${name}}`;
    });
    const method = doc.method.toLowerCase();
    if (!["get", "put", "post", "delete", "options", "head", "patch", "trace"].includes(method)) {
      notes.add(`OpenAPI has no ${doc.method} method; “${doc.name}” was skipped.`);
      continue;
    }
    paths[path] ??= {};
    if (paths[path][method]) {
      notes.add(`More than one request is ${method.toUpperCase()} ${path}; only the first was exported.`);
      continue;
    }

    const src = w.openapi
      ? matchOps([{ method: str(w.openapi.method) || method, path: str(w.openapi.path) || path, ...(str(w.openapi.operationId) ? { operationId: str(w.openapi.operationId) } : {}) }], srcOps).pairs[0]?.[1]
      : undefined;
    const srcParams = src && Array.isArray(src.op.parameters) ? src.op.parameters.filter(isObj) : [];
    const withSource = (p: Obj): Obj => {
      const s = srcParams.find((x) => x.name === p.name && x.in === p.in);
      return s ? { ...s, ...("example" in p ? { example: p.example } : {}) } : p;
    };

    const parameters: Obj[] = pathParams.map(withSource);
    // Disabled parameters are documented too, like disabled headers. A name can
    // only be listed once, so one that is also sent is already covered.
    const disabled = new Map<string, string>();
    for (const p of doc.disabledParams) {
      const name = decodeQuery(p.key);
      if (name.trim() && !disabled.has(name) && !u.query.some(([sent]) => sent === name)) disabled.set(name, decodeQuery(p.value));
    }
    for (const [name, value] of [...u.query, ...disabled]) {
      parameters.push(withSource({ name, in: "query", schema: { type: "string" }, ...(value && !HAS_VAR.test(value) ? { example: value } : {}) }));
    }
    const allHeaders = [...w.headers.filter((h) => !doc.headers.some((o) => o.enabled !== false && o.key.toLowerCase() === h.key.toLowerCase())), ...doc.headers];
    for (const h of allHeaders) {
      if (!h.key.trim() || IGNORED_HEADERS.has(h.key.toLowerCase())) continue;
      parameters.push(withSource({ name: h.key, in: "header", required: h.enabled !== false, schema: { type: "string" }, ...(h.value && !HAS_VAR.test(h.value) ? { example: h.value } : {}) }));
    }

    const op: Obj = {
      ...(w.tag ? { tags: [w.tag] } : {}),
      summary: doc.name,
      ...(doc.description.trim() ? { description: doc.description } : {}),
      operationId: str(w.openapi?.operationId) && !usedIds.has(str(w.openapi?.operationId)) ? (usedIds.add(str(w.openapi?.operationId)), str(w.openapi?.operationId)) : operationIdFrom(doc.name, usedIds),
      ...(parameters.length ? { parameters } : {}),
    };
    const content = contentFor(doc.body, allHeaders, requestBodyExamples(doc), notes);
    if (content) {
      // Keep the source schema (and its $refs) when the media type matches.
      const srcContent = src && isObj(src.op.requestBody) && isObj(src.op.requestBody.content) ? src.op.requestBody.content : {};
      for (const [type, media] of Object.entries(content)) {
        const s = srcContent[type];
        if (isObj(s) && s.schema !== undefined && isObj(media)) media.schema = s.schema;
      }
      op.requestBody = { content, ...(src && isObj(src.op.requestBody) && src.op.requestBody.required ? { required: true } : {}) };
    }
    const sec = requirement(w.auth, schemes, notes);
    if (sec === undefined && w.auth.type !== "inherit") notes.add("Some auth configurations couldn't be expressed.");
    if (sec !== undefined && JSON.stringify(sec) !== JSON.stringify(rootSecurity)) op.security = sec;
    const responses = withResponseExamples(src && isObj(src.op.responses) ? src.op.responses : {}, doc, notes);
    if (!Object.keys(responses).length) placeholders++;
    op.responses = Object.keys(responses).length ? responses : { default: { description: "Response" } };
    if (src) for (const [k, v] of Object.entries(src.op)) if (k.startsWith("x-")) op[k] = v;
    if (src?.op.deprecated) op.deprecated = true;
    paths[path][method] = op;

    if (doc.scripts.preRequest.trim() || doc.scripts.postResponse.trim()) scripts++;
    if (Object.keys(doc.settings).length) settings++;
  }
  if (placeholders) {
    notes.add(
      `${placeholders} request${placeholders === 1 ? " has" : "s have"} no examples with responses; ${placeholders === 1 ? "its operation has" : "their operations have"} a placeholder default response.`,
    );
  }
  if (scripts) notes.add(`Scripts can't be represented in OpenAPI (${scripts} request${scripts === 1 ? "" : "s"}).`);
  if (settings) notes.add("Request settings (timeouts, redirects, TLS) can't be represented in OpenAPI.");
  if (root.variables.some((v) => v.name !== mainPrefix)) notes.add("Collection variables other than the base URL aren't exported.");

  const srcInfo = source && isObj(source.info) ? source.info : {};
  const srcComponents = source && isObj(source.components) ? source.components : {};
  const securitySchemes = { ...(isObj(srcComponents.securitySchemes) ? srcComponents.securitySchemes : {}), ...Object.fromEntries(schemes) };
  const components: Obj = { ...srcComponents, ...(Object.keys(securitySchemes).length ? { securitySchemes } : {}) };

  const doc: Obj = {
    openapi: "3.1.0",
    info: {
      ...srcInfo,
      title: root.name,
      version: str(srcInfo.version) || str(meta.version) || "1.0.0",
      ...(root.description.trim() ? { description: root.description } : {}),
    },
    ...(servers.length ? { servers } : {}),
    ...(tags.size ? { tags: [...tags.entries()].map(([name, description]) => ({ name, ...(description.trim() ? { description } : {}) })) } : {}),
    ...(rootSecurity && rootSecurity.length ? { security: rootSecurity } : {}),
    paths,
    ...(Object.keys(components).length ? { components } : {}),
  };
  if (source) for (const [k, v] of Object.entries(source)) if (k.startsWith("x-")) doc[k] = v;
  return { doc, notes: [...notes] };
}
