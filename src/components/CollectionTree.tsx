import { useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, Folder, Layers, TriangleExclamationPoint } from "lucide-react";
import { selectWarnings, useApp } from "../store/app";
import type { TreeNode } from "../lib/types";
import { cn, methodClass, methodLabel } from "../lib/utils";

const INDENT_PX = 12;

/**
 * Collection navigation. Follows the WAI-ARIA tree pattern: Up/Down move,
 * Right expands or enters, Left collapses or goes to the parent, Enter opens,
 * Home/End jump to the ends.
 */
export function CollectionTree() {
  const workspace = useApp((s) => s.workspace);
  const ref = useRef<HTMLDivElement>(null);
  if (!workspace) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLElement>("[data-tree-item]") ?? [],
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index === -1) return;
    const current = items[index];
    const focus = (el: HTMLElement | undefined) => {
      if (!el) return;
      e.preventDefault();
      el.focus();
    };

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
          current.click();
        } else if (current.getAttribute("aria-expanded") === "true") {
          focus(items[index + 1]);
        }
        return;
      case "ArrowLeft": {
        if (current.getAttribute("aria-expanded") === "true") {
          e.preventDefault();
          current.click();
          return;
        }
        const parent = current.dataset.parent;
        if (parent) focus(items.find((el) => el.dataset.path === parent));
        return;
      }
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center px-3 text-xs font-semibold tracking-wide text-muted uppercase">
        Collections
      </div>
      <div
        ref={ref}
        role="tree"
        aria-label="Collections"
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-auto pb-2"
      >
        {workspace.collections.length === 0 ? (
          <EmptyCollections />
        ) : (
          workspace.collections.map((node) => (
            <TreeItem key={node.path} node={node} depth={0} parent={null} />
          ))
        )}
      </div>
      <WarningsFooter />
    </div>
  );
}

function TreeItem({ node, depth, parent }: { node: TreeNode; depth: number; parent: string | null }) {
  const expanded = useApp((s) => !!s.expanded[node.path]);
  const isActive = useApp((s) => s.activeTab === node.path);
  const toggleExpanded = useApp((s) => s.toggleExpanded);
  const openRequest = useApp((s) => s.openRequest);
  const isContainer = node.kind !== "request";

  return (
    <div role="none">
      <button
        type="button"
        role="treeitem"
        data-tree-item
        data-path={node.path}
        data-parent={parent ?? undefined}
        aria-expanded={isContainer ? expanded : undefined}
        aria-selected={isActive}
        aria-level={depth + 1}
        title={node.url ?? node.name}
        onClick={() => (isContainer ? toggleExpanded(node.path) : openRequest(node.path))}
        style={{ paddingLeft: 8 + depth * INDENT_PX }}
        className={cn(
          "flex h-7 w-full items-center gap-1.5 pr-2 text-left hover:bg-hover",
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
          <span
            className={cn(
              "w-10 shrink-0 text-right font-mono text-[10px] font-semibold",
              methodClass(node.method),
            )}
          >
            {methodLabel(node.method)}
          </span>
        )}
        <span className="truncate">{node.name}</span>
      </button>
      {isContainer && expanded && (
        <div role="group">
          {node.children.length === 0 ? (
            <div
              className="h-7 pr-2 leading-7 text-muted italic"
              style={{ paddingLeft: 8 + (depth + 1) * INDENT_PX + 20 }}
            >
              Empty
            </div>
          ) : (
            node.children.map((child) => (
              <TreeItem key={child.path} node={child} depth={depth + 1} parent={node.path} />
            ))
          )}
        </div>
      )}
    </div>
  );
}

function EmptyCollections() {
  return (
    <div className="px-3 py-2 text-muted">
      <p>No collections yet.</p>
      <p className="mt-1 text-xs">
        Each folder in <code className="font-mono">collections/</code> is a collection. Creating
        requests in the app arrives with the request editor (M2–M3).
      </p>
    </div>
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
