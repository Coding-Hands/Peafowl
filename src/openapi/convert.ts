// Converts a dereferenced OpenAPI 3.x document into an import plan: a
// collection with a folder per tag and a request per operation (plan §7.2).
// Anything that can't be represented is reported in `notes`, never dropped
// silently.

import type { Auth, Body, KeyValue, MultipartField, OAuth2Config, RequestExample, Variable } from "../lib/types";
import { uniqueName } from "../lib/examples";
import { sampleFromSchema } from "./sample";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export interface PlanRequest {
  name: string;
  description: string;
  method: string;
  url: string;
  headers: KeyValue[];
  body: Body;
  auth: Auth;
  variables: Variable[];
  examples: RequestExample[];
  openapi: { operationId?: string; method: string; path: string };
}

export interface ImportPlan {
  name: string;
  description: string;
  auth: Auth;
  variables: Variable[];
  folders: { name: string; description: string; requests: PlanRequest[] }[];
  requests: PlanRequest[];
  environments: { name: string; variables: Variable[] }[];
  openapi: Obj;
  specCopy: [string, string] | null;
}

export interface ConvertOptions {
  collectionName?: string;
  environmentsFromServers: boolean;
  /** Where the spec came from, to resolve relative server URLs. */
  specUrl?: string;
}

export interface ConvertResult {
  plan: ImportPlan;
  summary: { title: string; version: string; operations: number; tags: string[]; servers: string[] };
  notes: string[];
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
/** OpenAPI says header parameters with these names are ignored. */
const IGNORED_HEADERS = new Set(["accept", "content-type", "authorization"]);

/** "Bearer token" → "bearer_token"; used for generated variable names. */
export function varName(text: string): string {
  return text.trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "value";
}

function scalar(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v)) return v.map(scalar).join(",");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function paramExample(p: Obj): string {
  if (p.example !== undefined) return scalar(p.example);
  if (isObj(p.examples)) {
    const first = Object.values(p.examples).find(isObj);
    if (first && first.value !== undefined) return scalar(first.value);
  }
  if (isObj(p.schema)) {
    const s = p.schema;
    if (s.example !== undefined || s.default !== undefined || Array.isArray(s.enum)) return scalar(sampleFromSchema(s));
  }
  return "";
}

/** Server URL with `{variables}` replaced by their defaults. */
export function serverUrl(server: Obj, specUrl?: string): string {
  let url = str(server.url) || "/";
  if (isObj(server.variables)) {
    for (const [name, v] of Object.entries(server.variables)) {
      if (isObj(v)) url = url.replaceAll(`{${name}}`, scalar(v.default));
    }
  }
  if (specUrl && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      url = new URL(url, specUrl).toString();
    } catch {
      /* keep relative */
    }
  }
  return url.replace(/\/+$/, "");
}

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

/** Picks the request content type to use, in order of preference. */
function pickMediaType(content: Obj): string | undefined {
  const types = Object.keys(content);
  return (
    types.find((t) => JSON_TYPE.test(t)) ??
    types.find((t) => t.startsWith("application/x-www-form-urlencoded")) ??
    types.find((t) => t.startsWith("multipart/form-data")) ??
    types.find((t) => /xml/i.test(t)) ??
    types.find((t) => t.startsWith("text/")) ??
    types[0]
  );
}

/** Reason phrases for the status codes specs use most. */
const REASONS: Record<string, string> = {
  "200": "OK",
  "201": "Created",
  "202": "Accepted",
  "204": "No Content",
  "301": "Moved Permanently",
  "302": "Found",
  "304": "Not Modified",
  "400": "Bad Request",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "Not Found",
  "405": "Method Not Allowed",
  "409": "Conflict",
  "410": "Gone",
  "412": "Precondition Failed",
  "415": "Unsupported Media Type",
  "422": "Unprocessable Content",
  "429": "Too Many Requests",
  "500": "Internal Server Error",
  "502": "Bad Gateway",
  "503": "Service Unavailable",
};

/** The reason phrase for a status code, if it's a common one. */
export const reasonPhrase = (code: string): string => REASONS[code] ?? "";

/** The name an unnamed response example gets, such as "404 Not Found". */
export function responseExampleName(code: string, description: string): string {
  return `${code} ${REASONS[code] ?? description.split("\n")[0].slice(0, 60)}`.trim();
}

/** Picks the response content type to read examples from. */
function pickResponseMedia(content: Obj): string | undefined {
  const types = Object.keys(content);
  return types.find((t) => JSON_TYPE.test(t)) ?? types.find((t) => /xml/i.test(t)) ?? types.find((t) => t.startsWith("text/")) ?? types[0];
}

function responseBodyFor(media: string, value: unknown): Body {
  if (JSON_TYPE.test(media)) {
    if (typeof value === "string") {
      try {
        JSON.parse(value);
        return { type: "json", text: value };
      } catch {
        return { type: "json", text: JSON.stringify(value) };
      }
    }
    return { type: "json", text: JSON.stringify(value, null, 2) };
  }
  if (/xml/i.test(media)) return { type: "xml", text: scalar(value) };
  return { type: "text", text: scalar(value) };
}

/**
 * Response examples of an operation, one per example value given in the
 * spec (explicit examples only; none are generated from schemas). A request
 * body example with the same name supplies the example's request body.
 */
function responseExamples(op: Obj, bodyExamples: RequestExample[], body: Body, notes: Set<string>): RequestExample[] {
  const out: RequestExample[] = [];
  for (const [code, resp] of Object.entries(isObj(op.responses) ? op.responses : {})) {
    if (!isObj(resp) || !isObj(resp.content)) continue;
    const media = pickResponseMedia(resp.content);
    if (!media) continue;
    const m = isObj(resp.content[media]) ? (resp.content[media] as Obj) : {};
    const values: { name: string | null; summary: string; value: unknown }[] = [];
    if (isObj(m.examples)) {
      for (const [name, ex] of Object.entries(m.examples)) {
        if (!isObj(ex)) continue;
        if (ex.value === undefined) {
          if (ex.externalValue) notes.add("Examples with externalValue aren't fetched.");
          continue;
        }
        values.push({ name, summary: str(ex.summary), value: ex.value });
      }
    } else if (m.example !== undefined) {
      values.push({ name: null, summary: "", value: m.example });
    }
    if (!values.length) continue;
    if (!/^[1-5]\d\d$/.test(code)) {
      notes.add(`Examples of "${code}" responses aren't imported (examples need a specific status code).`);
      continue;
    }
    for (const v of values) {
      const paired = v.name !== null ? bodyExamples.find((b) => b.name === v.name) : undefined;
      out.push({
        name: v.name ?? responseExampleName(code, str(resp.description)),
        summary: v.summary || paired?.summary || str(resp.description),
        body: paired?.body ?? body,
        response: {
          status: Number(code),
          statusText: REASONS[code] ?? "",
          headers: [{ key: "Content-Type", value: media }],
          body: responseBodyFor(media, v.value),
        },
      });
    }
  }
  return out;
}

function jsonText(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

function bodyFor(media: string, mediaObj: Obj, value: unknown): Body {
  if (JSON_TYPE.test(media)) return { type: "json", text: value === undefined ? "" : jsonText(value) };
  if (/xml/i.test(media)) return { type: "xml", text: typeof value === "string" ? value : "" };
  if (media.startsWith("text/")) return { type: "text", text: value === undefined ? "" : scalar(value) };
  const schema = isObj(mediaObj.schema) ? mediaObj.schema : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const props = isObj(schema.properties) ? schema.properties : {};
  const sample = isObj(value) ? value : (sampleFromSchema(schema, { mode: "request" }) as Obj | null) ?? {};
  if (media.startsWith("application/x-www-form-urlencoded")) {
    return {
      type: "formUrlEncoded",
      fields: Object.keys(props).map((k) => ({ key: k, value: scalar(sample[k]), ...(required.has(k) ? {} : { enabled: false }) })),
    };
  }
  if (media.startsWith("multipart/")) {
    const fields: MultipartField[] = Object.entries(props).map(([k, p]) => {
      const isFile = isObj(p) && (p.format === "binary" || p.contentEncoding !== undefined || p.contentMediaType !== undefined);
      return isFile
        ? { key: k, value: "", type: "file", ...(required.has(k) ? {} : { enabled: false }) }
        : { key: k, value: scalar(sample[k]), ...(required.has(k) ? {} : { enabled: false }) };
    });
    return { type: "multipart", fields };
  }
  return { type: "binary", file: null };
}

function mapScheme(name: string, scheme: Obj | undefined, scopes: string[], notes: Set<string>): Auth | null {
  if (!scheme) {
    notes.add(`Security scheme "${name}" is referenced but not defined.`);
    return null;
  }
  const type = str(scheme.type);
  if (type === "http") {
    const s = str(scheme.scheme).toLowerCase();
    if (s === "basic") return { type: "basic", username: "{{username}}", password: "{{password}}" };
    if (s === "bearer") return { type: "bearer", token: "{{token}}" };
    notes.add(`HTTP auth scheme "${s}" (${name}) isn't supported; configure auth manually.`);
    return null;
  }
  if (type === "apiKey") {
    const location = str(scheme.in);
    if (location === "header" || location === "query") {
      return { type: "apiKey", key: str(scheme.name), value: `{{${varName(name)}}}`, in: location };
    }
    notes.add(`API key in a cookie (${name}) isn't supported; add a Cookie header manually.`);
    return null;
  }
  if (type === "oauth2" && isObj(scheme.flows)) {
    const flows = scheme.flows;
    const pick = (flow: Obj, grant: OAuth2Config["grantType"]): Auth => ({
      type: "oauth2",
      grantType: grant,
      authUrl: str(flow.authorizationUrl),
      tokenUrl: str(flow.tokenUrl),
      clientId: "{{client_id}}",
      clientSecret: grant === "clientCredentials" ? "{{client_secret}}" : "",
      scope: (scopes.length ? scopes : Object.keys(isObj(flow.scopes) ? flow.scopes : {})).join(" "),
      usePkce: true,
    });
    if (isObj(flows.authorizationCode)) return pick(flows.authorizationCode, "authorizationCode");
    if (isObj(flows.clientCredentials)) return pick(flows.clientCredentials, "clientCredentials");
    notes.add(`OAuth 2.0 implicit and password flows (${name}) aren't supported; use authorization code or client credentials.`);
    return null;
  }
  if (type === "openIdConnect") {
    notes.add(`OpenID Connect discovery (${name}) isn't supported; configure OAuth 2.0 with the provider's URLs.`);
    return null;
  }
  notes.add(`Security scheme "${name}" of type "${type}" isn't supported.`);
  return null;
}

/** Auth for a security requirement list. undefined = not specified. */
function authFor(security: unknown, schemes: Obj, notes: Set<string>): Auth | undefined {
  if (!Array.isArray(security)) return undefined;
  if (security.length === 0) return { type: "none" };
  const first = security.find(isObj);
  if (!first || Object.keys(first).length === 0) return { type: "none" }; // `{}` = auth optional
  if (security.length > 1) notes.add("Some operations accept alternative auth schemes; the first one was used.");
  const entries = Object.entries(first);
  if (entries.length > 1) notes.add("Some operations require several auth schemes together; only the first was configured.");
  const [name, scopes] = entries[0];
  const scheme = isObj(schemes[name]) ? (schemes[name] as Obj) : undefined;
  return mapScheme(name, scheme, Array.isArray(scopes) ? scopes.map(String) : [], notes) ?? undefined;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function convert(doc: Obj, options: ConvertOptions): ConvertResult {
  const notes = new Set<string>();
  const info = isObj(doc.info) ? doc.info : {};
  const title = str(info.title) || "Imported API";
  const components = isObj(doc.components) ? doc.components : {};
  const schemes = isObj(components.securitySchemes) ? components.securitySchemes : {};
  const servers = (Array.isArray(doc.servers) ? doc.servers : []).filter(isObj);
  const serverUrls = servers.map((s) => serverUrl(s, options.specUrl));
  if (serverUrls.some((u) => u.startsWith("/"))) {
    notes.add("A server URL is relative; set baseUrl to the full address in an environment or the collection.");
  }
  if (isObj(doc.webhooks) && Object.keys(doc.webhooks).length) notes.add("Webhooks aren't imported (they describe calls your API makes, not requests you send).");

  const collectionAuth = authFor(doc.security, schemes, notes) ?? { type: "inherit" };
  const tagDescriptions = new Map<string, string>();
  for (const t of Array.isArray(doc.tags) ? doc.tags : []) {
    if (isObj(t)) tagDescriptions.set(str(t.name), str(t.description));
  }

  const folders = new Map<string, PlanRequest[]>();
  for (const name of tagDescriptions.keys()) folders.set(name, []);
  const untagged: PlanRequest[] = [];
  let operations = 0;

  for (const [path, item] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    if (!isObj(item)) continue;
    const pathParams = (Array.isArray(item.parameters) ? item.parameters : []).filter(isObj);
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      operations++;
      const opParams = (Array.isArray(op.parameters) ? op.parameters : []).filter(isObj);
      // Operation parameters override path-level ones with the same name and location.
      const params = [
        ...pathParams.filter((p) => !opParams.some((o) => o.name === p.name && o.in === p.in)),
        ...opParams,
      ];

      const variables: Variable[] = [];
      const query: string[] = [];
      const optionalQuery: string[] = [];
      const headers: KeyValue[] = [];
      for (const p of params) {
        const name = str(p.name);
        switch (p.in) {
          case "path":
            variables.push({ name, value: paramExample(p) });
            break;
          case "query":
            if (p.required) query.push(`${encodeURIComponent(name)}=${encodeURIComponent(paramExample(p))}`);
            else optionalQuery.push(name);
            break;
          case "header":
            if (!IGNORED_HEADERS.has(name.toLowerCase())) {
              headers.push({ key: name, value: paramExample(p), ...(p.required ? {} : { enabled: false }) });
            }
            break;
          case "cookie":
            notes.add("Cookie parameters aren't imported; add a Cookie header where needed.");
            break;
        }
      }
      const url = `{{baseUrl}}${path.replace(/\{([^}]+)\}/g, "{{$1}}")}${query.length ? `?${query.join("&")}` : ""}`;

      let body: Body = { type: "none" };
      const bodyExamples: RequestExample[] = [];
      const reqBody = isObj(op.requestBody) ? op.requestBody : undefined;
      if (reqBody && isObj(reqBody.content)) {
        const content = reqBody.content;
        const media = pickMediaType(content);
        if (media) {
          const mediaObj = isObj(content[media]) ? (content[media] as Obj) : {};
          if (Object.keys(content).length > 1) notes.add("Some request bodies offer several content types; the first supported one was used.");
          if (isObj(mediaObj.examples)) {
            for (const [exName, ex] of Object.entries(mediaObj.examples)) {
              if (!isObj(ex)) continue;
              if (ex.value === undefined) {
                if (ex.externalValue) notes.add("Examples with externalValue aren't fetched.");
                continue;
              }
              bodyExamples.push({ name: exName, summary: str(ex.summary), body: bodyFor(media, mediaObj, ex.value) });
            }
          }
          const single = mediaObj.example !== undefined ? mediaObj.example : undefined;
          if (bodyExamples.length) body = bodyExamples[0].body;
          else if (single !== undefined) body = bodyFor(media, mediaObj, single);
          else body = bodyFor(media, mediaObj, JSON_TYPE.test(media) ? sampleFromSchema(mediaObj.schema, { mode: "request" }) : undefined);
          const defaultType = body.type === "json" ? "application/json" : body.type === "xml" ? "application/xml" : null;
          if ((body.type === "json" || body.type === "xml") && media.split(";")[0] !== defaultType) {
            headers.push({ key: "Content-Type", value: media });
          }
          if (body.type === "text" && !media.startsWith("text/plain")) headers.push({ key: "Content-Type", value: media });
        }
      }

      // Body examples become request examples when there's a choice (one is
      // just the body); response examples pair with them by name.
      const withResponses = responseExamples(op, bodyExamples, body, notes);
      const examples: RequestExample[] = [];
      for (const ex of [
        ...(bodyExamples.length > 1 ? bodyExamples.filter((b) => !withResponses.some((r) => r.name === b.name)) : []),
        ...withResponses,
      ]) {
        examples.push({ ...ex, name: uniqueName(ex.name, examples.map((e) => e.name)) });
      }

      if (isObj(op.callbacks) && Object.keys(op.callbacks).length) notes.add("Callbacks aren't imported.");
      const opAuth = authFor(op.security, schemes, notes);
      const auth: Auth = opAuth === undefined || same(opAuth, collectionAuth) ? { type: "inherit" } : opAuth;

      const lines: string[] = [];
      if (op.deprecated) lines.push("**Deprecated.**");
      if (str(op.summary) && str(op.description)) lines.push(str(op.summary));
      if (str(op.description)) lines.push(str(op.description));
      if (optionalQuery.length) lines.push(`Optional query parameters: ${optionalQuery.map((q) => `\`${q}\``).join(", ")}.`);
      const responses = isObj(op.responses) ? op.responses : {};
      const respLines = Object.entries(responses).map(([code, r]) => `- \`${code}\`${isObj(r) && str(r.description) ? ` ${str(r.description)}` : ""}`);
      if (respLines.length) lines.push(`Responses:\n${respLines.join("\n")}`);
      if (str(op.operationId)) lines.push(`Operation ID: \`${str(op.operationId)}\``);

      const request: PlanRequest = {
        // Without a summary or ID, the path (the tree shows the method beside it).
        name: (str(op.summary) || str(op.operationId) || path).slice(0, 120),
        description: lines.join("\n\n"),
        method: method.toUpperCase(),
        url,
        headers,
        body,
        auth,
        variables,
        examples,
        openapi: { ...(str(op.operationId) ? { operationId: str(op.operationId) } : {}), method, path },
      };
      const tag = Array.isArray(op.tags) && op.tags.length ? String(op.tags[0]) : null;
      if (tag) {
        if (!folders.has(tag)) folders.set(tag, []);
        folders.get(tag)!.push(request);
      } else {
        untagged.push(request);
      }
    }
  }

  const environments =
    options.environmentsFromServers && serverUrls.length
      ? servers.map((s, i) => {
          let name = str(s.description);
          if (!name) {
            try {
              name = new URL(serverUrls[i]).host;
            } catch {
              name = serverUrls[i];
            }
          }
          return { name: name || `Server ${i + 1}`, variables: [{ name: "baseUrl", value: serverUrls[i] }] };
        })
      : [];

  const plan: ImportPlan = {
    name: options.collectionName?.trim() || title,
    description: str(info.description),
    auth: collectionAuth,
    variables: [{ name: "baseUrl", value: serverUrls[0] ?? "" }],
    folders: [...folders.entries()]
      .filter(([, requests]) => requests.length)
      .map(([name, requests]) => ({ name, description: tagDescriptions.get(name) ?? "", requests })),
    requests: untagged,
    environments,
    openapi: { title, version: str(info.version), specVersion: str(doc.openapi) },
    specCopy: null,
  };
  return {
    plan,
    summary: { title, version: str(info.version), operations, tags: plan.folders.map((f) => f.name), servers: serverUrls },
    notes: [...notes],
  };
}
