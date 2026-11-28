import { describe, expect, it } from "vitest";
import { emptyRequest } from "./http";
import { shellQuote, toCurl, toFetch, toPython } from "./snippets";
import type { RequestDoc } from "./types";

const post: RequestDoc = {
  ...emptyRequest(),
  method: "post",
  url: "{{base_url}}/api/orders",
  headers: [
    { key: "X-Trace", value: "it's" },
    { key: "X-Off", value: "no", enabled: false },
  ],
  body: { type: "json", text: '{"id":12345678901234567890123}' },
};

describe("shellQuote", () => {
  it("escapes single quotes", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("toCurl", () => {
  it("includes method, headers, default content type and body", () => {
    expect(toCurl(post)).toBe(
      [
        "curl --request POST '{{base_url}}/api/orders'",
        `--header 'X-Trace: it'\\''s'`,
        "--header 'Content-Type: application/json'",
        `--data-raw '{"id":12345678901234567890123}'`,
        "--location",
        "--max-time 30",
      ].join(" \\\n  "),
    );
  });

  it("maps form, multipart, binary and settings", () => {
    const form = toCurl({
      ...emptyRequest(),
      method: "POST",
      url: "https://x",
      body: { type: "formUrlEncoded", fields: [{ key: "a b", value: "c&d" }] },
      settings: { followRedirects: false, verifyTls: false, timeoutMs: 0 },
    });
    expect(form).toContain("--data-urlencode 'a b=c&d'");
    expect(form).toContain("--insecure");
    expect(form).not.toContain("--location");
    expect(form).not.toContain("--max-time");

    const multipart = toCurl({
      ...emptyRequest(),
      method: "POST",
      url: "https://x",
      headers: [{ key: "Content-Type", value: "text/plain" }],
      body: {
        type: "multipart",
        fields: [
          { key: "note", value: "@not-a-file" },
          { key: "doc", value: "/tmp/a.pdf", type: "file" },
        ],
      },
    });
    expect(multipart).toContain("--form-string 'note=@not-a-file'");
    expect(multipart).toContain("--form 'doc=@/tmp/a.pdf'");
    expect(multipart).not.toContain("Content-Type");

    expect(toCurl({ ...emptyRequest(), url: "https://x", body: { type: "binary", file: "/d.bin" } })).toContain(
      "--data-binary '@/d.bin'",
    );
  });
});

describe("toFetch", () => {
  it("keeps JSON text literal so big numbers survive", () => {
    const code = toFetch(post);
    expect(code).toContain('method: "POST"');
    expect(code).toContain('"X-Trace": "it\'s"');
    expect(code).toContain("12345678901234567890123");
    expect(code).not.toContain("X-Off");
  });
});

describe("toPython", () => {
  it("builds a requests call", () => {
    const code = toPython({ ...post, settings: { verifyTls: false } });
    expect(code).toContain('response = requests.request("POST", url, headers=headers, data=payload.encode(), timeout=30, verify=False)');
    expect(code).toContain('"Content-Type": "application/json",');
  });

  it("splits multipart text and files", () => {
    const code = toPython({
      ...emptyRequest(),
      method: "POST",
      url: "https://x",
      body: {
        type: "multipart",
        fields: [
          { key: "n", value: "1" },
          { key: "f", value: "/a.png", type: "file" },
        ],
      },
    });
    expect(code).toContain('"f": open("/a.png", "rb"),');
    expect(code).toContain("data=data, files=files");
  });
});
