import { describe, expect, it } from "vitest";
import { headerNameSuggestions, headerValueSuggestions } from "./headers";

describe("header suggestions", () => {
  it("lists common request headers", () => {
    expect(headerNameSuggestions()).toContain("Content-Type");
    expect(headerNameSuggestions()).toContain("Authorization");
  });

  it("looks up values case-insensitively", () => {
    expect(headerValueSuggestions("content-type")).toContain("application/json");
    expect(headerValueSuggestions(" ACCEPT ")).toContain("*/*");
  });

  it("has no values for unknown headers", () => {
    expect(headerValueSuggestions("X-Custom")).toEqual([]);
    expect(headerValueSuggestions("")).toEqual([]);
  });
});
