// Example values generated from JSON Schemas (OpenAPI 3.0 and 3.1), used
// when a spec gives no example for a request body or parameter.

type Schema = Record<string, unknown>;

const MAX_DEPTH = 6;

const isObject = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** The first non-null type, handling 3.1 type arrays (`["string", "null"]`). */
function typeOf(schema: Schema): string | undefined {
  const t = schema.type;
  if (Array.isArray(t)) return t.find((x) => x !== "null") as string | undefined;
  if (typeof t === "string") return t;
  if (isObject(schema.properties) || schema.additionalProperties !== undefined) return "object";
  if (schema.items !== undefined) return "array";
  return undefined;
}

function formatSample(format: unknown): string {
  switch (format) {
    case "date-time":
      return "2024-01-01T12:00:00Z";
    case "date":
      return "2024-01-01";
    case "time":
      return "12:00:00";
    case "email":
      return "user@example.com";
    case "uuid":
      return "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    case "uri":
    case "url":
      return "https://example.com";
    case "hostname":
      return "example.com";
    case "ipv4":
      return "192.0.2.1";
    case "ipv6":
      return "2001:db8::1";
    case "byte":
      return "U3dhZ2dlcg==";
    case "password":
      return "";
    default:
      return "string";
  }
}

/** Merges `allOf` parts into one schema (properties and required are combined). */
function mergeAllOf(schema: Schema): Schema {
  const parts = (schema.allOf as unknown[]).filter(isObject);
  const merged: Schema = { ...schema };
  delete merged.allOf;
  const properties: Schema = { ...(isObject(schema.properties) ? schema.properties : {}) };
  const required = new Set<string>(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  for (const part of parts) {
    const p = Array.isArray(part.allOf) ? mergeAllOf(part) : part;
    for (const [k, v] of Object.entries(p)) {
      if (k === "properties" && isObject(v)) Object.assign(properties, v);
      else if (k === "required" && Array.isArray(v)) v.forEach((r) => required.add(String(r)));
      else if (merged[k] === undefined) merged[k] = v;
    }
  }
  if (Object.keys(properties).length) merged.properties = properties;
  if (required.size) merged.required = [...required];
  return merged;
}

export interface SampleOptions {
  /** Request bodies skip readOnly properties; responses skip writeOnly ones. */
  mode?: "request" | "response";
}

/** Generates an example value for a schema. Safe for circular schemas. */
export function sampleFromSchema(schema: unknown, options: SampleOptions = {}, depth = 0, seen: object[] = []): unknown {
  if (!isObject(schema)) return null;
  if (depth > MAX_DEPTH || seen.includes(schema)) return null;
  const path = [...seen, schema];

  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum.find((e) => e !== null) ?? schema.enum[0];

  if (Array.isArray(schema.allOf)) return sampleFromSchema(mergeAllOf(schema), options, depth, seen);
  for (const key of ["oneOf", "anyOf"] as const) {
    const alternatives = schema[key];
    if (Array.isArray(alternatives)) {
      const first = alternatives.find((o) => isObject(o) && typeOf(o) !== "null");
      if (first) return sampleFromSchema({ ...schema, [key]: undefined, ...(first as Schema) }, options, depth + 1, path);
    }
  }

  switch (typeOf(schema)) {
    case "object": {
      const out: Record<string, unknown> = {};
      const props = isObject(schema.properties) ? schema.properties : {};
      for (const [name, prop] of Object.entries(props)) {
        if (!isObject(prop)) continue;
        if (options.mode === "request" && prop.readOnly === true) continue;
        if (options.mode === "response" && prop.writeOnly === true) continue;
        const value = sampleFromSchema(prop, options, depth + 1, path);
        if (value !== null || prop.nullable === true) out[name] = value;
      }
      if (!Object.keys(out).length && isObject(schema.additionalProperties)) {
        out.key = sampleFromSchema(schema.additionalProperties, options, depth + 1, path);
      }
      return out;
    }
    case "array": {
      const item = sampleFromSchema(schema.items, options, depth + 1, path);
      return item === null ? [] : [item];
    }
    case "string":
      return formatSample(schema.format);
    case "integer":
      return typeof schema.minimum === "number" ? Math.ceil(schema.minimum) : 0;
    case "number":
      return typeof schema.minimum === "number" ? schema.minimum : 0;
    case "boolean":
      return true;
    case "null":
      return null;
    default:
      return null;
  }
}
