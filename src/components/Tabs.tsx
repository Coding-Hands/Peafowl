import { useEffect } from "react";
import { Folder, GitBranch, Layers, Play, Plus, Settings2, SlidersHorizontal, X } from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { nodeForPath, selectedEnvironment, useApp, type Tab } from "../store/app";
import { isDocDirty, useDocs } from "../store/docs";
import { isDirty, useEditors } from "../store/editors";
import type { ContainerDoc } from "../lib/types";
import type { EnvDraft } from "../store/docs";
import { cn, methodClass, methodLabel, shortcutLabel } from "../lib/utils";
import { ContainerEditor, EnvironmentEditor, WorkspaceSettingsEditor } from "./DocEditors";
import { ExampleEditor } from "./ExampleEditor";
import { GitPanel } from "./GitPanel";
import { RequestEditor } from "./RequestEditor";
import { RunnerPanel } from "./RunnerPanel";
import { ResponseViewer } from "./ResponseViewer";
import { Button, IconButton, Kbd } from "./ui";

const REQUEST_LAYOUT = "request";

/** Name and leading badge for a tab, preferring live edits over disk. */
function useTabLabel(tab: Tab): { name: string; badge: React.ReactNode } {
  const draft = useEditors((s) => s.editors[tab.key]?.draft);
  const doc = useDocs((s) => s.docs[tab.key]?.draft);
  const node = useApp((s) => nodeForPath(s.workspace, tab.path));
  const env = useApp((s) => s.workspace?.environments.find((e) => e.path === tab.path));

  switch (tab.kind) {
    case "request": {
      const method = draft ? (draft.protocol === "websocket" ? "WS" : draft.method) : (node?.method ?? null);
      const name = draft?.name ?? node?.name ?? tab.key;
      const example = tab.example != null ? (draft?.examples[tab.example] ?? null) : null;
      return {
        name: example ? `${name} › ${example.name}` : name,
        badge: <span className={cn("font-mono text-[10px] font-semibold", methodClass(method))}>{methodLabel(method)}</span>,
      };
    }
    case "container": {
      const Icon = node?.kind === "folder" ? Folder : Layers;
      return {
        name: (doc as ContainerDoc | null)?.name ?? node?.name ?? tab.path ?? "",
        badge: <Icon className="size-3.5 text-muted" />,
      };
    }
    case "environment":
      return {
        name: (doc as EnvDraft | null)?.name ?? env?.name ?? tab.path ?? "",
        badge: <SlidersHorizontal className="size-3.5 text-muted" />,
      };
    case "workspace":
      return {
        name: "Workspace settings",
        badge: <Settings2 className="size-3.5 text-muted" />,
      };
    case "git":
      return { name: "Source control", badge: <GitBranch className="size-3.5 text-muted" /> };
    case "runner":
      return { name: `Run ${node?.name ?? tab.path ?? ""}`, badge: <Play className="size-3.5 text-muted" /> };
  }
}

export function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const newScratchRequest = useApp((s) => s.newScratchRequest);
  if (tabs.length === 0) return null;

  return (
    <div className="flex h-9 shrink-0 border-b border-line bg-surface">
      <div role="tablist" aria-label="Open tabs" className="flex min-w-0 overflow-x-auto">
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
  const requestDirty = useEditors((s) => isDirty(s.editors[tab.key]));
  const docDirty = useDocs((s) => isDocDirty(s.docs[tab.key]));
  const dirty = requestDirty || docDirty;
  const { name, badge } = useTabLabel(tab);
  const scratch = tab.kind === "request" && !tab.path;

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
        title={tab.path ?? (scratch ? "Scratch request (not saved)" : name)}
        className="flex min-w-0 items-center gap-1.5 py-2 pr-1 pl-3"
      >
        {badge}
        <span className={cn("truncate", !active && "text-muted", scratch && "italic")}>{name}</span>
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
  switch (tab.kind) {
    case "request":
      return <RequestPane key={tab.key} tab={tab} />;
    case "container":
      return <ContainerEditor key={tab.key} tab={tab} />;
    case "environment":
      return <EnvironmentEditor key={tab.key} tab={tab} />;
    case "workspace":
      return <WorkspaceSettingsEditor key={tab.key} tab={tab} />;
    case "git":
      return <GitPanel />;
    case "runner":
      return <RunnerPanel key={tab.key} tab={tab} />;
  }
}

function RequestPane({ tab }: { tab: Tab }) {
  const workspacePath = useApp((s) => s.workspace?.path);
  const environmentPath = useApp((s) => selectedEnvironment(s)?.path ?? null);
  const contextVersion = useApp((s) => s.contextVersion);
  const editor = useEditors((s) => s.editors[tab.key]);
  const openFile = useEditors((s) => s.openFile);
  const inspect = useEditors((s) => s.inspect);
  const savedLayout = useApp((s) => s.settings?.panelLayouts[REQUEST_LAYOUT]);
  const savePanelLayout = useApp((s) => s.savePanelLayout);
  const ready = editor?.status === "ready";
  // Inspection depends on the request's variables and its own auth.
  const variablesKey = ready ? JSON.stringify([editor.draft.variables, editor.draft.auth]) : "";

  useEffect(() => {
    if (tab.path && workspacePath) void openFile(tab.key, workspacePath, tab.path);
  }, [tab.key, tab.path, workspacePath, openFile]);

  // Refresh variables in scope and inherited headers when anything they
  // depend on changes (debounced while typing request variables).
  useEffect(() => {
    if (!ready || !workspacePath) return;
    const timer = setTimeout(() => void inspect(tab.key, { workspacePath, environmentPath }), 250);
    return () => clearTimeout(timer);
  }, [ready, tab.key, tab.path, workspacePath, environmentPath, contextVersion, variablesKey, inspect]);

  if (!editor || editor.status === "loading") {
    return <div className="p-4 text-muted">Loading…</div>;
  }
  if (editor.status === "error") {
    return (
      <div className="p-4" role="alert">
        <h2 className="font-semibold text-danger">Could not open this request</h2>
        <p className="selectable mt-1">{editor.loadError?.message}</p>
        <p className="mt-2 text-xs text-muted">{tab.path}</p>
      </div>
    );
  }
  if (tab.example != null && editor.draft.examples[tab.example]) {
    return <ExampleEditor key={tab.example} tabKey={tab.key} editor={editor} index={tab.example} />;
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
