import { describe, expect, it } from "vitest";
import type { TreeNode } from "./types";
import { ancestorPaths, baseName, findNode, methodLabel, resolveTheme } from "./utils";

const node = (path: string, children: TreeNode[] = []): TreeNode => ({
  kind: children.length ? "folder" : "request",
  id: path,
  name: path,
  path,
  order: null,
  method: null,
  url: null,
  children,
  examples: [],
});

describe("resolveTheme", () => {
  it("follows the system for 'system'", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });
  it("respects an explicit choice", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
});

describe("baseName", () => {
  it("handles Windows and POSIX paths", () => {
    expect(baseName("C:\\Users\\me\\orders-api")).toBe("orders-api");
    expect(baseName("/home/me/orders-api/")).toBe("orders-api");
  });
});

describe("ancestorPaths", () => {
  it("lists containers from the collection down", () => {
    expect(ancestorPaths("collections/Orders/Admin/Cancel.request.json")).toEqual([
      "collections/Orders",
      "collections/Orders/Admin",
    ]);
  });
});

describe("findNode", () => {
  it("finds nested nodes", () => {
    const tree = [node("a", [node("a/b", [node("a/b/c")])])];
    expect(findNode(tree, "a/b/c")?.path).toBe("a/b/c");
    expect(findNode(tree, "missing")).toBeNull();
  });
});

describe("methodLabel", () => {
  it("abbreviates long methods", () => {
    expect(methodLabel("DELETE")).toBe("DEL");
    expect(methodLabel("GET")).toBe("GET");
    expect(methodLabel(null)).toBe("—");
  });
});
