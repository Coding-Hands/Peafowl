import { describe, expect, it } from "vitest";
import { envDraftFrom, envSavePayload, isDocDirty } from "./docs";

describe("environment drafts", () => {
  const doc = {
    id: "e",
    name: "Dev",
    path: "environments/Dev.json",
    storage: "os" as const,
    variables: [
      { name: "base", value: "https://x", localValue: "http://localhost", secret: false, enabled: true, hasSecretValue: false, secretInFile: false },
      { name: "token", value: "", localValue: null, secret: true, enabled: true, hasSecretValue: true, secretInFile: false },
    ],
  };

  it("never sends secret values unless the user typed a new one", () => {
    const draft = envDraftFrom(doc);
    expect(envSavePayload(draft)).toEqual([
      { name: "base", originalName: "base", value: "https://x", localValue: "http://localhost", secret: false, enabled: true, secretValue: { action: "keep" } },
      { name: "token", originalName: "token", value: "", localValue: null, secret: true, enabled: true, secretValue: { action: "keep" } },
    ]);

    draft.variables[1] = { ...draft.variables[1], name: "api_token", secretInput: "new" };
    draft.variables[0] = { ...draft.variables[0], secret: true, clearSecret: true };
    const payload = envSavePayload(draft);
    expect(payload[1]).toMatchObject({ name: "api_token", originalName: "token", secretValue: { action: "set", value: "new" } });
    // A secret never carries a shared or local value.
    expect(payload[0]).toMatchObject({ value: "", localValue: null, secretValue: { action: "clear" } });
  });

  it("drops rows without a name", () => {
    const draft = envDraftFrom(doc);
    draft.variables.push({ ...draft.variables[0], name: "  " });
    expect(envSavePayload(draft)).toHaveLength(2);
  });

  it("detects unsaved changes", () => {
    const saved = envDraftFrom(doc);
    const base = { kind: "environment" as const, path: doc.path, status: "ready" as const, loadError: null, saving: false, saveError: null };
    expect(isDocDirty({ ...base, saved, draft: saved })).toBe(false);
    expect(isDocDirty({ ...base, saved, draft: { ...saved, name: "Prod" } })).toBe(true);
  });
});
