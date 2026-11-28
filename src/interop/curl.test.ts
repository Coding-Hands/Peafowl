import { describe, expect, it } from "vitest";
import { emptyRequest } from "../lib/http";
import { toCurl } from "../lib/snippets";
import type { RequestDoc } from "../lib/types";
import { looksLikeCurl, parseCurl, tokenize } from "./curl";

describe("tokenize", () => {
  it("follows POSIX quoting", () => {
    expect(tokenize(`curl 'a b' "c \\"d\\" $x" e\\ f $'g\\nh\\'i' \\\n -k`)).toEqual(["curl", "a b", 'c "d" $x', "e f", "g\nh'i", "-k"]);
  });
  it("handles Windows cmd escapes and PowerShell continuations", () => {
    expect(tokenize(`curl ^"https://x/?a=1^&b=2^" ^\n  -H ^"accept: */*^"`)).toEqual(["curl", "https://x/?a=1&b=2", "-H", "accept: */*"]);
    expect(tokenize("curl.exe https://x `\n  -H 'a: b'")).toEqual(["curl.exe", "https://x", "-H", "a: b"]);
  });
});

describe("parseCurl", () => {
  it("imports a browser 'Copy as cURL (bash)' command", () => {
    const { request: r, notes } = parseCurl(
      `curl 'https://api.example.com/v1/orders?page=2' \\
  -H 'accept: application/json' \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer abc' \\
  --data-raw '{"qty":2,"sku":"X-1"}' \\
  --compressed`,
    );
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://api.example.com/v1/orders?page=2");
    expect(r.name).toBe("POST /v1/orders");
    expect(r.body).toEqual({ type: "json", text: '{"qty":2,"sku":"X-1"}' });
    // The app sets Content-Type for JSON bodies itself.
    expect(r.headers).toEqual([
      { key: "accept", value: "application/json" },
      { key: "authorization", value: "Bearer abc" },
    ]);
    expect(r.auth).toEqual({ type: "inherit" });
    expect(notes).toEqual([]);
  });

  it("imports a Windows cmd command", () => {
    const { request: r } = parseCurl(`curl ^"https://x.test/a?b=1^&c=2^" ^\n  -H ^"x-k: v^" ^\n  --data-raw ^"^{^\\^"a^\\^":1^}^"`);
    expect(r.url).toBe("https://x.test/a?b=1&c=2");
    expect(r.headers).toEqual([{ key: "x-k", value: "v" }]);
    expect(r.body).toEqual({ type: "json", text: '{"a":1}' });
  });

  it("maps auth, forms, settings and methods", () => {
    const basic = parseCurl(`curl -u ann:s3cret -XPUT -k -m 5 example.com/x -d a=1 -d 'b=two%20words'`);
    expect(basic.request.auth).toEqual({ type: "basic", username: "ann", password: "s3cret" });
    expect(basic.request.method).toBe("PUT");
    expect(basic.request.url).toBe("http://example.com/x");
    expect(basic.request.settings).toEqual({ verifyTls: false, timeoutMs: 5000 });
    expect(basic.request.body).toEqual({ type: "formUrlEncoded", fields: [{ key: "a", value: "1" }, { key: "b", value: "two words" }] });
    expect(basic.notes.join(" ")).toContain("http:// was assumed");

    const form = parseCurl(`curl https://x/upload -F 'file=@/tmp/a.png;type=image/png' -F 'name=Ann;type=text/plain' --form-string 'raw=@literal'`);
    expect(form.request.method).toBe("POST");
    expect(form.request.body).toEqual({
      type: "multipart",
      fields: [
        { key: "file", value: "/tmp/a.png", type: "file" },
        { key: "name", value: "Ann" },
        { key: "raw", value: "@literal" },
      ],
    });

    const get = parseCurl(`curl -G https://x/search --data-urlencode 'q=a b&c' -d n=1`);
    expect(get.request.method).toBe("GET");
    expect(get.request.url).toBe("https://x/search?q=a+b%26c&n=1");

    const head = parseCurl(`curl -sSLI https://x`);
    expect(head.request.method).toBe("HEAD");

    const json = parseCurl(`curl --json '{"a":1}' https://x --oauth2-bearer tok`);
    expect(json.request.body).toEqual({ type: "json", text: '{"a":1}' });
    expect(json.request.headers.map((h) => h.key)).toEqual(["Content-Type", "Accept"]);
    expect(json.request.auth).toEqual({ type: "bearer", token: "tok" });
  });

  it("reports what it can't represent", () => {
    const { request, notes } = parseCurl(`curl -x http://proxy:8080 --cert c.pem -d @body.json https://x && echo done`);
    expect(request.body).toEqual({ type: "none" });
    expect(notes.join("\n")).toMatch(/first command/);
    expect(notes.join("\n")).toMatch(/@body.json: reading the body from a file/);
    expect(notes.join("\n")).toMatch(/proxies.*client certificates/);
    expect(() => parseCurl("wget https://x")).toThrow(/cURL command/);
    expect(() => parseCurl("curl -H 'a: b'")).toThrow(/no URL/);
  });

  it("round-trips the app's own cURL export", () => {
    const doc: RequestDoc = {
      ...emptyRequest(),
      method: "PATCH",
      url: "https://api.test/items/{{id}}?x=1",
      headers: [{ key: "X-Trace", value: "it's \"quoted\"" }],
      body: { type: "json", text: '{\n  "name": "O\'Brien"\n}' },
      settings: { verifyTls: false, timeoutMs: 10000 },
    };
    const { request: r } = parseCurl(toCurl(doc, { type: "basic", username: "u", password: "p:w" }));
    expect(r.method).toBe("PATCH");
    expect(r.url).toBe(doc.url);
    expect(r.headers).toEqual([{ key: "X-Trace", value: `it's "quoted"` }]);
    expect(r.body).toEqual(doc.body);
    expect(r.auth).toEqual({ type: "basic", username: "u", password: "p:w" });
    expect(r.settings).toEqual({ verifyTls: false, timeoutMs: 10000 });
  });

  it("detects pasted commands", () => {
    expect(looksLikeCurl("curl https://x")).toBe(true);
    expect(looksLikeCurl("  $ curl -X POST x")).toBe(true);
    expect(looksLikeCurl("curl.exe x")).toBe(true);
    expect(looksLikeCurl("https://curl.se")).toBe(false);
  });
});
