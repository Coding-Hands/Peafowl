import { useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  FileDown,
  Folder,
  Layers,
  MoreHorizontal,
  Plus,
  Settings2,
  SlidersHorizontal,
  TriangleExclamationPoint,
} from "lucide-react";
import { selectedEnvironment, selectEnvironments, selectWarnings, useApp } from "../store/app";
import { docKey } from "../store/docs";
import { useEditors } from "../store/editors";
import { useGit } from "../store/git";
import type { EnvSummary, ExampleSummary, RequestExample, TreeNode } from "../lib/types";
import { statusTone } from "../lib/http";
import { cn, methodClass, methodLabel } from "../lib/utils";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { IconButton } from "./ui";

const INDENT_PX = 12;

interface MenuState {
  x: number;
  y: number;
  entries: MenuEntry[];
  label: string;
}

export function Sidebar() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  return (
    <div className="flex h-full flex-col">
      <CollectionTree openMenu={setMenu} />
      <EnvironmentList openMenu={setMenu} />
      <WarningsFooter />
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

function SectionHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
      <h2 className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">{title}</h2>
      {children}
    </div>
  );
}

/** Menu entries for a tree node. */
function nodeMenu(node: TreeNode): MenuEntry[] {
  const a = useApp.getState();
  {
    const isRequest = node.kind === "request";
    return [
      ...(isRequest
        ? [
            { label: "Open", onSelect: () => a.openRequest(node.path) },
            { label: "Add example…", onSelect: () => a.addExample(node.path) },
            { label: "Copy as cURL", onSelect: () => a.copyAsCurl(node.path) },
          ]
        : [
            { label: "New request", onSelect: () => a.createItem("request", node.path) },
            { label: "New folder", onSelect: () => a.createItem("folder", node.path) },
            { separator: true as const },
            { label: node.kind === "folder" ? "Run folder…" : "Run collection…", onSelect: () => a.openRunner(node.path) },
            { label: "Export…", onSelect: () => a.setExportTarget(node.path) },
            ...(node.kind === "collection" ? [{ label: "Check OpenAPI spec for changes…", onSelect: () => a.setSpecSync(node.path) }] : []),
            { label: "Settings…", onSelect: () => a.openDoc("container", node.path) },
          ]),
      { label: "Rename…", shortcut: "F2", onSelect: () => a.renameItem(node.path) },
      { label: "Duplicate", onSelect: () => a.duplicateItem(node.path) },
      ...(node.kind === "collection" ? [] : [{ label: "Move to…", onSelect: () => a.setMoving(node.path) }]),
      { label: "Move up", shortcut: "Alt+↑", onSelect: () => a.reorderItem(node.path, "up") },
      { label: "Move down", shortcut: "Alt+↓", onSelect: () => a.reorderItem(node.path, "down") },
      { separator: true as const },
      { label: "Move to trash", shortcut: "Del", danger: true, onSelect: () => a.deleteItem(node.path) },
    ];
  }
}

/** Menu entries for one of a request's examples. */
function exampleMenu(path: string, index: number): MenuEntry[] {
  const a = useApp.getState();
  return [
    { label: "Open", onSelect: () => a.openExample(path, index) },
    { label: "Rename…", shortcut: "F2", onSelect: () => a.renameExample(path, index) },
    { label: "Duplicate", onSelect: () => a.duplicateExample(path, index) },
    { separator: true as const },
    { label: "Delete", shortcut: "Del", danger: true, onSelect: () => a.deleteExample(path, index) },
  ];
}

/**
 * Collection navigation, following the WAI-ARIA tree pattern: Up/Down move,
 * Right expands or enters, Left collapses or goes to the parent, Enter opens,
 * Home/End jump to the ends. F2 renames, Delete trashes, Alt+Up/Down
 * reorders, Shift+F10 or the Menu key opens the context menu.
 */
function CollectionTree({ openMenu }: { openMenu: (m: MenuState) => void }) {
  const workspace = useApp((s) => s.workspace);
  const createItem = useApp((s) => s.createItem);
  const openDoc = useApp((s) => s.openDoc);
  const ref = useRef<HTMLDivElement>(null);
  if (!workspace) return null;

  const showMenu = (node: TreeNode, x: number, y: number) =>
    openMenu({ x, y, entries: nodeMenu(node), label: `${node.name} actions` });
  const showExampleMenu = (path: string, index: number, name: string, x: number, y: number) =>
    openMenu({ x, y, entries: exampleMenu(path, index), label: `${name} actions` });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>("[data-tree-item]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index === -1) return;
    const current = items[index];
    const path = current.dataset.path!;
    const a = useApp.getState();
    const focus = (el: HTMLElement | undefined) => {
      if (!el) return;
      e.preventDefault();
      el.focus();
    };
    const refocus = (p: string) =>
      requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(p)}"]`)?.focus());

    // Example rows act on the example; navigation keys fall through below.
    const exampleOf = current.dataset.exampleOf;
    if (exampleOf) {
      const exampleIndex = Number(current.dataset.exampleIndex);
      if (e.key === "F2") {
        e.preventDefault();
        void a.renameExample(exampleOf, exampleIndex);
        return;
      }
      if (e.key === "Delete") {
        e.preventDefault();
        void a.deleteExample(exampleOf, exampleIndex);
        return;
      }
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        const r = current.getBoundingClientRect();
        showExampleMenu(exampleOf, exampleIndex, current.dataset.name ?? "Example", r.left + 24, r.bottom);
        return;
      }
      if (e.altKey) return;
    }

    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      void a.reorderItem(path, e.key === "ArrowUp" ? "up" : "down").then(() => refocus(path));
      return;
    }
    if (e.key === "F2") {
      e.preventDefault();
      void a.renameItem(path);
      return;
    }
    if (e.key === "Delete") {
      e.preventDefault();
      void a.deleteItem(path);
      return;
    }
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = current.getBoundingClientRect();
      const node = findIn(workspace.collections, path);
      if (node) showMenu(node, r.left + 24, r.bottom);
      return;
    }

    switch (e.key) {
      case "ArrowDown":
        return focus(items[index + 1]);
      case "ArrowUp":
        return focus(items[index - 1]);
      case "Home":
        return focus(items[0]);
      case "End":
        return focus(items[items.length - 1]);
      case "ArrowRight":
        if (current.getAttribute("aria-expanded") === "false") {
          e.preventDefault();
          a.toggleExpanded(path, true);
        } else if (current.getAttribute("aria-expanded") === "true") {
          focus(items[index + 1]);
        }
        return;
      case "ArrowLeft": {
        if (current.getAttribute("aria-expanded") === "true") {
          e.preventDefault();
          a.toggleExpanded(path, false);
          return;
        }
        const parent = current.dataset.parent;
        if (parent) focus(items.find((el) => el.dataset.path === parent));
        return;
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SectionHeader title="Collections">
        <IconButton
          label="Import"
          onClick={(e: MouseEvent<HTMLButtonElement>) => {
            const r = e.currentTarget.getBoundingClientRect();
            const a = useApp.getState();
            openMenu({
              x: r.left,
              y: r.bottom + 2,
              label: "Import",
              entries: [
                { label: "OpenAPI / Swagger…", onSelect: () => a.setImportOpen(true) },
                { label: "Postman collection or environment…", onSelect: () => a.setInteropImport("postman") },
                { label: "Bruno collection…", onSelect: () => a.setInteropImport("bruno") },
                { label: "cURL command…", onSelect: () => a.setInteropImport("curl") },
              ],
            });
          }}
        >
          <FileDown className="size-3.5" />
        </IconButton>
        <IconButton label="Workspace settings" onClick={() => openDoc("workspace", null)}>
          <Settings2 className="size-3.5" />
        </IconButton>
        <IconButton label="New collection" onClick={() => createItem("collection", null)}>
          <Plus className="size-4" />
        </IconButton>
      </SectionHeader>
      <div
        ref={ref}
        role="tree"
        aria-label="Collections"
        onKeyDown={onKeyDown}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            openMenu({
              x: e.clientX,
              y: e.clientY,
              label: "Collections actions",
              entries: [{ label: "New collection", onSelect: () => createItem("collection", null) }],
            });
          }
        }}
        className="min-h-0 flex-1 overflow-auto pb-2"
      >
        {workspace.collections.length === 0 ? (
          <div className="px-3 py-2 text-muted">
            <p>No collections yet.</p>
            <button type="button" onClick={() => createItem("collection", null)} className="mt-1 text-accent hover:underline">
              Create a collection
            </button>
          </div>
        ) : (
          workspace.collections.map((node) => (
            <TreeItem
              key={node.path}
              node={node}
              depth={0}
              parent={null}
              onMenu={(n, e) => {
                e.preventDefault();
                showMenu(n, e.clientX, e.clientY);
              }}
              onExampleMenu={(path, index, name, e) => {
                e.preventDefault();
                showExampleMenu(path, index, name, e.clientX, e.clientY);
              }}
            />
          ))
        )}
      </div>
    </div>
  );
}

function findIn(nodes: TreeNode[], path: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === path) return n;
    const hit = findIn(n.children, path);
    if (hit) return hit;
  }
  return null;
}

type ExampleMenuHandler = (path: string, index: number, name: string, e: MouseEvent) => void;

/** The example shown in `path`'s tab when that tab is active (null: the request itself). */
function useActiveExample(path: string): number | null | undefined {
  return useApp((s) => (s.activeTab === path ? (s.tabs.find((t) => t.key === path)?.example ?? null) : undefined));
}

/** A request's examples: live from its open editor, else as last read from disk. */
function useExamples(node: TreeNode): ExampleSummary[] {
  const live = useEditors((s) => {
    const editor = s.editors[node.path];
    return editor?.status === "ready" ? editor.draft.examples : null;
  });
  return live ? live.map(summarize) : node.examples;
}

const summarize = (ex: RequestExample): ExampleSummary => ({ name: ex.name, status: ex.response?.status ?? null });

const STATUS_CLASSES = {
  success: "text-ok",
  redirect: "text-info",
  client: "text-warn",
  server: "text-danger",
  info: "text-muted",
} as const;

function TreeItem({
  node,
  depth,
  parent,
  onMenu,
  onExampleMenu,
}: {
  node: TreeNode;
  depth: number;
  parent: string | null;
  onMenu: (node: TreeNode, e: MouseEvent) => void;
  onExampleMenu: ExampleMenuHandler;
}) {
  const expanded = useApp((s) => !!s.expanded[node.path]);
  const activeExample = useActiveExample(node.path);
  const containerActive = useApp((s) => s.activeTab === docKey("container", node.path));
  const isActive = containerActive || activeExample === null;
  const toggleExpanded = useApp((s) => s.toggleExpanded);
  const openRequest = useApp((s) => s.openRequest);
  const openExample = useApp((s) => s.openExample);
  const isContainer = node.kind !== "request";
  const examples = useExamples(node);
  const expandable = isContainer || examples.length > 0;
  // Changed on the remote but not pulled yet (a container: anything inside it).
  const incoming = useGit((s) =>
    isContainer ? s.incomingPaths.some((p) => p.startsWith(`${node.path}/`)) : s.incomingPaths.includes(node.path),
  );

  return (
    <div role="none">
      <div className="group relative">
        <button
          type="button"
          role="treeitem"
          data-tree-item
          data-path={node.path}
          data-parent={parent ?? undefined}
          aria-expanded={expandable ? expanded : undefined}
          aria-selected={isActive}
          aria-level={depth + 1}
          title={node.url ?? node.name}
          onClick={() => (isContainer ? toggleExpanded(node.path) : openRequest(node.path))}
          onContextMenu={(e) => onMenu(node, e)}
          style={{ paddingLeft: 8 + depth * INDENT_PX }}
          className={cn(
            "flex h-7 w-full items-center gap-1.5 pr-7 text-left hover:bg-hover",
            isActive && "bg-hover text-fg",
          )}
        >
          {isContainer ? (
            <>
              {expanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-muted" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-muted" />
              )}
              {node.kind === "collection" ? (
                <Layers className="size-3.5 shrink-0 text-muted" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-muted" />
              )}
            </>
          ) : (
            <span className={cn("w-10 shrink-0 text-right font-mono text-[10px] font-semibold", methodClass(node.method))}>
              {methodLabel(node.method)}
            </span>
          )}
          <span className="truncate">{node.name}</span>
          {incoming && (
            <span
              className="ml-auto shrink-0 text-info"
              title={isContainer ? "Has changes on the remote that you haven't pulled" : "Changed on the remote: pull to get the new version"}
            >
              <ArrowDown className="size-3" aria-label="Changed on the remote" />
            </span>
          )}
        </button>
        {!isContainer && examples.length > 0 && (
          // A click on the request opens it, so its examples expand from here.
          <button
            type="button"
            tabIndex={-1}
            aria-label={expanded ? `Hide examples of ${node.name}` : `Show examples of ${node.name}`}
            onClick={() => toggleExpanded(node.path)}
            style={{ left: 8 + depth * INDENT_PX - 4 }}
            className="absolute top-1.5 flex size-4 items-center justify-center rounded text-muted hover:bg-raised hover:text-fg"
          >
            {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          aria-label={`${node.name} actions`}
          onClick={(e) => onMenu(node, e)}
          className="absolute top-1 right-1 hidden size-5 items-center justify-center rounded text-muted group-hover:flex hover:bg-raised hover:text-fg"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </div>
      {isContainer && expanded && (
        <div role="group">
          {node.children.length === 0 ? (
            <div className="h-7 pr-2 leading-7 text-muted italic" style={{ paddingLeft: 8 + (depth + 1) * INDENT_PX + 20 }}>
              Empty
            </div>
          ) : (
            node.children.map((child) => (
              <TreeItem
                key={child.path}
                node={child}
                depth={depth + 1}
                parent={node.path}
                onMenu={onMenu}
                onExampleMenu={onExampleMenu}
              />
            ))
          )}
        </div>
      )}
      {!isContainer && expanded && examples.length > 0 && (
        <div role="group" aria-label={`Examples of ${node.name}`}>
          {examples.map((ex, i) => (
            <div key={i} className="group relative">
              <button
                type="button"
                role="treeitem"
                data-tree-item
                data-path={`${node.path}#example-${i}`}
                data-parent={node.path}
                data-example-of={node.path}
                data-example-index={i}
                data-name={ex.name}
                aria-selected={activeExample === i}
                aria-level={depth + 2}
                title={ex.status !== null ? `Example with a ${ex.status} response` : "Example"}
                onClick={() => openExample(node.path, i)}
                onContextMenu={(e) => onExampleMenu(node.path, i, ex.name, e)}
                style={{ paddingLeft: 8 + (depth + 1) * INDENT_PX }}
                className={cn(
                  "flex h-7 w-full items-center gap-1.5 pr-7 text-left hover:bg-hover",
                  activeExample === i && "bg-hover text-fg",
                )}
              >
                <span
                  className={cn(
                    "w-10 shrink-0 text-right font-mono text-[10px] font-semibold",
                    ex.status !== null ? STATUS_CLASSES[statusTone(ex.status)] : "text-muted",
                  )}
                >
                  {ex.status ?? "e.g."}
                </span>
                <span className="truncate">{ex.name}</span>
              </button>
              <button
                type="button"
                tabIndex={-1}
                aria-label={`${ex.name} actions`}
                onClick={(e) => onExampleMenu(node.path, i, ex.name, e)}
                className="absolute top-1 right-1 hidden size-5 items-center justify-center rounded text-muted group-hover:flex hover:bg-raised hover:text-fg"
              >
                <MoreHorizontal className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EnvironmentList({ openMenu }: { openMenu: (m: MenuState) => void }) {
  const environments = useApp(selectEnvironments);
  const selected = useApp((s) => selectedEnvironment(s)?.path ?? null);
  const activeTab = useApp((s) => s.activeTab);
  const a = useApp.getState();

  const menuFor = (env: EnvSummary): MenuEntry[] => [
    { label: "Edit", onSelect: () => a.openDoc("environment", env.path) },
    selected === env.path
      ? { label: "Stop using this environment", onSelect: () => a.selectEnvironment(null) }
      : { label: "Use this environment", onSelect: () => a.selectEnvironment(env.path) },
    { separator: true },
    { label: "Move to trash", danger: true, onSelect: () => a.deleteEnvironment(env.path) },
  ];

  return (
    <section aria-label="Environments" className="flex max-h-[40%] shrink-0 flex-col border-t border-line">
      <SectionHeader title="Environments">
        <IconButton label="New environment" onClick={() => a.createEnvironment()}>
          <Plus className="size-4" />
        </IconButton>
      </SectionHeader>
      <ul className="min-h-0 overflow-auto pb-2">
        {environments.length === 0 && (
          <li className="px-3 pb-1 text-muted">
            No environments.{" "}
            <button type="button" onClick={() => a.createEnvironment()} className="text-accent hover:underline">
              Create one
            </button>
          </li>
        )}
        {environments.map((env) => (
          <li key={env.path} className="group relative">
            <button
              type="button"
              onClick={() => a.openDoc("environment", env.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenu({ x: e.clientX, y: e.clientY, entries: menuFor(env), label: `${env.name} actions` });
              }}
              onKeyDown={(e) => {
                if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  openMenu({ x: r.left + 24, y: r.bottom, entries: menuFor(env), label: `${env.name} actions` });
                }
              }}
              className={cn(
                "flex h-7 w-full items-center gap-1.5 pr-7 pl-3 text-left hover:bg-hover",
                activeTab === docKey("environment", env.path) && "bg-hover",
              )}
            >
              <SlidersHorizontal className="size-3.5 shrink-0 text-muted" />
              <span className="truncate">{env.name}</span>
              {selected === env.path && (
                <Check className="ml-auto size-3.5 shrink-0 text-ok" aria-label="In use" />
              )}
            </button>
            <button
              type="button"
              tabIndex={-1}
              aria-label={`${env.name} actions`}
              onClick={(e) => openMenu({ x: e.clientX, y: e.clientY, entries: menuFor(env), label: `${env.name} actions` })}
              className="absolute top-1 right-1 hidden size-5 items-center justify-center rounded text-muted group-hover:flex hover:bg-raised hover:text-fg"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function WarningsFooter() {
  const warnings = useApp(selectWarnings);
  const [open, setOpen] = useState(false);
  if (warnings.length === 0) return null;

  return (
    <div className="shrink-0 border-t border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center gap-1.5 px-3 text-left text-warn hover:bg-hover"
      >
        <TriangleExclamationPoint className="size-3.5" />
        {warnings.length} {warnings.length === 1 ? "warning" : "warnings"}
      </button>
      {open && (
        <ul className="selectable max-h-48 overflow-auto px-3 pb-2 text-xs">
          {warnings.map((w, i) => (
            <li key={i} className="py-1">
              <div className="truncate font-mono text-muted">{w.path}</div>
              <div>{w.message}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
