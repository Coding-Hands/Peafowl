import { describe, expect, it } from "vitest";
import { defaultAuth, isLiteralSecret, literalSecrets, prefixed, snippetAuth } from "./auth";
import type { Auth } from "./types";

const oauth2 = () => defaultAuth("oauth2") as Extract<Auth, { type: "oauth2" }>;

describe("literal secret detection", () => {
  it("flags values without variables", () => {
    expect(isLiteralSecret("hunter2")).toBe(true);
    expect(isLiteralSecret("{{password}}")).toBe(false);
    expect(isLiteralSecret("Bearer {{token}}")).toBe(false);
    expect(isLiteralSecret("")).toBe(false);
    expect(isLiteralSecret("  ")).toBe(false);
    expect(isLiteralSecret("{{}}")).toBe(true);
  });

  it("checks only credential fields", () => {
    expect(literalSecrets({ type: "basic", username: "alice", password: "{{pw}}" })).toEqual([]);
    expect(literalSecrets({ type: "basic", username: "alice", password: "pw" }).map((f) => f.field)).toEqual(["password"]);
    expect(literalSecrets({ ...oauth2(), clientSecret: "abc" }).map((f) => f.suggested)).toEqual([
      "client_secret",
    ]);
  });
});

describe("snippetAuth", () => {
  it("maps each auth type", () => {
    expect(snippetAuth({ type: "bearer", token: "{{t}}" }).headers).toEqual([{ key: "Authorization", value: "Bearer {{t}}" }]);
    expect(snippetAuth({ type: "apiKey", key: "k", value: "v", in: "query" }).query).toEqual([{ key: "k", value: "v" }]);
    expect(snippetAuth({ type: "basic", username: "u", password: "p" }).basic).toEqual({ username: "u", password: "p" });
    const oauth = snippetAuth({ ...oauth2(), tokenUrl: "https://idp/token" });
    expect(oauth.headers[0].value).toBe("Bearer <access token>");
    expect(oauth.note).toContain("https://idp/token");
    expect(snippetAuth({ type: "none" })).toEqual({ headers: [], query: [], basic: null, note: null });
  });

  it("applies token prefixes", () => {
    expect(prefixed(undefined, "t")).toBe("Bearer t");
    expect(prefixed("-", "t")).toBe("t");
    expect(prefixed("Token", "t")).toBe("Token t");
  });
});
