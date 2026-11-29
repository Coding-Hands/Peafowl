import { describe, expect, it } from "vitest";
import { emptyRequest } from "./http";
import { exampleRequest, followsRequest, responseBody, uniqueName } from "./examples";
import type { HttpResponse } from "./types";

const response = (contentType: string | null, body: HttpResponse["body"]): HttpResponse => ({
  responseId: "r",
  status: 200,
  statusText: "OK",
  httpVersion: "HTTP/1.1",
  headers: [],
  contentType,
  body,
  size: 0,
  timing: { ttfbMs: 0, totalMs: 0 },
  url: "",
  redirected: false,
  requestUrl: "",
  streamed: false,
});

describe("examples", () => {
  it("makes names unique", () => {
    expect(uniqueName("OK", [])).toBe("OK");
    expect(uniqueName(" OK ", ["OK", "OK 2"])).toBe("OK 3");
    expect(uniqueName("  ", [])).toBe("Example");
  });

  it("keeps response bodies as text, pretty-printing JSON and dropping binary", () => {
    expect(responseBody(response("application/json", { kind: "text", text: '{"a":1}' }))).toEqual({ type: "json", text: '{\n  "a": 1\n}' });
    expect(responseBody(response("application/xml", { kind: "text", text: "<a/>" }))).toEqual({ type: "xml", text: "<a/>" });
    expect(responseBody(response("text/html", { kind: "text", text: "<p>" }))).toEqual({ type: "text", text: "<p>" });
    expect(responseBody(response("image/png", { kind: "binary" }))).toEqual({ type: "none" });
  });

  it("fills in what a body-only example leaves to the request", () => {
    const doc = { ...emptyRequest(), method: "POST", url: "https://x", headers: [{ key: "A", value: "1" }] };
    const ex = { name: "e", summary: "", body: { type: "text" as const, text: "hi" } };
    expect(followsRequest(ex)).toBe(true);
    expect(exampleRequest(doc, ex)).toEqual({ method: "POST", url: "https://x", headers: doc.headers, body: ex.body });
    expect(exampleRequest(doc, { ...ex, method: "PUT", url: "u", headers: [] })).toMatchObject({ method: "PUT", url: "u", headers: [] });
  });
});
