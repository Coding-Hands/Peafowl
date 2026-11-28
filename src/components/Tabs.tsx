import { useEffect } from "react";
import { Plus, X } from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { nodeForPath, useApp, type Tab } from "../store/app";
import { isDirty, useEditors } from "../store/editors";
import { cn, methodClass, methodLabel, shortcutLabel } from "../lib/utils";
import { RequestEditor } from "./RequestEditor";
import { ResponseViewer } from "./ResponseViewer";
import { Button, IconButton, Kbd } from "./ui";

const REQUEST_LAYOUT = "request";

/** Name and method for a tab, preferring live edits over what's on disk. */
function useTabLabel(tab: Tab) {
  const draft = useEditors((s) => s.editors[tab.key]?.draft);
  const node = useApp((s) => nodeForPath(s.workspace, tab.filePath));
  return {
    name: draft?.name ?? node?.name ?? tab.key,
    method: draft?.method ?? node?.method ?? null,
  };
}

export function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const newScratchRequest = useApp((s) => s.newScratchRequest);
  if (tabs.length === 0) return null;

  return (
    <div className="flex h-9 shrink-0 border-b border-line bg-surface">
      <div role="tablist" aria-label="Open requests" className="flex min-w-0 overflow-x-auto">
        {tabs.map((tab) => (
          <TabButton key={tab.key} tab={tab} />
        ))}
      </div>
      <IconButton label={`New request (${shortcutLabel("Mod+N")})`} onClick={newScratchRequest} className="m-1">
        <Plus className="size-4" />
      </IconButton>
    </div>
  );
}

function TabButton({ tab }: { tab: Tab }) {
  const active = useApp((s) => s.activeTab === tab.key);
  const setActiveTab = useApp((s) => s.setActiveTab);
  const closeTab = useApp((s) => s.closeTab);
  const dirty = useEditors((s) => isDirty(s.editors[tab.key]));
  const { name, method } = useTabLabel(tab);

  return (
    <div
      className={cn(
        "group flex max-w-56 min-w-0 shrink-0 items-center border-r border-line",
        active ? "bg-app" : "hover:bg-hover",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={() => setActiveTab(tab.key)}
        onAuxClick={(e) => e.button === 1 && closeTab(tab.key)}
        title={tab.filePath ?? "Scratch request (not saved)"}
        className="flex min-w-0 items-center gap-1.5 py-2 pr-1 pl-3"
      >
        <span className={cn("font-mono text-[10px] font-semibold", methodClass(method))}>{methodLabel(method)}</span>
        <span className={cn("truncate", !active && "text-muted", !tab.filePath && "italic")}>{name}</span>
      </button>
      <button
        type="button"
        aria-label={`Close ${name}${dirty ? " (unsaved changes)" : ""}`}
        onClick={() => closeTab(tab.key)}
        className="group/close mr-1 flex size-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
      >
        {dirty ? (
          <>
            <span className="size-2 rounded-full bg-fg group-hover/close:hidden" aria-hidden />
            <X className="hidden size-3.5 group-hover/close:block" />
          </>
        ) : (
          <X className={cn("size-3.5", !active && "opacity-0 group-hover:opacity-100 focus:opacity-100")} />
        )}
      </button>
    </div>
  );
}

export function TabContent() {
  const tab = useApp((s) => s.tabs.find((t) => t.key === s.activeTab) ?? null);
  const newScratchRequest = useApp((s) => s.newScratchRequest);

  if (!tab) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted">
        <p>Select a request from the sidebar, or start a new one.</p>
        <Button onClick={newScratchRequest}>
          <Plus className="size-4" />
          New request
        </Button>
        <p className="text-xs">
          <Kbd>{shortcutLabel("Mod+N")}</Kbd> new request · <Kbd>{shortcutLabel("Mod+K")}</Kbd> command palette
        </p>
      </div>
    );
  }
  // Keyed so each tab gets fresh local UI state (selected sections etc.).
  return <RequestPane key={tab.key} tab={tab} />;
}

function RequestPane({ tab }: { tab: Tab }) {
  const workspacePath = useApp((s) => s.workspace?.path);
  const editor = useEditors((s) => s.editors[tab.key]);
  const openFile = useEditors((s) => s.openFile);
  const savedLayout = useApp((s) => s.settings?.panelLayouts[REQUEST_LAYOUT]);
  const savePanelLayout = useApp((s) => s.savePanelLayout);

  useEffect(() => {
    if (tab.filePath && workspacePath) void openFile(tab.key, workspacePath, tab.filePath);
  }, [tab.key, tab.filePath, workspacePath, openFile]);

  if (!editor || editor.status === "loading") {
    return <div className="p-4 text-muted">Loading…</div>;
  }
  if (editor.status === "error") {
    return (
      <div className="p-4" role="alert">
        <h2 className="font-semibold text-danger">Could not open this request</h2>
        <p className="selectable mt-1">{editor.loadError?.message}</p>
        <p className="mt-2 text-xs text-muted">{tab.filePath}</p>
      </div>
    );
  }

  return (
    <Group
      id={REQUEST_LAYOUT}
      orientation="vertical"
      defaultLayout={savedLayout}
      onLayoutChanged={(layout, meta) => {
        if (meta.isUserInteraction) void savePanelLayout(REQUEST_LAYOUT, meta.requestedLayout ?? layout);
      }}
      className="h-full"
    >
      <Panel id="editor" defaultSize="45" minSize={160}>
        <RequestEditor tabKey={tab.key} editor={editor} />
      </Panel>
      <Separator />
      <Panel id="response" minSize={120} className="bg-app">
        <ResponseViewer tabKey={tab.key} editor={editor} />
      </Panel>
    </Group>
  );
}
