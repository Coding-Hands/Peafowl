import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import type { Theme, TreeNode } from "./types";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Resolves the user's theme preference to the theme actually shown. */
export function resolveTheme(theme: Theme, systemPrefersDark: boolean): "light" | "dark" {
  if (theme === "system") return systemPrefersDark ? "dark" : "light";
  return theme;
}

/** Last segment of a path, accepting both `/` and `\` separators. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

const METHOD_CLASSES: Record<string, string> = {
  GET: "text-emerald-600 dark:text-emerald-400",
  POST: "text-amber-600 dark:text-amber-400",
  PUT: "text-sky-600 dark:text-sky-400",
  PATCH: "text-violet-600 dark:text-violet-400",
  DELETE: "text-red-600 dark:text-red-400",
  HEAD: "text-teal-600 dark:text-teal-400",
  OPTIONS: "text-fuchsia-600 dark:text-fuchsia-400",
  WS: "text-cyan-600 dark:text-cyan-400",
};

export function methodClass(method: string | null): string {
  return (method && METHOD_CLASSES[method]) ?? "text-muted";
}

/** Short label that fits the tree's method column. */
export function methodLabel(method: string | null): string {
  if (!method) return "—";
  if (method === "DELETE") return "DEL";
  if (method === "OPTIONS") return "OPT";
  return method.length > 5 ? method.slice(0, 5) : method;
}

/** Finds a node by its workspace-relative path. */
export function findNode(nodes: TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === path) return node;
    const hit = findNode(node.children, path);
    if (hit) return hit;
  }
  return null;
}

/** Paths of every ancestor container of `path`, outermost first. */
export function ancestorPaths(path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  // "collections/<collection>" is the shallowest container.
  for (let i = 2; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
}

/** Formats a shortcut like "Mod+K" for the current platform. */
export function shortcutLabel(shortcut: string): string {
  return shortcut.replace("Mod", isMac() ? "⌘" : "Ctrl");
}
