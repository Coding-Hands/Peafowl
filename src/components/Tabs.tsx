import { X } from "lucide-react";
import { nodeForPath, useApp } from "../store/app";
import { cn, methodClass, methodLabel, shortcutLabel } from "../lib/utils";
import { Kbd } from "./ui";

export function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const activeTab = useApp((s) => s.activeTab);
  const workspace = useApp((s) => s.workspace);
  const setActiveTab = useApp((s) => s.setActiveTab);
  const closeTab = useApp((s) => s.closeTab);

  if (tabs.length === 0) return null;

  return (
    <div role="tablist" aria-label="Open requests" className="flex h-9 shrink-0 overflow-x-auto border-b border-line bg-surface">
      {tabs.map((tab) => {
        const node = nodeForPath(workspace, tab.path);
        const active = tab.path === activeTab;
        return (
          <div
            key={tab.path}
            className={cn(
              "group flex max-w-56 min-w-0 shrink-0 items-center border-r border-line",
              active ? "bg-app" : "hover:bg-hover",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.path)}
              onAuxClick={(e) => e.button === 1 && closeTab(tab.path)}
              className="flex min-w-0 items-center gap-1.5 py-2 pr-1 pl-3"
            >
              <span className={cn("font-mono text-[10px] font-semibold", methodClass(node?.method ?? null))}>
                {methodLabel(node?.method ?? null)}
              </span>
              <span className={cn("truncate", !active && "text-muted")}>{node?.name ?? tab.path}</span>
            </button>
            <button
              type="button"
              aria-label={`Close ${node?.name ?? "tab"}`}
              onClick={() => closeTab(tab.path)}
              className={cn(
                "mr-1 rounded p-0.5 text-muted hover:bg-hover hover:text-fg",
                !active && "opacity-0 group-hover:opacity-100 focus:opacity-100",
              )}
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Content for the active tab. In M1 this is a read-only summary; the request
 * editor and response viewer arrive in M2.
 */
export function TabContent() {
  const activeTab = useApp((s) => s.activeTab);
  const node = useApp((s) => nodeForPath(s.workspace, s.activeTab));

  if (!activeTab) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
        <p>Select a request from the sidebar.</p>
        <p className="text-xs">
          <Kbd>{shortcutLabel("Mod+K")}</Kbd> command palette
        </p>
      </div>
    );
  }

  if (!node) {
    return <div className="p-6 text-muted">This request no longer exists on disk.</div>;
  }

  return (
    <div role="tabpanel" className="flex h-full flex-col overflow-auto">
      <div className="flex items-center gap-2 border-b border-line bg-surface px-4 py-3">
        <span className={cn("font-mono text-xs font-semibold", methodClass(node.method))}>
          {node.method ?? "—"}
        </span>
        <span className="selectable min-w-0 flex-1 truncate font-mono text-[13px]">
          {node.url ?? <span className="text-muted">No URL</span>}
        </span>
      </div>
      <div className="p-4">
        <h2 className="text-base font-semibold">{node.name}</h2>
        <dl className="selectable mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted">File</dt>
          <dd className="font-mono break-all">{node.path}</dd>
          <dt className="text-muted">ID</dt>
          <dd className="font-mono">{node.id ?? "—"}</dd>
        </dl>
        <p className="mt-6 rounded-md border border-dashed border-line p-3 text-muted">
          The request editor and response viewer arrive in milestone M2.
        </p>
      </div>
    </div>
  );
}
