import { create } from "zustand";
import { confirmDialog, ipc, pickFolder, toAppError } from "../lib/ipc";
import { isUnder, remapPath, withInheritedHeaders } from "../lib/http";
import type {
  AppError,
  EnvSummary,
  GitHost,
  NewItemKind,
  PanelLayout,
  RecentWorkspace,
  RequestDoc,
  RequestExample,
  Settings,
  Theme,
  TreeNode,
  Workspace,
  WorkspaceWarning,
} from "../lib/types";
import { ancestorPaths, baseName, findNode } from "../lib/utils";
import { toCurl } from "../lib/snippets";
import { exampleFromRequest, exampleFromResponse, responseExampleName, uniqueName } from "../lib/examples";
import { docKey, isDocDirty, useDocs, type DocKind } from "./docs";
import { dirtyKeys, isDirty, useEditors } from "./editors";
import { useRunner } from "./runner";
import { listen } from "@tauri-apps/api/event";

export type TabKind = "request" | DocKind | "git" | "runner";

export interface Tab {
  /**
   * Request tabs use the file path (or "scratch:<n>"); other tabs use
   * "container:<path>", "environment:<path>", "runner:<path>" or "workspace".
   */
  key: string;
  kind: TabKind;
  /** File, container or environment path; null for scratch and workspace tabs. */
  path: string | null;
  /** Request tabs: the index of the example shown instead of the request, if any. */
  example?: number | null;
}

export type InteropSource = "postman" | "bruno" | "curl";

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "upToDate"; currentVersion: string }
  | { status: "unavailable"; reason: string }
  | { status: "available"; version: string; currentVersion: string; notes: string | null; dismissed: boolean }
  | { status: "installing"; version: string; downloaded: number; total: number | null }
  | { status: "error"; message: string };

/** A folder the user chose that is not yet a workspace. */
export interface PendingInit {
  path: string;
  suggestedName: string;
  /** Why the dialog was shown: opening an existing folder, or creating a new workspace. */
  reason: "open" | "create";
}

export interface NamePrompt {
  title: string;
  label: string;
  initial: string;
  confirmLabel: string;
  resolve: (name: string | null) => void;
}

interface AppState {
  settings: Settings | null;
  workspace: Workspace | null;
  busy: boolean;
  error: AppError | null;
  pendingInit: PendingInit | null;

  tabs: Tab[];
  activeTab: string | null;
  expanded: Record<string, boolean>;
  /** Tab waiting for the user to save or discard its changes before closing. */
  pendingClose: string | null;
  /** Bumped whenever something a request inherits may have changed. */
  contextVersion: number;

  paletteOpen: boolean;
  settingsOpen: boolean;
  snippetOpen: boolean;
  cloneOpen: boolean;
  importOpen: boolean;
  /** Postman/Bruno/cURL import dialog. */
  interopImport: InteropSource | null;
  /** Collection or folder being exported. */
  exportTarget: string | null;
  /** Collection being compared with a new version of its OpenAPI spec. */
  specSync: string | null;
  update: UpdateState;
  namePrompt: NamePrompt | null;
  /** Item being moved with the "Move to…" dialog. */
  moving: string | null;

  loadSettings: () => Promise<void>;
  setTheme: (theme: Theme) => Promise<void>;
  savePanelLayout: (groupId: string, layout: PanelLayout) => Promise<void>;

  openWorkspaceWithPicker: () => Promise<void>;
  createWorkspaceWithPicker: () => Promise<void>;
  openWorkspaceAt: (path: string) => Promise<void>;
  confirmInit: (name: string) => Promise<void>;
  cancelInit: () => void;
  reloadWorkspace: () => Promise<void>;
  closeWorkspace: () => Promise<void>;
  removeRecent: (path: string) => Promise<void>;

  selectEnvironment: (path: string | null) => Promise<void>;
  createEnvironment: () => Promise<void>;
  deleteEnvironment: (path: string) => Promise<void>;

  createItem: (kind: NewItemKind, parent: string | null) => Promise<void>;
  renameItem: (path: string) => Promise<void>;
  duplicateItem: (path: string) => Promise<void>;
  moveItem: (path: string, parent: string) => Promise<void>;
  reorderItem: (path: string, direction: "up" | "down") => Promise<void>;
  deleteItem: (path: string) => Promise<void>;
  setMoving: (path: string | null) => void;

  toggleExpanded: (path: string, open?: boolean) => void;
  openRequest: (path: string) => void;
  /** Opens a request's tab showing one of its examples. */
  openExample: (path: string, index: number) => void;
  /** Switches a request tab from an example back to the request. */
  closeExample: (path: string) => void;
  /** Saves the request and its last response as a new example (asks for a name). */
  saveResponseAsExample: (path: string) => Promise<void>;
  /** Adds an example of the request as it is now, with a response to fill in. */
  addExample: (path: string) => Promise<void>;
  renameExample: (path: string, index: number) => Promise<void>;
  duplicateExample: (path: string, index: number) => Promise<void>;
  deleteExample: (path: string, index: number) => Promise<void>;
  openDoc: (kind: DocKind, path: string | null) => void;
  openGit: () => void;
  /** Opens the collection runner for a collection or folder. */
  openRunner: (path: string) => void;
  /** Trusts (or stops trusting) the open workspace's scripts. */
  setTrust: (trusted: boolean) => Promise<void>;
  /** Forgets the variables scripts have set in this workspace. */
  clearRuntimeVariables: () => Promise<void>;
  /** Re-reads the tree and clean editors after files changed on disk (e.g. a pull). */
  refreshFromDisk: () => Promise<void>;
  newScratchRequest: () => void;
  closeTab: (key: string) => void;
  resolvePendingClose: (choice: "save" | "discard" | "cancel") => Promise<void>;
  setActiveTab: (key: string) => void;
  saveTab: (key: string) => Promise<boolean>;
  saveActive: () => Promise<void>;
  sendTab: (key: string) => void;
  sendActive: () => void;

  askName: (opts: Omit<NamePrompt, "resolve">) => Promise<string | null>;
  /** Tells open editors to re-inspect (something they inherit changed). */
  bumpContext: () => void;
  setPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setSnippetOpen: (open: boolean) => void;
  setCloneOpen: (open: boolean) => void;
  setImportOpen: (open: boolean) => void;
  setInteropImport: (source: InteropSource | null) => void;
  setExportTarget: (path: string | null) => void;
  setSpecSync: (path: string | null) => void;
  /** Checks for an update; `manual` checks also report "up to date" and errors. */
  checkForUpdates: (manual: boolean) => Promise<void>;
  installUpdate: () => Promise<void>;
  dismissUpdate: () => void;
  setSkipUpdateChecks: (skip: boolean) => Promise<void>;
  /** Opens a new scratch request filled in from an import. */
  newScratchFrom: (doc: Partial<RequestDoc>) => void;
  /** Shows a reloaded workspace (after an import) and refreshes editors' context. */
  applyWorkspace: (workspace: Workspace) => void;
  /** Copies a request as a cURL command (with its effective auth). */
  copyAsCurl: (path: string) => Promise<void>;
  /** Shows a newly imported collection: refreshes the tree and expands it. */
  showImported: (workspace: Workspace, collectionPath: string) => void;
  dismissError: () => void;
  showError: (error: AppError) => void;
}

/** Tabs and expansion state reset whenever a different workspace is opened. */
const freshWorkspaceView = { tabs: [] as Tab[], activeTab: null, expanded: {}, pendingClose: null, moving: null };

let scratchCounter = 0;

export function isTabDirty(key: string): boolean {
  return isDirty(useEditors.getState().editors[key]) || isDocDirty(useDocs.getState().docs[key]);
}

function dirtyCount(): number {
  const docs = useDocs.getState().docs;
  return dirtyKeys(useEditors.getState().editors).length + Object.keys(docs).filter((k) => isDocDirty(docs[k])).length;
}

/**
 * Asks before an action that would throw away unsaved edits.
 * Resolves true if there is nothing to lose or the user agreed.
 */
export async function confirmDiscardAll(action: string): Promise<boolean> {
  const count = dirtyCount();
  if (count === 0) return true;
  const what = count === 1 ? "1 tab has" : `${count} tabs have`;
  return confirmDialog(`${what} unsaved changes. ${action} anyway and discard them?`, "Unsaved changes", "Discard changes");
}

/** The selected environment for the open workspace, if it still exists. */
export function selectedEnvironment(s: Pick<AppState, "settings" | "workspace">): EnvSummary | null {
  const ws = s.workspace;
  if (!ws) return null;
  const path = s.settings?.selectedEnvironments?.[ws.path];
  return ws.environments.find((e) => e.path === path) ?? null;
}

export const useApp = create<AppState>((set, get) => {
  /** Runs an async action with a busy flag and uniform error handling. */
  async function run(action: () => Promise<void>) {
    set({ busy: true, error: null });
    try {
      await action();
    } catch (err) {
      set({ error: toAppError(err) });
    } finally {
      set({ busy: false });
    }
  }

  const bump = () => set((s) => ({ contextVersion: s.contextVersion + 1 }));

  function resetEditors() {
    useEditors.getState().reset();
    useDocs.getState().reset();
    useRunner.getState().reset();
  }

  function showWorkspace(workspace: Workspace, settings?: Settings) {
    const sameWorkspace = get().workspace?.path === workspace.path;
    if (!sameWorkspace) resetEditors();
    set({
      workspace,
      ...(settings ? { settings } : {}),
      ...(sameWorkspace ? {} : freshWorkspaceView),
      pendingInit: null,
    });
    bump();
  }

  /** True if switching to `path` would drop the current workspace's tabs. */
  const switchingAway = (path: string) => !!get().workspace && get().workspace?.path !== path;

  function removeTab(key: string) {
    useEditors.getState().remove(key);
    useDocs.getState().remove(key);
    useRunner.getState().remove(key);
    set((s) => {
      const index = s.tabs.findIndex((t) => t.key === key);
      if (index === -1) return {};
      const tabs = s.tabs.filter((t) => t.key !== key);
      let activeTab = s.activeTab;
      if (activeTab === key) {
        // Activate the neighbour, preferring the tab to the right.
        activeTab = (tabs[index] ?? tabs[index - 1])?.key ?? null;
      }
      return { tabs, activeTab, pendingClose: s.pendingClose === key ? null : s.pendingClose };
    });
  }

  /** Points tabs, editors and expansion state at an item's new path. */
  function applyRemap(from: string, to: string) {
    if (from === to) return;
    useEditors.getState().remap(from, to);
    useDocs.getState().remap(from, to);
    const remapKey = (key: string) => {
      const sep = key.indexOf(":");
      if (sep > 0 && !key.startsWith("collections")) {
        const prefix = key.slice(0, sep + 1);
        return prefix + remapPath(key.slice(sep + 1), from, to);
      }
      return remapPath(key, from, to);
    };
    for (const t of get().tabs) {
      if (t.kind === "runner" && remapKey(t.key) !== t.key) useRunner.getState().remap(t.key, remapKey(t.key));
    }
    set((s) => ({
      tabs: s.tabs.map((t) => ({ ...t, key: remapKey(t.key), path: t.path ? remapPath(t.path, from, to) : null })),
      activeTab: s.activeTab ? remapKey(s.activeTab) : null,
      pendingClose: s.pendingClose ? remapKey(s.pendingClose) : null,
      expanded: Object.fromEntries(Object.entries(s.expanded).map(([k, v]) => [remapPath(k, from, to), v])),
    }));
  }

  /** Closes every tab for `path` and anything inside it. */
  function closeTabsUnder(path: string) {
    for (const t of get().tabs.filter((t) => t.path && isUnder(t.path, path))) removeTab(t.key);
  }

  function openTab(tab: Tab) {
    set((s) => ({ tabs: s.tabs.some((t) => t.key === tab.key) ? s.tabs : [...s.tabs, tab], activeTab: tab.key }));
  }

  const ws = () => {
    const w = get().workspace;
    if (!w) throw { kind: "invalidInput", message: "No workspace is open." } satisfies AppError;
    return w;
  };

  /** The request as the user sees it: the open editor's draft, else the file. */
  async function currentRequest(path: string): Promise<RequestDoc> {
    const editor = useEditors.getState().editors[path];
    return editor?.status === "ready" ? editor.draft : ipc.readRequest(ws().path, path);
  }

  /**
   * Changes a request's example list and writes it to the file straight
   * away (like renaming a tree item), leaving any other unsaved edits to the
   * request as they are.
   */
  async function changeExamples(path: string, change: (list: RequestExample[]) => RequestExample[]) {
    const workspacePath = ws().path;
    const onDisk = await ipc.readRequest(workspacePath, path);
    const saved = await ipc.saveRequest(workspacePath, path, { ...onDisk, examples: change(onDisk.examples) });
    useEditors.getState().applyExamples(path, change, saved.examples);
    set({ workspace: await ipc.reloadWorkspace(workspacePath) });
  }

  const setTabExample = (path: string, example: (current: number | null) => number | null) =>
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.key !== path || t.kind !== "request") return t;
        const current = t.example ?? null;
        const next = example(current);
        return next === current ? t : { ...t, example: next };
      }),
    }));

  async function askExampleName(title: string, initial: string, taken: string[], confirmLabel: string) {
    const name = await get().askName({ title, label: "Name", initial, confirmLabel });
    return name === null ? null : uniqueName(name, taken);
  }

  /** Adds `example` (named by the user) to the request and shows it. */
  async function addNamedExample(path: string, doc: RequestDoc, title: string, build: (name: string) => RequestExample, initial: string) {
    const taken = doc.examples.map((e) => e.name);
    const name = await askExampleName(title, uniqueName(initial, taken), taken, "Save");
    if (!name) return;
    await run(async () => {
      const example = build(name);
      await changeExamples(path, (list) => [...list, example]);
      const examples = useEditors.getState().editors[path]?.draft.examples ?? doc.examples;
      get().openExample(path, Math.max(0, examples.length - 1));
    });
  }

  return {
    settings: null,
    workspace: null,
    busy: false,
    error: null,
    pendingInit: null,
    ...freshWorkspaceView,
    contextVersion: 0,
    paletteOpen: false,
    settingsOpen: false,
    snippetOpen: false,
    cloneOpen: false,
    importOpen: false,
    interopImport: null,
    exportTarget: null,
    specSync: null,
    update: { status: "idle" },
    namePrompt: null,

    loadSettings: () =>
      run(async () => {
        const settings = await ipc.getSettings();
        set({ settings });
        // Plan §14.1: check at startup unless turned off; never install without asking.
        if (!settings.skipUpdateChecks) void get().checkForUpdates(false);
      }),

    setTheme: (theme) =>
      run(async () => {
        set({ settings: await ipc.updateSettings({ theme }) });
      }),

    savePanelLayout: async (groupId, layout) => {
      // Layout persistence is best-effort; failures are not worth interrupting the user.
      try {
        set({ settings: await ipc.updateSettings({ panelLayout: { groupId, layout } }) });
      } catch (err) {
        console.warn("Could not save panel layout", err);
      }
    },

    openWorkspaceWithPicker: async () => {
      const path = await pickFolder("Open workspace folder");
      if (path) await get().openWorkspaceAt(path);
    },

    createWorkspaceWithPicker: async () => {
      const path = await pickFolder("Choose a folder for the new workspace");
      if (path) set({ pendingInit: { path, suggestedName: baseName(path), reason: "create" } });
    },

    openWorkspaceAt: async (path) => {
      if (switchingAway(path) && !(await confirmDiscardAll("Open another workspace"))) return;
      await run(async () => {
        try {
          const { workspace, settings } = await ipc.openWorkspace(path);
          showWorkspace(workspace, settings);
        } catch (err) {
          const appError = toAppError(err);
          if (appError.kind === "notAWorkspace") {
            // Plan §8.1: opening a folder without api-client.json offers to initialize it.
            set({ pendingInit: { path, suggestedName: baseName(path), reason: "open" } });
            return;
          }
          throw appError;
        }
      });
    },

    confirmInit: async (name) => {
      const pending = get().pendingInit;
      if (!pending) return;
      if (switchingAway(pending.path) && !(await confirmDiscardAll("Open another workspace"))) return;
      await run(async () => {
        try {
          const { workspace, settings } = await ipc.initWorkspace(pending.path, name);
          showWorkspace(workspace, settings);
        } catch (err) {
          const appError = toAppError(err);
          if (appError.kind === "alreadyAWorkspace") {
            // The folder became (or already was) a workspace: just open it.
            set({ pendingInit: null });
            const { workspace, settings } = await ipc.openWorkspace(pending.path);
            showWorkspace(workspace, settings);
            return;
          }
          throw appError;
        }
      });
    },

    cancelInit: () => set({ pendingInit: null }),

    reloadWorkspace: () =>
      run(async () => {
        const current = get().workspace;
        if (!current) return;
        const workspace = await ipc.reloadWorkspace(current.path);
        // Drop tabs whose files are gone, unless they hold unsaved edits.
        const exists = (t: Tab) => {
          if (!t.path) return true;
          if (t.kind === "environment") return workspace.environments.some((e) => e.path === t.path);
          return !!findNode(workspace.collections, t.path);
        };
        const gone = get().tabs.filter((t) => !exists(t) && !isTabDirty(t.key));
        for (const t of gone) removeTab(t.key);
        set({ workspace });
        bump();
      }),

    closeWorkspace: async () => {
      if (!(await confirmDiscardAll("Close the workspace"))) return;
      resetEditors();
      set({ workspace: null, ...freshWorkspaceView });
    },

    removeRecent: (path) =>
      run(async () => {
        set({ settings: await ipc.removeRecentWorkspace(path) });
      }),

    selectEnvironment: (path) =>
      run(async () => {
        const settings = await ipc.updateSettings({
          selectedEnvironment: { workspacePath: ws().path, environmentPath: path },
        });
        set({ settings });
        bump();
      }),

    createEnvironment: async () => {
      const name = await get().askName({ title: "New environment", label: "Name", initial: "", confirmLabel: "Create" });
      if (!name) return;
      await run(async () => {
        const change = await ipc.createEnvironment(ws().path, name);
        set({ workspace: change.workspace });
        if (!selectedEnvironment(get())) await get().selectEnvironment(change.path);
        get().openDoc("environment", change.path);
      });
    },

    deleteEnvironment: async (path) => {
      const env = get().workspace?.environments.find((e) => e.path === path);
      const ok = await confirmDialog(
        `Move the environment "${env?.name ?? path}" to the trash? Its secret values are deleted from this computer's credential store.`,
        "Delete environment",
        "Move to trash",
      );
      if (!ok) return;
      await run(async () => {
        const workspace = await ipc.deleteEnvironment(ws().path, path);
        closeTabsUnder(path);
        set({ workspace });
        if (get().settings?.selectedEnvironments?.[workspace.path] === path) await get().selectEnvironment(null);
        bump();
      });
    },

    createItem: async (kind, parent) => {
      const titles = { collection: "New collection", folder: "New folder", request: "New request" };
      const name = await get().askName({ title: titles[kind], label: "Name", initial: "", confirmLabel: "Create" });
      if (!name) return;
      await run(async () => {
        const change = await ipc.createItem(ws().path, kind, parent, name);
        set({ workspace: change.workspace });
        if (parent) get().toggleExpanded(parent, true);
        if (kind === "request") get().openRequest(change.path);
        else get().toggleExpanded(change.path, true);
      });
    },

    renameItem: async (path) => {
      const node = findNode(get().workspace?.collections ?? [], path);
      const name = await get().askName({ title: "Rename", label: "Name", initial: node?.name ?? "", confirmLabel: "Rename" });
      // Renaming to the same name still runs: it renames the file to match
      // the name if they differ (for example after a hand edit).
      if (!name) return;
      await run(async () => {
        const change = await ipc.renameItem(ws().path, path, name);
        applyRemap(path, change.path);
        set({ workspace: change.workspace });
        // Open editors hold the name they loaded; without this, their next
        // save would write the old name back.
        useEditors.getState().setName(change.path, name);
        useDocs.getState().setName(docKey("container", change.path), name);
        bump();
      });
    },

    duplicateItem: (path) =>
      run(async () => {
        const change = await ipc.duplicateItem(ws().path, path);
        set({ workspace: change.workspace });
        if (change.path.endsWith(".request.json")) get().openRequest(change.path);
      }),

    moveItem: (path, parent) =>
      run(async () => {
        set({ moving: null });
        const change = await ipc.moveItem(ws().path, path, parent);
        applyRemap(path, change.path);
        set({ workspace: change.workspace });
        get().toggleExpanded(parent, true);
        bump();
      }),

    reorderItem: (path, direction) =>
      run(async () => {
        set({ workspace: await ipc.reorderItem(ws().path, path, direction) });
      }),

    deleteItem: async (path) => {
      const node = findNode(get().workspace?.collections ?? [], path);
      const what = node?.kind === "request" ? "request" : node?.kind === "folder" ? "folder and everything in it" : "collection and everything in it";
      const ok = await confirmDialog(`Move the ${what} "${node?.name ?? path}" to the trash?`, "Delete", "Move to trash");
      if (!ok) return;
      await run(async () => {
        const workspace = await ipc.deleteItem(ws().path, path);
        closeTabsUnder(path);
        set({ workspace });
        bump();
      });
    },

    setMoving: (moving) => set({ moving }),

    toggleExpanded: (path, open) =>
      set((s) => ({ expanded: { ...s.expanded, [path]: open ?? !s.expanded[path] } })),

    openRequest: (path) => {
      set((s) => {
        const expanded = { ...s.expanded };
        for (const p of ancestorPaths(path)) expanded[p] = true;
        return { expanded };
      });
      openTab({ key: path, kind: "request", path });
      setTabExample(path, () => null);
    },

    openExample: (path, index) => {
      get().openRequest(path);
      setTabExample(path, () => index);
    },

    closeExample: (path) => setTabExample(path, () => null),

    saveResponseAsExample: async (path) => {
      const editor = useEditors.getState().editors[path];
      const response = editor?.response;
      if (!editor || editor.status !== "ready" || !response) return;
      // Name and snapshot the request as it was when the response arrived.
      const doc = editor.draft;
      await addNamedExample(path, doc, "Save response as example", (name) => exampleFromResponse(doc, response, name), responseExampleName(response));
    },

    addExample: async (path) => {
      let doc: RequestDoc;
      try {
        doc = await currentRequest(path);
      } catch (err) {
        set({ error: toAppError(err) });
        return;
      }
      await addNamedExample(path, doc, "New example", (name) => exampleFromRequest(doc, name), "Example");
    },

    renameExample: async (path, index) => {
      const doc = await currentRequest(path).catch(() => null);
      const current = doc?.examples[index];
      if (!doc || !current) return;
      const taken = doc.examples.filter((_, i) => i !== index).map((e) => e.name);
      const name = await askExampleName("Rename example", current.name, taken, "Rename");
      if (!name || name === current.name) return;
      await run(() => changeExamples(path, (list) => list.map((e, i) => (i === index ? { ...e, name } : e))));
    },

    duplicateExample: (path, index) =>
      run(async () => {
        const doc = await currentRequest(path);
        const source = doc.examples[index];
        if (!source) return;
        const name = uniqueName(`${source.name} copy`, doc.examples.map((e) => e.name));
        // The copy takes the example as shown, including unsaved edits.
        await changeExamples(path, (list) => [...list.slice(0, index + 1), { ...source, name }, ...list.slice(index + 1)]);
        get().openExample(path, index + 1);
      }),

    deleteExample: async (path, index) => {
      const doc = await currentRequest(path).catch(() => null);
      const current = doc?.examples[index];
      if (!current) return;
      const ok = await confirmDialog(`Delete the example "${current.name}"? This changes the request file straight away.`, "Delete example", "Delete");
      if (!ok) return;
      await run(async () => {
        await changeExamples(path, (list) => list.filter((_, i) => i !== index));
        setTabExample(path, (shown) => (shown === null || shown < index ? shown : shown === index ? null : shown - 1));
      });
    },

    openDoc: (kind, path) => openTab({ key: docKey(kind, path), kind, path }),

    openGit: () => openTab({ key: "git", kind: "git", path: null }),

    openRunner: (path) => {
      const key = `runner:${path}`;
      useRunner.getState().ensure(key);
      openTab({ key, kind: "runner", path });
    },

    setTrust: async (trusted) => {
      const workspace = get().workspace;
      if (!workspace) return;
      if (trusted) {
        const ok = await confirmDialog(
          `Scripts in "${workspace.name}" will run when you send requests or run collections. They can read your variables and secrets in this workspace and send them in requests.\n\nOnly trust workspaces whose scripts you have reviewed or whose authors you trust.`,
          "Trust this workspace?",
          "Trust and run scripts",
        );
        if (!ok) return;
      }
      await run(async () => {
        set({ settings: await ipc.setWorkspaceTrust(workspace.path, trusted) });
      });
    },

    clearRuntimeVariables: () =>
      run(async () => {
        await ipc.clearRuntimeVariables(ws().path);
        bump();
      }),

    refreshFromDisk: async () => {
      const workspace = get().workspace;
      if (!workspace) return;
      await get().reloadWorkspace();
      // Editors without unsaved changes show what's now on disk; ones with
      // unsaved changes keep the user's edits.
      const editors = useEditors.getState().editors;
      for (const [key, editor] of Object.entries(editors)) {
        if (editor.filePath && editor.status === "ready" && !isDirty(editor)) {
          try {
            const doc = await ipc.readRequest(workspace.path, editor.filePath);
            useEditors.setState((s) => ({
              editors: s.editors[key] && !isDirty(s.editors[key]) ? { ...s.editors, [key]: { ...s.editors[key], saved: doc, draft: doc } } : s.editors,
            }));
          } catch {
            // Gone from disk: reloadWorkspace already closed or kept the tab.
          }
        }
      }
      const docs = useDocs.getState().docs;
      for (const [key, doc] of Object.entries(docs)) {
        if (!isDocDirty(doc)) await useDocs.getState().reload(key, workspace.path);
      }
      bump();
    },

    newScratchRequest: () => {
      const key = `scratch:${++scratchCounter}`;
      useEditors.getState().openScratch(key);
      openTab({ key, kind: "request", path: null });
    },

    closeTab: (key) => {
      if (isTabDirty(key)) {
        set({ pendingClose: key, activeTab: key });
        return;
      }
      removeTab(key);
    },

    resolvePendingClose: async (choice) => {
      const key = get().pendingClose;
      if (!key) return;
      if (choice === "cancel") {
        set({ pendingClose: null });
        return;
      }
      if (choice === "save") {
        set({ pendingClose: null });
        if (!(await get().saveTab(key))) return; // the editor shows the error
        const current = get().tabs.find((t) => t.key === key) ? key : get().activeTab;
        if (current) removeTab(current);
        return;
      }
      removeTab(key);
    },

    setActiveTab: (key) => set({ activeTab: key }),

    saveTab: async (key) => {
      const workspace = get().workspace;
      const tab = get().tabs.find((t) => t.key === key);
      if (!workspace || !tab) return false;
      if (tab.kind === "request") {
        const ok = await useEditors.getState().save(key, workspace.path);
        if (ok) {
          // The tree shows request names and methods.
          set({ workspace: await ipc.reloadWorkspace(workspace.path) });
          bump();
        }
        return ok;
      }
      const result = await useDocs.getState().save(key, workspace.path);
      if (!result.ok) return false;
      if (result.newPath && tab.path) applyRemap(tab.path, result.newPath);
      set({ workspace: result.workspace ?? (await ipc.reloadWorkspace(workspace.path)) });
      if (tab.kind === "environment" && result.newPath && tab.path === get().settings?.selectedEnvironments?.[workspace.path]) {
        await get().selectEnvironment(result.newPath);
      }
      bump();
      return true;
    },

    saveActive: async () => {
      const { activeTab } = get();
      if (activeTab) await get().saveTab(activeTab);
    },

    sendTab: (key) => {
      const workspace = get().workspace;
      if (!workspace) return;
      const ctx = { workspacePath: workspace.path, environmentPath: selectedEnvironment(get())?.path ?? null };
      const editors = useEditors.getState();
      const editor = editors.editors[key];
      if (editor?.draft.protocol === "websocket") {
        // Send connects first; once open it sends the message.
        if (editor.ws?.status === "open") void editors.sendMessage(key);
        else void editors.connect(key, ctx);
        return;
      }
      void editors.send(key, ctx);
    },

    sendActive: () => {
      const { activeTab } = get();
      if (activeTab && get().tabs.find((t) => t.key === activeTab)?.kind === "request") get().sendTab(activeTab);
    },

    bumpContext: bump,

    askName: (opts) =>
      new Promise((resolve) => {
        get().namePrompt?.resolve(null);
        set({
          namePrompt: {
            ...opts,
            resolve: (name) => {
              set({ namePrompt: null });
              resolve(name?.trim() ? name.trim() : null);
            },
          },
        });
      }),

    setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
    setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
    setSnippetOpen: (snippetOpen) => set({ snippetOpen }),
    setCloneOpen: (cloneOpen) => set({ cloneOpen }),
    setImportOpen: (importOpen) => set({ importOpen }),
    setInteropImport: (interopImport) => set({ interopImport }),
    setExportTarget: (exportTarget) => set({ exportTarget }),
    setSpecSync: (specSync) => set({ specSync }),

    checkForUpdates: async (manual) => {
      const current = get().update.status;
      if (current === "checking" || current === "installing") return;
      set({ update: { status: "checking" } });
      try {
        const r = await ipc.updates.check();
        if (r.status === "available") {
          set({ update: { status: "available", version: r.version, currentVersion: r.currentVersion, notes: r.notes, dismissed: false } });
        } else if (r.status === "upToDate") {
          set({ update: manual ? { status: "upToDate", currentVersion: r.currentVersion } : { status: "idle" } });
        } else {
          set({ update: manual ? { status: "unavailable", reason: r.reason } : { status: "idle" } });
        }
      } catch (err) {
        // Background checks fail quietly (offline etc.).
        set({ update: manual ? { status: "error", message: toAppError(err).message } : { status: "idle" } });
      }
    },

    installUpdate: async () => {
      const u = get().update;
      if (u.status !== "available") return;
      if (!(await confirmDiscardAll("Install the update and restart"))) return;
      set({ update: { status: "installing", version: u.version, downloaded: 0, total: null } });
      const stop = await listen<{ downloaded: number; total: number | null }>("update-progress", (e) => {
        const cur = get().update;
        if (cur.status === "installing") set({ update: { ...cur, downloaded: e.payload.downloaded, total: e.payload.total } });
      });
      try {
        await ipc.updates.install(); // restarts the app on success
      } catch (err) {
        set({ update: { status: "error", message: toAppError(err).message } });
      } finally {
        stop();
      }
    },

    dismissUpdate: () => {
      const u = get().update;
      if (u.status === "available") set({ update: { ...u, dismissed: true } });
    },

    setSkipUpdateChecks: (skip) =>
      run(async () => {
        set({ settings: await ipc.updateSettings({ skipUpdateChecks: skip }) });
      }),

    newScratchFrom: (doc) => {
      get().newScratchRequest();
      const key = get().activeTab;
      if (key) useEditors.getState().update(key, (d) => ({ ...d, ...doc }));
    },

    applyWorkspace: (workspace) => {
      set({ workspace });
      bump();
    },

    copyAsCurl: (path) =>
      run(async () => {
        const workspace = ws();
        const editor = useEditors.getState().editors[path];
        const doc = editor?.status === "ready" ? editor.draft : await ipc.readRequest(workspace.path, path);
        const inspection = await ipc.inspectRequest(
          workspace.path,
          { requestPath: path, environmentPath: selectedEnvironment(get())?.path ?? null },
          doc.variables,
          doc.auth,
        );
        await navigator.clipboard.writeText(toCurl(withInheritedHeaders(doc, inspection.inheritedHeaders), inspection.auth.effective.auth));
      }),
    showImported: (workspace, collectionPath) => {
      set((s) => ({ workspace, expanded: { ...s.expanded, [collectionPath]: true } }));
      bump();
    },
    dismissError: () => set({ error: null }),
    showError: (error) => set({ error }),
  };
});

// Selectors must return stable references: Zustand compares snapshots by
// identity, so a fresh `[]` on every call causes an infinite render loop.
const NO_RECENT: RecentWorkspace[] = [];
const NO_WARNINGS: WorkspaceWarning[] = [];
const NO_ENVIRONMENTS: EnvSummary[] = [];
const NO_GIT_HOSTS: GitHost[] = [];

export const selectRecent = (s: AppState) => s.settings?.recentWorkspaces ?? NO_RECENT;
export const selectWarnings = (s: AppState) => s.workspace?.warnings ?? NO_WARNINGS;
export const selectEnvironments = (s: AppState) => s.workspace?.environments ?? NO_ENVIRONMENTS;
export const selectGitHosts = (s: AppState) => s.settings?.gitHosts ?? NO_GIT_HOSTS;
const NO_SSH_KEYS: string[] = [];
export const selectSshKeys = (s: AppState) => s.settings?.sshKeys ?? NO_SSH_KEYS;
/** Whether the open workspace's scripts may run. */
export const selectTrusted = (s: AppState) =>
  !!s.workspace && (s.settings?.trustedWorkspaces ?? []).some((p) => samePath(p, s.workspace!.path));

/** Windows paths are case-insensitive, as in the Rust side. */
function samePath(a: string, b: string): boolean {
  return /^[a-z]:[\\/]/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Looks up the tree node for a path, or `null` if it has disappeared. */
export function nodeForPath(workspace: Workspace | null, path: string | null): TreeNode | null {
  if (!workspace || !path) return null;
  return findNode(workspace.collections, path);
}
