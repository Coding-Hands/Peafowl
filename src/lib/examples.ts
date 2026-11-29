// Saved examples of a request: building them from a response or the request,
// and applying one back to the request.

import { formatJson, languageFor } from "./http";
import type { Body, ExampleResponse, HttpResponse, KeyValue, RequestDoc, RequestExample } from "./types";

/** `base`, or `base 2`, `base 3`… so it differs from every name in `taken`. */
export function uniqueName(base: string, taken: string[]): string {
  const name = base.trim() || "Example";
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name} ${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/** The default name for an example of `response`, such as "201 Created". */
export function responseExampleName(response: Pick<HttpResponse, "status" | "statusText">): string {
  return `${response.status} ${response.statusText}`.trim();
}

/** A response body as an example body: JSON pretty-printed, binary dropped. */
export function responseBody(response: HttpResponse): Body {
  if (response.body.kind !== "text") return { type: "none" };
  const body = bodyFromText(response.body.text, response.contentType);
  return body.type === "json" ? { type: "json", text: formatJson(body.text) ?? body.text } : body;
}

/**
 * Response text as an example body: JSON, XML or plain text, from a
 * language hint (such as Postman's "json", "xml" or "html") or else the
 * content type and the text itself. Empty text is no body.
 */
export function bodyFromText(text: string, contentType: string | null, language?: string): Body {
  if (!text) return { type: "none" };
  const hint = (language ?? "").toLowerCase();
  const lang = hint === "json" || hint === "xml" ? hint : hint ? "text" : languageFor(contentType, text);
  if (lang === "json") return { type: "json", text };
  if (lang === "xml") return { type: "xml", text };
  return { type: "text", text };
}

/** The text of an example's response body (empty for none or a non-text body). */
export function bodyText(body: Body): string {
  return body.type === "json" || body.type === "xml" || body.type === "text" ? body.text : "";
}

/** The Content-Type for a response body, from its headers or else its type. */
export function responseContentType(response: ExampleResponse): string | null {
  const header = response.headers.find((h) => h.enabled !== false && h.key.toLowerCase() === "content-type");
  if (header?.value.trim()) return header.value.trim();
  switch (response.body.type) {
    case "json":
      return "application/json";
    case "xml":
      return "application/xml";
    case "text":
      return "text/plain";
    default:
      return null;
  }
}

/**
 * The example with every optional field spelled out, so examples read from
 * a file (where absent fields are null) compare equal to generated ones.
 */
export function normalizeExample(ex: RequestExample): Required<RequestExample> {
  return {
    name: ex.name,
    summary: ex.summary ?? "",
    method: ex.method ?? null,
    url: ex.url ?? null,
    headers: ex.headers ?? null,
    body: ex.body,
    response: ex.response ?? null,
  };
}

/** The request as it is now, plus the response it got. */
export function exampleFromResponse(doc: RequestDoc, response: HttpResponse, name: string): RequestExample {
  return {
    name,
    summary: "",
    method: doc.method,
    url: doc.url,
    headers: doc.headers.map((h) => ({ ...h })),
    body: doc.body,
    response: {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers.map((h): KeyValue => ({ key: h.name, value: h.value })),
      body: responseBody(response),
    },
  };
}

/** A new example from the request as it is now, with an empty 200 response to fill in. */
export function exampleFromRequest(doc: RequestDoc, name: string): RequestExample {
  return {
    name,
    summary: "",
    method: doc.method,
    url: doc.url,
    headers: doc.headers.map((h) => ({ ...h })),
    body: doc.body,
    response: { status: 200, statusText: "OK", headers: [], body: { type: "none" } },
  };
}

/** The example's request, with anything it doesn't store taken from the request. */
export function exampleRequest(doc: RequestDoc, ex: RequestExample): Pick<RequestDoc, "method" | "url" | "headers" | "body"> {
  return {
    method: ex.method ?? doc.method,
    url: ex.url ?? doc.url,
    headers: ex.headers ?? doc.headers,
    body: ex.body,
  };
}

/** True if the example leaves its method, URL or headers to the request. */
export function followsRequest(ex: RequestExample): boolean {
  return ex.method == null || ex.url == null || ex.headers == null;
}
