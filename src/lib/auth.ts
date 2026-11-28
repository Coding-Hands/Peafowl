import type { Auth, AuthType, KeyValue, OAuth2Config } from "./types";

export const AUTH_LABELS: Record<AuthType, string> = {
  inherit: "Inherit from parent",
  none: "No auth",
  basic: "Basic",
  bearer: "Bearer token",
  apiKey: "API key",
  oauth2: "OAuth 2.0",
};

export function defaultAuth(type: AuthType): Auth {
  switch (type) {
    case "inherit":
    case "none":
      return { type };
    case "basic":
      return { type, username: "", password: "" };
    case "bearer":
      return { type, token: "" };
    case "apiKey":
      return { type, key: "", value: "", in: "header" };
    case "oauth2":
      return { type, grantType: "authorizationCode", authUrl: "", tokenUrl: "", clientId: "", usePkce: true };
  }
}

/**
 * True for a non-empty value that contains no `{{variable}}`. Such values
 * would be saved into a committed file.
 */
export function isLiteralSecret(value: string | undefined): boolean {
  return !!value && value.trim() !== "" && !/\{\{[^{}]+\}\}/.test(value);
}

/** The credential fields of an auth config: [field, label, suggested variable name]. */
export function secretFields(auth: Auth): { field: string; label: string; suggested: string }[] {
  switch (auth.type) {
    case "basic":
      return [{ field: "password", label: "password", suggested: "password" }];
    case "bearer":
      return [{ field: "token", label: "token", suggested: "token" }];
    case "apiKey":
      return [{ field: "value", label: "API key", suggested: "api_key" }];
    case "oauth2":
      return [{ field: "clientSecret", label: "client secret", suggested: "client_secret" }];
    default:
      return [];
  }
}

/** Fields holding literal secrets that would be committed. */
export function literalSecrets(auth: Auth): { field: string; label: string; suggested: string }[] {
  const values = auth as unknown as Record<string, string | undefined>;
  return secretFields(auth).filter((f) => isLiteralSecret(values[f.field]));
}

export function prefixed(prefix: string | undefined, token: string): string {
  const p = (prefix ?? "").trim();
  if (p === "") return `Bearer ${token}`;
  if (p === "-") return token;
  return `${p} ${token}`;
}

/** How a request's auth appears in generated code (variables left as written). */
export interface SnippetAuth {
  headers: KeyValue[];
  query: KeyValue[];
  basic: { username: string; password: string } | null;
  /** A note to show as a comment (e.g. where an OAuth token comes from). */
  note: string | null;
}

export function snippetAuth(auth: Auth | null | undefined): SnippetAuth {
  const out: SnippetAuth = { headers: [], query: [], basic: null, note: null };
  if (!auth) return out;
  switch (auth.type) {
    case "basic":
      out.basic = { username: auth.username, password: auth.password };
      break;
    case "bearer":
      out.headers.push({ key: "Authorization", value: prefixed(auth.prefix, auth.token) });
      break;
    case "apiKey":
      if (auth.key.trim()) (auth.in === "query" ? out.query : out.headers).push({ key: auth.key.trim(), value: auth.value });
      break;
    case "oauth2": {
      const cfg = auth as OAuth2Config;
      out.headers.push({ key: "Authorization", value: prefixed(cfg.tokenPrefix, "<access token>") });
      out.note = `OAuth 2.0 (${cfg.grantType === "clientCredentials" ? "client credentials" : "authorization code"}): get a token from ${cfg.tokenUrl || "the token endpoint"}.`;
      break;
    }
  }
  return out;
}
