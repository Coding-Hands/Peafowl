// Postman Collection v2.0/v2.1 and environment files (plan §6.7). Import
// maps what the app supports and reports the rest; export writes v2.1 and
// reports what Postman can't represent. Source metadata (Postman IDs, and
// collection/folder scripts, which the app doesn't run) is kept in the
// imported files under `importedFrom`.

import { insertDisabled } from "../lib/http";
import type { Auth, Body, DisabledParam, KeyValue, MultipartField, OAuth2Config, RequestDoc, RequestExample, Variable } from "../lib/types";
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
  Notes,
  isObj,
  newFolder,
  newRequest,
  safeName,
  str,
} from "./plan";

import { bodyFromText, bodyText, exampleRequest, uniqueName } from "../lib/examples";

export const POSTMAN_SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

export type PostmanImport =
  | { kind: "collection"; plan: CollectionPlan; notes: string[] }
  | { kind: "environment"; environments: PlanEnvironment[]; notes: string[] };

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const desc = (v: unknown): string => (isObj(v) ? str(v.content) : str(v));
const lines = (v: unknown): string => (Array.isArray(v) ? v.map(str).join("\n") : str(v));

// --- Import ----------------------------------------------------------------------------------

/** Auth parameters: v2.1 uses [{key, value}], v2.0 uses an object. */
function authParams(auth: Obj, type: string): Record<string, string> {
  const raw = auth[type];
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) for (const p of raw) if (isObj(p)) out[str(p.key)] = str(p.value);
  else if (isObj(raw)) for (const [k, v] of Object.entries(raw)) out[k] = str(v);
  return out;
}

function importAuth(auth: unknown, notes: Notes, where: string): Auth {
  if (!isObj(auth)) return { type: "inherit" };
  const type = str(auth.type);
  const p = authParams(auth, type);
  switch (type) {
    case "noauth":
      return { type: "none" };
    case "inherit":
      return { type: "inherit" };
    case "basic":
      return { type: "basic", username: p.username ?? "", password: p.password ?? "" };
    case "bearer":
      return { type: "bearer", token: p.token ?? "" };
    case "apikey":
      return { type: "apiKey", key: p.key ?? "", value: p.value ?? "", in: p.in === "query" ? "query" : "header" };
    case "oauth2": {
      const grant = p.grant_type ?? "authorization_code";
      if (grant === "password" || grant === "implicit") {
        notes.add(`OAuth 2.0 ${grant === "password" ? "password" : "implicit"} grant isn't supported; auth was set to none`);
        return { type: "none" };
      }
      const cfg: OAuth2Config = {
        grantType: grant === "client_credentials" ? "clientCredentials" : "authorizationCode",
        authUrl: p.authUrl || undefined,
        tokenUrl: p.accessTokenUrl ?? "",
        clientId: p.clientId ?? "",
        clientSecret: p.clientSecret || undefined,
        scope: p.scope || undefined,
        usePkce: grant === "authorization_code_with_pkce",
        redirectUri: p.redirect_uri || undefined,
        clientAuth: p.client_authentication === "body" ? "body" : "basic",
        tokenPrefix: p.headerPrefix && p.headerPrefix !== "Bearer" ? p.headerPrefix : undefined,
      };
      return { type: "oauth2", ...cfg };
    }
    default:
      notes.add(`${type || "unknown"} authentication isn't supported; auth was set to none (${where})`);
      return { type: "none" };
  }
}

function importVariables(v: unknown): Variable[] {
  return arr(v)
    .filter(isObj)
    .filter((x) => str(x.key ?? x.id).trim())
    .map((x) => ({
      name: str(x.key ?? x.id).trim(),
      value: typeof x.value === "string" ? x.value : x.value === undefined || x.value === null ? "" : JSON.stringify(x.value),
      ...(x.disabled === true ? { enabled: false } : {}),
    }));
}

/**
 * URL object or string → URL text with `:param` path variables as `{{param}}`,
 * and the query parameters that are switched off.
 */
function importUrl(url: unknown): { url: string; variables: Variable[]; disabledParams: DisabledParam[] } {
  let raw: string;
  const variables: Variable[] = [];
  const known = new Map<string, string>();
  let disabledParams: DisabledParam[] = [];
  if (isObj(url)) {
    for (const v of arr(url.variable)) if (isObj(v)) known.set(str(v.key), str(v.value));
    raw = str(url.raw);
    if (!raw) {
      // Rebuild from parts.
      const host = Array.isArray(url.host) ? url.host.map(str).join(".") : str(url.host);
      const path = Array.isArray(url.path) ? url.path.map(str).join("/") : str(url.path);
      const proto = str(url.protocol);
      raw = `${proto ? `${proto}://` : ""}${host}${url.port ? `:${str(url.port)}` : ""}${path ? `/${path}` : ""}`;
      const q = arr(url.query).filter(isObj).filter((x) => x.disabled !== true);
      if (q.length) raw += "?" + q.map((x) => (x.value === null || x.value === undefined ? str(x.key) : `${str(x.key)}=${str(x.value)}`)).join("&");
    }
    disabledParams = arr(url.query)
      .filter(isObj)
      .flatMap((x, index) => (x.disabled === true ? [{ key: str(x.key), value: str(x.value), index }] : []));
  } else raw = str(url);

  // Path variables: ":name" segments before the query string.
  const q = raw.search(/[?#]/);
  const pathPart = q === -1 ? raw : raw.slice(0, q);
  const rest = q === -1 ? "" : raw.slice(q);
  const converted = pathPart.replace(/(\/):([A-Za-z_][\w.-]*)/g, (_, slash: string, name: string) => {
    if (!variables.some((v) => v.name === name)) variables.push({ name, value: known.get(name) ?? "" });
    return `${slash}{{${name}}}`;
  });
  return { url: converted + rest, variables, disabledParams };
}

function importBody(body: unknown, headers: KeyValue[], notes: Notes): Body {
  if (!isObj(body) || body.disabled === true) return { type: "none" };
  switch (str(body.mode)) {
    case "raw": {
      const text = str(body.raw);
      const lang = isObj(body.options) && isObj(body.options.raw) ? str(body.options.raw.language) : "";
      const ct = headers.find((h) => h.key.toLowerCase() === "content-type")?.value.toLowerCase() ?? "";
      if (lang === "json" || (!lang && ct.includes("json"))) return { type: "json", text };
      if (lang === "xml" || (!lang && ct.includes("xml"))) return { type: "xml", text };
      return { type: "text", text };
    }
    case "urlencoded":
      return {
        type: "formUrlEncoded",
        fields: arr(body.urlencoded)
          .filter(isObj)
          .map((f) => ({ key: str(f.key), value: str(f.value), ...(f.disabled === true ? { enabled: false } : {}) })),
      };
    case "formdata":
      return {
        type: "multipart",
        fields: arr(body.formdata)
          .filter(isObj)
          .map((f): MultipartField => {
            const off = f.disabled === true ? { enabled: false } : {};
            if (str(f.type) === "file") {
              const src = Array.isArray(f.src) ? str(f.src[0]) : str(f.src);
              if (Array.isArray(f.src) && f.src.length > 1) notes.add("Form fields with several files keep only the first file");
              return { key: str(f.key), value: src, type: "file", ...off };
            }
            return { key: str(f.key), value: str(f.value), ...off };
          }),
      };
    case "file":
      return { type: "binary", file: isObj(body.file) && str(body.file.src) ? str(body.file.src) : null };
    case "graphql": {
      const g = isObj(body.graphql) ? body.graphql : {};
      return { type: "graphql", query: str(g.query), variables: str(g.variables) };
    }
    default:
      return { type: "none" };
  }
}

/** Events → scripts. Returns [preRequest, test]. */
function events(v: unknown): [string, string] {
  let pre = "";
  let test = "";
  for (const e of arr(v)) {
    if (!isObj(e) || e.disabled === true || !isObj(e.script)) continue;
    const code = lines(e.script.exec).trim();
    if (!code) continue;
    if (str(e.listen) === "prerequest") pre += (pre ? "\n\n" : "") + code;
    else if (str(e.listen) === "test") test += (test ? "\n\n" : "") + code;
  }
  return [pre, test];
}

const DYNAMIC = /\{\{\s*(\$[A-Za-z]+)\s*\}\}/g;

const importHeaders = (v: unknown): KeyValue[] =>
  arr(v)
    .filter(isObj)
    .filter((h) => str(h.key).trim())
    .map((h) => ({ key: str(h.key), value: str(h.value), ...(h.disabled === true ? { enabled: false } : {}) }));

/** A saved response ("example") and the request it was saved from. */
function importExample(resp: Obj, r: PlanRequest, notes: Notes): RequestExample {
  const ex: RequestExample = { name: str(resp.name) || "Example", summary: "", body: r.body };
  const orig = isObj(resp.originalRequest) ? resp.originalRequest : null;
  // What the saved request leaves out follows the request.
  if (orig) {
    if (str(orig.method)) ex.method = str(orig.method).toUpperCase();
    if (orig.url !== undefined && orig.url !== null && orig.url !== "") {
      // Path variables the example gives its own value keep that value.
      const { url, variables, disabledParams } = importUrl(orig.url);
      if (disabledParams.length) notes.add("Disabled query parameters of saved examples were dropped (examples store what was sent)");
      ex.url = variables.reduce((u, v) => {
        const own = r.variables.find((x) => x.name === v.name)?.value ?? "";
        return v.value && v.value !== own ? u.split(`{{${v.name}}}`).join(v.value) : u;
      }, url);
    }
    if (Array.isArray(orig.header)) ex.headers = importHeaders(orig.header);
    ex.body = importBody(orig.body, ex.headers ?? r.headers, notes);
  }
  const code = Number(resp.code);
  const headers = Array.isArray(resp.header) ? importHeaders(resp.header) : [];
  const contentType = headers.find((h) => h.key.toLowerCase() === "content-type")?.value ?? null;
  ex.response = {
    status: Number.isInteger(code) && code > 0 && code < 1000 ? code : 200,
    statusText: str(resp.status),
    headers,
    body: bodyFromText(str(resp.body), contentType, str(resp._postman_previewlanguage) || undefined),
  };
  return ex;
}

function importRequest(item: Obj, notes: Notes): PlanRequest {
  const r = newRequest(str(item.name) || "Request");
  const req = isObj(item.request) ? item.request : { url: item.request };
  r.method = (str(req.method) || "GET").toUpperCase();
  r.headers = importHeaders(req.header);
  const { url, variables, disabledParams } = importUrl(req.url);
  r.url = url;
  if (disabledParams.length) r.disabledParams = disabledParams;
  r.variables = [...variables, ...importVariables(item.variable).filter((v) => !variables.some((x) => x.name === v.name))];
  r.body = importBody(req.body, r.headers, notes);
  r.auth = importAuth(req.auth, notes, r.name);
  r.description = desc(req.description) || desc(item.description);
  const [pre, test] = events(item.event);
  r.scripts = { preRequest: pre, postResponse: test };
  const ppb = isObj(item.protocolProfileBehavior) ? item.protocolProfileBehavior : {};
  if (ppb.followRedirects === false) r.settings.followRedirects = false;
  if (ppb.strictSSL === false) r.settings.verifyTls = false;

  const examples: RequestExample[] = [];
  for (const resp of arr(item.response).filter(isObj)) {
    const ex = importExample(resp, r, notes);
    examples.push({ ...ex, name: uniqueName(ex.name, examples.map((e) => e.name)) });
  }
  if (examples.length) r.examples = examples;

  const text = JSON.stringify([r.url, r.disabledParams, r.headers, r.body]);
  for (const m of text.matchAll(DYNAMIC)) notes.add(`Postman dynamic variable {{${m[1]}}} isn't supported`);
  r.source = { format: "postman", ...(str(item.id ?? item._postman_id) ? { id: str(item.id ?? item._postman_id) } : {}) };
  return r;
}

function containerSource(obj: Obj, idKey: unknown, notes: Notes, what: string): Obj {
  const [pre, test] = events(obj.event);
  const source: Obj = { format: "postman" };
  if (str(idKey)) source.id = str(idKey);
  if (pre || test) {
    notes.add(`${what}-level scripts aren't run by this app; they were kept in the file's importedFrom data`);
    source.scripts = { ...(pre ? { prerequest: pre } : {}), ...(test ? { test } : {}) };
  }
  return source;
}

function importItems(items: unknown, notes: Notes, depth: number): PlanItem[] {
  const out: PlanItem[] = [];
  for (const item of arr(items)) {
    if (!isObj(item)) continue;
    if (Array.isArray(item.item)) {
      const f: PlanFolder = newFolder(str(item.name) || "Folder");
      f.description = desc(item.description);
      f.auth = importAuth(item.auth, notes, f.name);
      f.variables = importVariables(item.variable);
      f.source = containerSource(item, item.id ?? item._postman_id, notes, "Folder");
      f.items = depth > 30 ? [] : importItems(item.item, notes, depth + 1);
      out.push(f);
    } else if ("request" in item) {
      out.push(importRequest(item, notes));
    }
  }
  return out;
}

export function importPostman(json: unknown): PostmanImport {
  if (!isObj(json)) throw new Error("This isn't a Postman file (expected a JSON object).");
  const notes = new Notes();

  // Environment or globals export.
  if (Array.isArray(json.values) && !json.item) {
    const scope = str(json._postman_variable_scope);
    const env: PlanEnvironment = {
      name: str(json.name) || (scope === "globals" ? "Postman globals" : "Imported environment"),
      variables: json.values
        .filter(isObj)
        .filter((v) => str(v.key).trim())
        .map((v) => ({ name: str(v.key).trim(), value: str(v.value), secret: str(v.type) === "secret", enabled: v.enabled !== false })),
    };
    if (scope === "globals") notes.add("Postman globals were imported as an environment");
    return { kind: "environment", environments: [env], notes: notes.list() };
  }

  if (!isObj(json.info) || !Array.isArray(json.item)) {
    if (Array.isArray(json.requests) || Array.isArray(json.folders)) {
      throw new Error("This is a Postman Collection v1 file, which isn't supported. In Postman, export the collection as v2.1.");
    }
    throw new Error("This isn't a Postman collection or environment file.");
  }
  const info = json.info;
  const schema = str(info.schema);
  if (schema && !/v2\.[01]\.\d/.test(schema)) notes.add(`Collection schema ${schema} isn't recognized; imported as v2.1`);

  const plan: CollectionPlan = {
    name: str(info.name) || "Imported collection",
    description: desc(info.description),
    headers: [],
    auth: importAuth(json.auth, notes, "collection"),
    variables: importVariables(json.variable),
    items: importItems(json.item, notes, 0),
    environments: [],
    source: containerSource(json, info._postman_id, notes, "Collection"),
  };
  // Postman has no collection auth "inherit": no auth means none.
  if (plan.auth.type === "inherit") plan.auth = { type: "none" };
  if (str(info.version)) (plan.source as Obj).version = info.version;
  return { kind: "collection", plan, notes: notes.list() };
}

// --- Export ----------------------------------------------------------------------------------

const kvList = (pairs: [string, string][]) => pairs.map(([key, value]) => ({ key, value, type: "string" }));

function exportAuth(auth: Auth, notes: Notes): Obj | undefined {
  switch (auth.type) {
    case "inherit":
      return undefined;
    case "none":
      return { type: "noauth" };
    case "basic":
      return { type: "basic", basic: kvList([["username", auth.username], ["password", auth.password]]) };
    case "bearer":
      if (auth.prefix && auth.prefix !== "Bearer") notes.add("Custom bearer token prefixes aren't supported by Postman");
      return { type: "bearer", bearer: kvList([["token", auth.token]]) };
    case "apiKey":
      return { type: "apikey", apikey: kvList([["key", auth.key], ["value", auth.value], ["in", auth.in]]) };
    case "oauth2": {
      const grant = auth.grantType === "clientCredentials" ? "client_credentials" : auth.usePkce ? "authorization_code_with_pkce" : "authorization_code";
      const pairs: [string, string][] = [
        ["grant_type", grant],
        ["accessTokenUrl", auth.tokenUrl],
        ["clientId", auth.clientId],
      ];
      if (auth.authUrl) pairs.push(["authUrl", auth.authUrl]);
      if (auth.clientSecret) pairs.push(["clientSecret", auth.clientSecret]);
      if (auth.scope) pairs.push(["scope", auth.scope]);
      if (auth.redirectUri) pairs.push(["redirect_uri", auth.redirectUri]);
      pairs.push(["client_authentication", auth.clientAuth === "body" ? "body" : "header"]);
      if (auth.tokenPrefix && auth.tokenPrefix !== "-") pairs.push(["headerPrefix", auth.tokenPrefix]);
      pairs.push(["addTokenTo", "header"]);
      if (auth.audience) notes.add("The OAuth 2.0 audience parameter isn't exported");
      return { type: "oauth2", oauth2: kvList(pairs) };
    }
  }
}

/**
 * Splits a URL (which may contain {{variables}}) into Postman's URL object.
 * Disabled query parameters are listed in `query` but aren't part of `raw`.
 */
export function postmanUrl(raw: string, pathVars: Variable[], disabledParams: DisabledParam[] = []): Obj {
  const hashAt = raw.indexOf("#");
  const beforeHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
  const qAt = beforeHash.indexOf("?");
  const base = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  const query = qAt === -1 ? "" : beforeHash.slice(qAt + 1);
  const out: Obj = { raw };
  let rest = base;
  const proto = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (proto) {
    out.protocol = proto[1];
    rest = rest.slice(proto[0].length);
  }
  const slash = rest.indexOf("/");
  let host = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash + 1);
  const port = /:(\d+|\{\{[^}]+\}\})$/.exec(host);
  if (port) {
    out.port = port[1];
    host = host.slice(0, -port[0].length);
  }
  if (host) out.host = /^\{\{[^}]+\}\}$/.test(host) ? [host] : host.split(".");
  if (path || base.endsWith("/")) out.path = path.split("/");
  const sent = query
    ? query.split("&").map((pair): Obj => {
        const eq = pair.indexOf("=");
        return eq === -1 ? { key: pair, value: null } : { key: pair.slice(0, eq), value: pair.slice(eq + 1) };
      })
    : [];
  const params = insertDisabled<Obj>(sent, disabledParams, ({ key, value }) => ({ key, value, disabled: true }));
  if (params.length) out.query = params;
  if (hashAt !== -1) out.hash = raw.slice(hashAt + 1);
  if (pathVars.length) out.variable = pathVars.map((v) => ({ key: v.name, value: v.value }));
  return out;
}

function exportBody(body: Body): Obj | undefined {
  switch (body.type) {
    case "none":
      return undefined;
    case "json":
    case "xml":
    case "text":
      return { mode: "raw", raw: body.text, options: { raw: { language: body.type } } };
    case "formUrlEncoded":
      return { mode: "urlencoded", urlencoded: body.fields.map((f) => ({ key: f.key, value: f.value, ...(f.enabled === false ? { disabled: true } : {}) })) };
    case "multipart":
      return {
        mode: "formdata",
        formdata: body.fields.map((f) => ({
          key: f.key,
          ...(f.type === "file" ? { type: "file", src: f.value } : { type: "text", value: f.value }),
          ...(f.enabled === false ? { disabled: true } : {}),
        })),
      };
    case "binary":
      return { mode: "file", file: { src: body.file ?? "" } };
    case "graphql":
      return { mode: "graphql", graphql: { query: body.query, variables: body.variables } };
  }
}

/** Translates this app's `vars.*` calls to Postman's; reports other native API use. */
export function scriptForPostman(code: string, notes: Notes): string {
  if (!code.trim()) return code;
  const out = code
    .replace(/\bvars\.get\(/g, "pm.variables.get(")
    .replace(/\bvars\.set\(/g, "pm.variables.set(")
    .replace(/\bvars\.has\(/g, "pm.variables.has(")
    .replace(/\bvars\.unset\(/g, "pm.variables.unset(")
    .replace(/\bvars\.replace\(/g, "pm.variables.replaceIn(");
  const native = /(^|[^.\w])(test|expect)\s*\(|(^|[^.\w])(res|req|info|utils)\.|\bvars\./m.test(out);
  if (native) notes.add("Some scripts use this app's script API (test, expect, req, res, info, utils), which Postman doesn't have; they need pm.* equivalents to run in Postman");
  return out;
}

function scriptEvents(pre: string, post: string, notes: Notes): Obj[] | undefined {
  const ev: Obj[] = [];
  if (pre.trim()) ev.push({ listen: "prerequest", script: { type: "text/javascript", exec: scriptForPostman(pre, notes).split("\n") } });
  if (post.trim()) ev.push({ listen: "test", script: { type: "text/javascript", exec: scriptForPostman(post, notes).split("\n") } });
  return ev.length ? ev : undefined;
}

/** A request variable used as a whole path segment becomes a Postman path variable. */
function splitPathVars(doc: Pick<RequestDoc, "url" | "variables">): { url: string; pathVars: Variable[]; others: Variable[] } {
  const q = doc.url.search(/[?#]/);
  const pathPart = q === -1 ? doc.url : doc.url.slice(0, q);
  const pathVars: Variable[] = [];
  const converted = pathPart.replace(/\/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}(?=\/|$)/g, (whole, name: string) => {
    const v = doc.variables.find((x) => x.name === name && x.enabled !== false);
    if (!v) return whole;
    if (!pathVars.includes(v)) pathVars.push(v);
    return `/:${name}`;
  });
  return { url: converted + (q === -1 ? "" : doc.url.slice(q)), pathVars, others: doc.variables.filter((v) => !pathVars.includes(v)) };
}

/** The request's headers after the inherited ones it doesn't override. */
function withInherited(inherited: KeyValue[], own: KeyValue[]): KeyValue[] {
  const names = new Set(own.filter((h) => h.enabled !== false).map((h) => h.key.toLowerCase()));
  return [...inherited.filter((h) => !names.has(h.key.toLowerCase())), ...own];
}

function requestObject(method: string, headers: KeyValue[], url: Obj, body: Body): Obj {
  const request: Obj = {
    method: method.toUpperCase(),
    header: headers.map((h) => ({ key: h.key, value: h.value, ...(h.enabled === false ? { disabled: true } : {}) })),
    url,
  };
  const exported = exportBody(body);
  if (exported) request.body = exported;
  return request;
}

const PREVIEW_LANGUAGE: Partial<Record<Body["type"], string>> = { json: "json", xml: "xml", text: "text" };

/** An example as a Postman saved response, with the request it was saved from. */
function exportExample(doc: RequestDoc, ex: RequestExample, inherited: KeyValue[]): Obj {
  const sent = exampleRequest(doc, ex);
  const { url, pathVars } = splitPathVars({ url: sent.url, variables: doc.variables });
  const out: Obj = {
    name: ex.name,
    originalRequest: requestObject(sent.method, withInherited(inherited, sent.headers), postmanUrl(url, pathVars), sent.body),
  };
  const r = ex.response;
  if (r) {
    out.status = r.statusText;
    out.code = r.status;
    const language = PREVIEW_LANGUAGE[r.body.type];
    if (language) out._postman_previewlanguage = language;
    out.header = r.headers.filter((h) => h.key.trim()).map((h) => ({ key: h.key, value: h.value }));
    out.cookie = [];
    out.body = bodyText(r.body);
  }
  return out;
}

function exportRequest(doc: RequestDoc, inherited: KeyValue[], notes: Notes): Obj {
  const { url, pathVars, others } = splitPathVars(doc);
  if (others.length) notes.add("Request variables (other than path parameters) aren't supported by Postman and were not exported");
  if (doc.settings.timeoutMs !== undefined) notes.add("Per-request timeouts aren't supported by Postman");
  const request: Obj = requestObject(doc.method, withInherited(inherited, doc.headers), postmanUrl(url, pathVars, doc.disabledParams), doc.body);
  const auth = exportAuth(doc.auth, notes);
  if (auth) request.auth = auth;
  if (doc.description.trim()) request.description = doc.description;
  const response = doc.examples.map((ex) => exportExample(doc, ex, inherited));
  if (doc.examples.some((ex) => ex.summary.trim())) notes.add("Example summaries aren't supported by Postman and were not exported");
  const item: Obj = { name: doc.name, request, response };
  const ev = scriptEvents(doc.scripts.preRequest, doc.scripts.postResponse, notes);
  if (ev) item.event = ev;
  const ppb: Obj = {};
  if (doc.settings.followRedirects === false) ppb.followRedirects = false;
  if (doc.settings.verifyTls === false) ppb.strictSSL = false;
  if (Object.keys(ppb).length) item.protocolProfileBehavior = ppb;
  return item;
}

/** Postman has no inherited headers: they are copied into each request. */
function mergeHeaders(outer: KeyValue[], inner: KeyValue[]): KeyValue[] {
  const enabled = inner.filter((h) => h.enabled !== false && h.key.trim());
  const names = new Set(enabled.map((h) => h.key.toLowerCase()));
  return [...outer.filter((h) => !names.has(h.key.toLowerCase())), ...enabled];
}

function exportItems(items: ExportItem[], inherited: KeyValue[], notes: Notes): Obj[] {
  return items.map((item) => {
    if (item.kind === "request") return exportRequest(item.doc, inherited, notes);
    const headers = mergeHeaders(inherited, item.headers);
    if (item.headers.some((h) => h.enabled !== false)) notes.add("Folder headers aren't supported by Postman; they were added to each request");
    const folder: Obj = { name: item.name, item: exportItems(item.items, headers, notes) };
    if (item.description.trim()) folder.description = item.description;
    const auth = exportAuth(item.auth, notes);
    if (auth) folder.auth = auth;
    if (item.variables.length) folder.variable = item.variables.map((v) => ({ key: v.name, value: v.value, ...(v.enabled === false ? { disabled: true } : {}) }));
    return folder;
  });
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : "00000000-0000-4000-8000-000000000000";
}

export interface PostmanExport {
  /** File name → JSON text. The first is the collection. */
  files: { path: string; text: string }[];
  notes: string[];
}

export function exportPostman(data: ExportData): PostmanExport {
  const notes = new Notes();
  const root: ExportFolder = data.root;
  if (data.kind === "folder") notes.add("Settings this folder inherits from its collection aren't included");
  const headers = mergeHeaders([], root.headers);
  if (headers.length) notes.add("Collection headers aren't supported by Postman; they were added to each request");
  const collection: Obj = {
    info: {
      _postman_id: newId(),
      name: root.name,
      ...(root.description.trim() ? { description: root.description } : {}),
      schema: POSTMAN_SCHEMA,
    },
    item: exportItems(root.items, headers, notes),
  };
  const auth = exportAuth(root.auth, notes);
  if (auth && auth.type !== "noauth") collection.auth = auth;
  if (root.variables.length) {
    collection.variable = root.variables.map((v) => ({ key: v.name, value: v.value, ...(v.enabled === false ? { disabled: true } : {}) }));
  }
  const files = [{ path: `${safeName(root.name)}.postman_collection.json`, text: JSON.stringify(collection, null, 2) + "\n" }];
  for (const env of data.environments) {
    if (env.variables.some((v) => v.secret)) notes.add("Secret values aren't exported; secret variables are included with empty values");
    files.push({
      path: `${safeName(env.name)}.postman_environment.json`,
      text:
        JSON.stringify(
          {
            id: newId(),
            name: env.name,
            values: env.variables.map((v) => ({ key: v.name, value: v.value, type: v.secret ? "secret" : "default", enabled: v.enabled })),
            _postman_variable_scope: "environment",
          },
          null,
          2,
        ) + "\n",
    });
  }
  for (const p of data.problems) notes.add(`Not exported (couldn't be read): ${p}`);
  return { files, notes: notes.list() };
}
