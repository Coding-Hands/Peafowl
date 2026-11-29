// Specification comparison and request merging (plan §7.5).
//
// diffSpecs compares two dereferenced OpenAPI documents operation by
// operation. mergeRequest updates a request the app generated from the old
// spec so it matches the new spec, field by field: a field the user hasn't
// changed (it still equals what the old spec generated) takes the new value;
// a field the user edited is kept and reported as a conflict. Scripts and
// settings are never touched.

import type { KeyValue, RequestDoc, RequestExample, Variable } from "../lib/types";
import { normalizeExample } from "../lib/examples";
import type { PlanRequest } from "./convert";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/**
 * Stable text for a value, tolerating the cycles a dereferenced recursive
 * schema contains. Object keys are sorted.
 */
export function fingerprint(value: unknown, depth = 0, seen: unknown[] = []): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (seen.includes(value)) return '"[circular]"';
  if (depth > 40) return '"[deep]"';
  const next = [...seen, value];
  if (Array.isArray(value)) return `[${value.map((v) => fingerprint(v, depth + 1, next)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${fingerprint((value as Obj)[k], depth + 1, next)}`).join(",")}}`;
}

const same = (a: unknown, b: unknown) => fingerprint(a) === fingerprint(b);

export interface OpRef {
  method: string;
  path: string;
  operationId?: string;
  summary: string;
  /** First tag (the folder requests are generated into). */
  tag: string | null;
}

interface Op extends OpRef {
  op: Obj;
  params: Obj[];
}

export interface OpChange {
  old: OpRef;
  new: OpRef;
  changes: string[];
}

export interface SpecDiff {
  added: OpRef[];
  removed: OpRef[];
  changed: OpChange[];
  unchanged: number;
  /** Document-level changes (version, servers, security schemes). */
  general: string[];
}

function listOps(doc: Obj): Op[] {
  const out: Op[] = [];
  for (const [path, item] of Object.entries(isObj(doc.paths) ? doc.paths : {})) {
    if (!isObj(item)) continue;
    const pathParams = (Array.isArray(item.parameters) ? item.parameters : []).filter(isObj);
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const opParams = (Array.isArray(op.parameters) ? op.parameters : []).filter(isObj);
      out.push({
        method,
        path,
        ...(str(op.operationId) ? { operationId: str(op.operationId) } : {}),
        summary: str(op.summary) || str(op.operationId) || `${method.toUpperCase()} ${path}`,
        tag: Array.isArray(op.tags) && op.tags.length ? String(op.tags[0]) : null,
        op,
        params: [...pathParams.filter((p) => !opParams.some((o) => o.name === p.name && o.in === p.in)), ...opParams],
      });
    }
  }
  return out;
}

const ref = ({ method, path, operationId, summary, tag }: Op): OpRef => ({ method, path, ...(operationId ? { operationId } : {}), summary, tag });

/** Matches operations: by operationId when both have one, else by method and path. */
export function matchOps<A extends { method: string; path: string; operationId?: string }, B extends { method: string; path: string; operationId?: string }>(
  a: A[],
  b: B[],
): { pairs: [A, B][]; onlyA: A[]; onlyB: B[] } {
  const pairs: [A, B][] = [];
  const restA = [...a];
  const restB = [...b];
  const take = (pred: (x: A, y: B) => boolean) => {
    for (let i = restA.length - 1; i >= 0; i--) {
      const j = restB.findIndex((y) => pred(restA[i], y));
      if (j !== -1) {
        pairs.push([restA[i], restB[j]]);
        restA.splice(i, 1);
        restB.splice(j, 1);
      }
    }
  };
  take((x, y) => !!x.operationId && x.operationId === y.operationId);
  take((x, y) => x.method.toLowerCase() === y.method.toLowerCase() && x.path === y.path);
  return { pairs, onlyA: restA, onlyB: restB };
}

const paramId = (p: Obj) => `${str(p.in)} parameter \`${str(p.name)}\``;

function opChanges(a: Op, b: Op): string[] {
  const c: string[] = [];
  if (a.method !== b.method) c.push(`Method changed: ${a.method.toUpperCase()} → ${b.method.toUpperCase()}`);
  if (a.path !== b.path) c.push(`Path changed: ${a.path} → ${b.path}`);
  if (a.summary !== b.summary) c.push(`Summary changed: “${a.summary}” → “${b.summary}”`);
  if (str(a.op.description) !== str(b.op.description)) c.push("Description changed");
  if (!a.op.deprecated && b.op.deprecated) c.push("Now deprecated");
  if (a.op.deprecated && !b.op.deprecated) c.push("No longer deprecated");

  const key = (p: Obj) => `${str(p.in)}:${str(p.name)}`;
  const oldParams = new Map(a.params.map((p) => [key(p), p]));
  const newParams = new Map(b.params.map((p) => [key(p), p]));
  for (const [k, p] of newParams) {
    const o = oldParams.get(k);
    if (!o) c.push(`New ${paramId(p)}${p.required ? " (required)" : ""}`);
    else {
      if (!!o.required !== !!p.required) c.push(`${paramId(p)} is now ${p.required ? "required" : "optional"}`);
      if (!same(o.schema, p.schema)) c.push(`${paramId(p)}: schema changed`);
    }
  }
  for (const [k, p] of oldParams) if (!newParams.has(k)) c.push(`Removed ${paramId(p)}`);

  const ob = isObj(a.op.requestBody) ? a.op.requestBody : null;
  const nb = isObj(b.op.requestBody) ? b.op.requestBody : null;
  if (!ob && nb) c.push("New request body");
  else if (ob && !nb) c.push("Request body removed");
  else if (ob && nb) {
    if (!!ob.required !== !!nb.required) c.push(`Request body is now ${nb.required ? "required" : "optional"}`);
    const oc = isObj(ob.content) ? ob.content : {};
    const nc = isObj(nb.content) ? nb.content : {};
    for (const t of Object.keys(nc)) {
      if (!(t in oc)) c.push(`Request body: new content type ${t}`);
      else {
        const om = isObj(oc[t]) ? (oc[t] as Obj) : {};
        const nm = isObj(nc[t]) ? (nc[t] as Obj) : {};
        if (!same(om.schema, nm.schema)) c.push(`Request body (${t}): schema changed`);
        if (!same([om.example, om.examples], [nm.example, nm.examples])) c.push(`Request body (${t}): examples changed`);
      }
    }
    for (const t of Object.keys(oc)) if (!(t in nc)) c.push(`Request body: content type ${t} removed`);
  }

  if (!same(a.op.security, b.op.security)) c.push("Security requirements changed");

  const or = isObj(a.op.responses) ? a.op.responses : {};
  const nr = isObj(b.op.responses) ? b.op.responses : {};
  for (const code of Object.keys(nr)) {
    if (!(code in or)) c.push(`New response ${code}`);
    else if (!same(or[code], nr[code])) c.push(`Response ${code} changed`);
  }
  for (const code of Object.keys(or)) if (!(code in nr)) c.push(`Response ${code} removed`);
  return c;
}

export function diffSpecs(oldDoc: Obj, newDoc: Obj): SpecDiff {
  const { pairs, onlyA, onlyB } = matchOps(listOps(oldDoc), listOps(newDoc));
  const changed: OpChange[] = [];
  let unchanged = 0;
  for (const [a, b] of pairs) {
    const changes = opChanges(a, b);
    if (changes.length) changed.push({ old: ref(a), new: ref(b), changes });
    else unchanged++;
  }
  const general: string[] = [];
  const oi = isObj(oldDoc.info) ? oldDoc.info : {};
  const ni = isObj(newDoc.info) ? newDoc.info : {};
  if (str(oi.version) !== str(ni.version)) general.push(`API version: ${str(oi.version) || "none"} → ${str(ni.version) || "none"}`);
  if (!same(oldDoc.servers, newDoc.servers)) general.push("Servers changed");
  const os = isObj(oldDoc.components) && isObj(oldDoc.components.securitySchemes) ? oldDoc.components.securitySchemes : {};
  const ns = isObj(newDoc.components) && isObj(newDoc.components.securitySchemes) ? newDoc.components.securitySchemes : {};
  if (!same(os, ns)) general.push("Security schemes changed");
  if (!same(oldDoc.security, newDoc.security)) general.push("Default security requirements changed");
  const order = (x: OpRef) => `${x.path} ${x.method}`;
  return {
    added: onlyB.map(ref).sort((x, y) => order(x).localeCompare(order(y))),
    removed: onlyA.map(ref).sort((x, y) => order(x).localeCompare(order(y))),
    changed: changed.sort((x, y) => order(x.new).localeCompare(order(y.new))),
    unchanged,
    general,
  };
}

// --- Merging -------------------------------------------------------------------------------

export interface MergeResult {
  doc: RequestDoc;
  /** Whether anything changed. */
  changed: boolean;
  /** Fields kept because the user had edited them. */
  conflicts: string[];
}

function mergeList<T>(
  current: T[],
  oldGen: T[],
  newGen: T[],
  key: (x: T) => string,
  label: string,
  conflicts: string[],
): T[] {
  const k = (x: T) => key(x).toLowerCase();
  const oldMap = new Map(oldGen.map((x) => [k(x), x]));
  const newMap = new Map(newGen.map((x) => [k(x), x]));
  const out: T[] = [];
  for (const item of current) {
    const id = k(item);
    const o = oldMap.get(id);
    const n = newMap.get(id);
    if (o && !n) {
      // Removed by the spec: drop it unless the user changed it.
      if (same(item, o)) continue;
      conflicts.push(`${label} \`${key(item)}\`: kept your edited value; the spec no longer has it`);
      out.push(item);
    } else if (o && n && !same(o, n)) {
      if (same(item, o)) out.push(n);
      else {
        conflicts.push(`${label} \`${key(item)}\`: kept your edited value`);
        out.push(item);
      }
    } else out.push(item);
  }
  const have = new Set(current.map(k));
  for (const n of newGen) if (!oldMap.has(k(n)) && !have.has(k(n))) out.push(n);
  return out;
}

/** Updates a generated request for a new spec, keeping the user's edits. */
export function mergeRequest(current: RequestDoc, oldGen: PlanRequest, newGen: PlanRequest): MergeResult {
  const conflicts: string[] = [];
  const doc: RequestDoc = { ...current };
  const field = <K extends "method" | "url" | "description" | "body" | "auth">(name: K, label: string) => {
    const cur = current[name];
    const o = oldGen[name];
    const n = newGen[name];
    if (same(o, n)) return;
    if (same(cur, o)) (doc as Record<K, unknown>)[name] = n;
    else conflicts.push(`${label}: kept your edits (the spec changed it too)`);
  };
  field("method", "Method");
  field("url", "URL");
  field("body", "Body");
  field("auth", "Auth");
  // Examples merge one by one (by name), so ones the user added are kept.
  const examples = (list: RequestExample[]) => list.map(normalizeExample);
  const mergedExamples = mergeList<RequestExample>(examples(current.examples), examples(oldGen.examples), examples(newGen.examples), (e) => e.name, "Example", conflicts);
  if (!same(mergedExamples, examples(current.examples))) doc.examples = mergedExamples;
  field("description", "Description");
  doc.headers = mergeList<KeyValue>(current.headers, oldGen.headers, newGen.headers, (h) => h.key, "Header", conflicts);
  doc.variables = mergeList<Variable>(current.variables, oldGen.variables, newGen.variables, (v) => v.name, "Variable", conflicts);
  return { doc, changed: !same(doc, current), conflicts };
}
