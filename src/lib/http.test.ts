import { describe, expect, it } from "vitest";
import {
  applyParamRows,
  changeBodyType,
  emptyRequest,
  formatBytes,
  formatJson,
  joinUrl,
  languageFor,
  paramRows,
  parseSetCookie,
  previewResolve,
  remapPath,
  requestScopeVariables,
  splitUrl,
  statusTone,
  tokenizeVariables,
  variablesIn,
} from "./http";
import type { VariableInfo } from "./types";

describe("splitUrl / joinUrl", () => {
  it("round-trips URLs exactly, including variables and encoding", () => {
    for (const url of [
      "{{base_url}}/orders?status=open&tag=a%20b#top",
      "https://x/a?flag&empty=&k=v",
      "https://x/path",
      "",
    ]) {
      expect(joinUrl(splitUrl(url))).toBe(url.replace("empty=&", "empty&"));
    }
  });

  it("parses params without decoding", () => {
    expect(splitUrl("https://x/?q={{term}}&a=1%2B1").params).toEqual([
      { key: "q", value: "{{term}}" },
      { key: "a", value: "1%2B1" },
    ]);
  });

  it("rebuilds after edits and drops empty rows", () => {
    const parts = splitUrl("https://x/a?one=1#frag");
    parts.params = [...parts.params, { key: "two", value: "2" }, { key: "", value: "" }];
    expect(joinUrl(parts)).toBe("https://x/a?one=1&two=2#frag");
    expect(joinUrl({ ...parts, params: [] })).toBe("https://x/a#frag");
  });
});

describe("paramRows / applyParamRows", () => {
  const url = "{{base}}/orders?search=Cash&payment_type[]=100&payment_type[]=101&q={{term}}#top";
  /** Sets row `i`'s checkbox the way the Params table does. */
  const toggle = (r: ReturnType<typeof applyParamRows>, i: number, on: boolean) =>
    applyParamRows(r.url, paramRows(r.url, r.disabledParams).map((p, n) => (n === i ? { ...p, enabled: on ? undefined : false } : p)));
  const start = { url, disabledParams: [] };

  it("takes a disabled parameter out of the URL but keeps its row in place", () => {
    const off = toggle(start, 1, false);
    expect(off).toEqual({
      url: "{{base}}/orders?search=Cash&payment_type[]=101&q={{term}}#top",
      disabledParams: [{ key: "payment_type[]", value: "100", index: 1 }],
    });
    expect(paramRows(off.url, off.disabledParams)).toEqual([
      { key: "search", value: "Cash" },
      { key: "payment_type[]", value: "100", enabled: false },
      { key: "payment_type[]", value: "101" },
      { key: "q", value: "{{term}}" },
    ]);
  });

  it("restores the same URL when enabled again, in any order", () => {
    let r = start as ReturnType<typeof applyParamRows>;
    for (const i of [0, 1, 2, 3]) r = toggle(r, i, false);
    expect(r.url).toBe("{{base}}/orders#top");
    expect(r.disabledParams.map((p) => p.index)).toEqual([0, 1, 2, 3]);
    for (const i of [2, 0, 3, 1]) r = toggle(r, i, true);
    expect(r).toEqual(start);
  });

  it("keeps disabled rows when the URL is edited directly", () => {
    const { disabledParams } = toggle(start, 2, false);
    const keys = (u: string) => paramRows(u, disabledParams).map((p) => `${p.enabled === false ? "~" : ""}${p.key}`);
    expect(keys("/o?a=1&b=2&c=3")).toEqual(["a", "b", "~payment_type[]", "c"]);
    expect(keys("/o?a=1")).toEqual(["a", "~payment_type[]"]);
    expect(keys("/o")).toEqual(["~payment_type[]"]);
  });

  it("drops blank rows before numbering the disabled ones", () => {
    expect(applyParamRows("/o?a=1", [{ key: "", value: "" }, { key: "a", value: "1" }, { key: "b", value: "", enabled: false }])).toEqual({
      url: "/o?a=1",
      disabledParams: [{ key: "b", value: "", index: 1 }],
    });
  });
});

describe("formatJson", () => {
  it("preserves big numbers, decimals and escapes exactly", () => {
    const text = '{"id":12345678901234567890123,"p":0.10000000000000000555,"s":"caf\\u00e9 \\"q\\""}';
    expect(formatJson(text)).toBe(
      '{\n  "id": 12345678901234567890123,\n  "p": 0.10000000000000000555,\n  "s": "caf\\u00e9 \\"q\\""\n}',
    );
  });

  it("handles nesting, empty containers and brackets inside strings", () => {
    expect(formatJson('[ {"a":[], "b":{} , "c":"[x,{y}]"} ]')).toBe(
      '[\n  {\n    "a": [],\n    "b": {},\n    "c": "[x,{y}]"\n  }\n]',
    );
  });

  it("returns null for invalid JSON", () => {
    expect(formatJson("{ nope")).toBeNull();
  });
});

describe("changeBodyType", () => {
  it("keeps text between text-based types", () => {
    expect(changeBodyType({ type: "json", text: "{}" }, "xml")).toEqual({ type: "xml", text: "{}" });
  });

  it("carries fields between form types, dropping files for url-encoded", () => {
    expect(
      changeBodyType(
        {
          type: "multipart",
          fields: [
            { key: "a", value: "1" },
            { key: "f", value: "/x", type: "file" },
          ],
        },
        "formUrlEncoded",
      ),
    ).toEqual({ type: "formUrlEncoded", fields: [{ key: "a", value: "1" }] });
  });
});

describe("variablesIn", () => {
  it("finds variables in enabled parts only", () => {
    const doc = {
      ...emptyRequest(),
      url: "{{base_url}}/x/{{ id }}",
      headers: [
        { key: "Authorization", value: "Bearer {{token}}" },
        { key: "X-Off", value: "{{off}}", enabled: false },
      ],
      body: { type: "json" as const, text: '{"a":"{{base_url}}"}' },
    };
    expect(variablesIn(doc).sort()).toEqual(["base_url", "id", "token"]);
  });
});

describe("languageFor", () => {
  it("uses content type first, then sniffs", () => {
    expect(languageFor("application/problem+json", "")).toBe("json");
    expect(languageFor("text/html; charset=utf-8", "")).toBe("html");
    expect(languageFor("application/atom+xml", "")).toBe("xml");
    expect(languageFor(null, ' {"a":1}')).toBe("json");
    expect(languageFor(null, "<a/>")).toBe("xml");
    expect(languageFor("text/plain", "{}")).toBe("text");
  });
});

describe("parseSetCookie", () => {
  it("parses attributes", () => {
    expect(parseSetCookie("sid=abc=1; Path=/; Domain=example.com; Max-Age=60; Secure; HttpOnly; SameSite=Lax")).toEqual({
      name: "sid",
      value: "abc=1",
      path: "/",
      domain: "example.com",
      maxAge: "60",
      sameSite: "Lax",
      secure: true,
      httpOnly: true,
    });
    expect(parseSetCookie("garbage")).toBeNull();
  });
});

describe("formatting", () => {
  it("formats sizes and status tones", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(50 * 1024 * 1024)).toBe("50 MB");
    expect(statusTone(204)).toBe("success");
    expect(statusTone(302)).toBe("redirect");
    expect(statusTone(404)).toBe("client");
    expect(statusTone(503)).toBe("server");
  });
});

describe("previewResolve", () => {
  it("substitutes known variables once and reports unknown ones", () => {
    const env = { kind: "environment" as const, path: "environments/Dev.json" };
    const vars = [
      { name: "base", value: "https://x", source: "Environment: Dev", secret: false, owner: env },
      { name: "token", value: "••••••", source: "Environment: Dev", secret: true, owner: env },
      { name: "loop", value: "{{base}}", source: "Workspace", secret: false, owner: { kind: "workspace" as const } },
    ];
    expect(previewResolve("{{ base }}/a?t={{token}}&l={{loop}}&m={{missing}}{{}}", vars)).toEqual({
      text: "https://x/a?t=••••••&l={{base}}&m={{missing}}{{}}",
      unresolved: ["missing"],
    });
  });
});

describe("remapPath", () => {
  it("rewrites the path and its descendants only", () => {
    expect(remapPath("collections/A/F", "collections/A/F", "collections/A/G")).toBe("collections/A/G");
    expect(remapPath("collections/A/F/r.request.json", "collections/A/F", "collections/B/F")).toBe(
      "collections/B/F/r.request.json",
    );
    expect(remapPath("collections/A/Fx", "collections/A/F", "collections/A/G")).toBe("collections/A/Fx");
  });
});

describe("withInheritedHeaders", () => {
  it("adds inherited headers the request doesn't set itself", async () => {
    const { withInheritedHeaders, emptyRequest } = await import("./http");
    const doc = { ...emptyRequest(), headers: [{ key: "accept", value: "mine" }, { key: "X-Off", value: "1", enabled: false }] };
    const out = withInheritedHeaders(doc, [
      { key: "Accept", value: "theirs", source: "Collection: C" },
      { key: "X-Off", value: "inherited", source: "Folder: F" },
      { key: "X-Team", value: "core", source: "Collection: C" },
    ]);
    expect(out.headers).toEqual([
      { key: "X-Off", value: "inherited" },
      { key: "X-Team", value: "core" },
      { key: "accept", value: "mine" },
      { key: "X-Off", value: "1", enabled: false },
    ]);
    expect(withInheritedHeaders(doc, undefined)).toBe(doc);
  });
});

describe("parseSse", () => {
  it("parses events, multi-line data, comments and a pending tail", async () => {
    const { parseSse } = await import("./http");
    const text = ": keep-alive\n\nevent: tick\nid: 1\ndata: {\"n\":1}\n\ndata: line 1\r\ndata:line 2\r\n\r\nretry: 3000\n\ndata: partial";
    expect(parseSse(text)).toEqual({
      events: [
        { event: "tick", data: '{"n":1}', id: "1", retry: null },
        { event: "message", data: "line 1\nline 2", id: null, retry: null },
        { event: "message", data: "", id: null, retry: 3000 },
      ],
      pending: "data: partial",
    });
  });
});

describe("tokenizeVariables", () => {
  it("splits plain text and trimmed references", () => {
    expect(tokenizeVariables("{{ base }}/a/{{id}}?x={{}}")).toEqual([
      { text: "{{ base }}", name: "base" },
      { text: "/a/" },
      { text: "{{id}}", name: "id" },
      { text: "?x={{}}" },
    ]);
    expect(tokenizeVariables("")).toEqual([]);
  });
});

describe("requestScopeVariables", () => {
  const info = (name: string, value: string, owner: VariableInfo["owner"]): VariableInfo => ({
    name,
    value,
    source: owner.kind,
    secret: false,
    owner,
  });
  it("lets draft request variables win, except over runtime and data", () => {
    const merged = requestScopeVariables(
      [
        info("a", "ws", { kind: "workspace" }),
        info("b", "old", { kind: "request" }),
        info("c", "script", { kind: "runtime" }),
        info("gone", "saved", { kind: "request" }),
      ],
      [
        { name: " a ", value: "mine" },
        { name: "b", value: "new" },
        { name: "c", value: "mine" },
        { name: "off", value: "x", enabled: false },
      ],
    );
    const byName = Object.fromEntries(merged.map((v) => [v.name, [v.value, v.owner.kind]]));
    expect(byName).toEqual({ a: ["mine", "request"], b: ["new", "request"], c: ["script", "runtime"] });
  });
});
