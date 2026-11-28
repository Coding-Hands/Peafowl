import { create } from "zustand";
import { confirmDialog, ipc, pickFolder, toAppError } from "../lib/ipc";
import type {
  AppError,
  PanelLayout,
  RecentWorkspace,
  Settings,
  Theme,
  TreeNode,
  Workspace,
  WorkspaceWarning,
} from "../lib/types";
import { ancestorPaths, baseName, findNode } from "../lib/utils";
import { dirtyKeys, isDirty, useEditors } from "./editors";

export interface Tab {
  /** File tabs use the request's workspace-relative path; scratch tabs use "scratch:<n>". */
  key: string;
  /** Workspace-relative file path, or null for a scratch request. */
  filePath: string | null;
}

/** A folder the user chose that is not yet a workspace. */
export interface PendingInit {
  path: string;
  suggestedName: string;
  /** Why the dialog was shown: opening an existing folder, or creating a new workspace. */
  reason: "open" | "create";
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

  paletteOpen: boolean;
  settingsOpen: boolean;
  snippetOpen: boolean;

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

  toggleExpanded: (path: string, open?: boolean) => void;
  openRequest: (path: string) => void;
  newScratchRequest: () => void;
  closeTab: (key: string) => void;
  resolvePendingClose: (choice: "save" | "discard" | "cancel") => Promise<void>;
  setActiveTab: (key: string) => void;
  saveActive: () => Promise<void>;
  sendActive: () => void;

  setPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setSnippetOpen: (open: boolean) => void;
  dismissError: () => void;
  showError: (error: AppError) => void;
}

/** Tabs and expansion state reset whenever a different workspace is opened. */
const freshWorkspaceView = { tabs: [] as Tab[], activeTab: null, expanded: {}, pendingClose: null };

let scratchCounter = 0;

/**
 * Asks before an action that would throw away unsaved request edits.
 * Resolves true if there is nothing to lose or the user agreed.
 */
export async function confirmDiscardAll(action: string): Promise<boolean> {
  const count = dirtyKeys(useEditors.getState().editors).length;
  if (count === 0) return true;
  const what = count === 1 ? "1 request has" : `${count} requests have`;
  return confirmDialog(`${what} unsaved changes. ${action} anyway and discard them?`, "Unsaved changes", "Discard changes");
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

  function showWorkspace(workspace: Workspace, settings?: Settings) {
    const sameWorkspace = get().workspace?.path === workspace.path;
    if (!sameWorkspace) useEditors.getState().reset();
    set({
      workspace,
      ...(settings ? { settings } : {}),
      ...(sameWorkspace ? {} : freshWorkspaceView),
      pendingInit: null,
    });
  }

  /** True if switching to `path` would drop the current workspace's tabs. */
  const switchingAway = (path: string) => !!get().workspace && get().workspace?.path !== path;

  function removeTab(key: string) {
    useEditors.getState().remove(key);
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

  return {
    settings: null,
    workspace: null,
    busy: false,
    error: null,
    pendingInit: null,
    ...freshWorkspaceView,
    paletteOpen: false,
    settingsOpen: false,
    snippetOpen: false,

    loadSettings: () =>
      run(async () => {
        set({ settings: await ipc.getSettings() });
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
        const editors = useEditors.getState().editors;
        // Drop tabs whose files are gone, unless they hold unsaved edits.
        const gone = get().tabs.filter(
          (t) => t.filePath && !findNode(workspace.collections, t.filePath) && !isDirty(editors[t.key]),
        );
        for (const t of gone) useEditors.getState().remove(t.key);
        const tabs = get().tabs.filter((t) => !gone.includes(t));
        const activeTab = tabs.some((t) => t.key === get().activeTab)
          ? get().activeTab
          : (tabs[0]?.key ?? null);
        set({ workspace, tabs, activeTab });
      }),

    closeWorkspace: async () => {
      if (!(await confirmDiscardAll("Close the workspace"))) return;
      useEditors.getState().reset();
      set({ workspace: null, ...freshWorkspaceView });
    },

    removeRecent: (path) =>
      run(async () => {
        set({ settings: await ipc.removeRecentWorkspace(path) });
      }),

    toggleExpanded: (path, open) =>
      set((s) => ({ expanded: { ...s.expanded, [path]: open ?? !s.expanded[path] } })),

    openRequest: (path) =>
      set((s) => {
        const expanded = { ...s.expanded };
        for (const p of ancestorPaths(path)) expanded[p] = true;
        const tabs = s.tabs.some((t) => t.key === path) ? s.tabs : [...s.tabs, { key: path, filePath: path }];
        return { tabs, activeTab: path, expanded };
      }),

    newScratchRequest: () => {
      const key = `scratch:${++scratchCounter}`;
      useEditors.getState().openScratch(key);
      set((s) => ({ tabs: [...s.tabs, { key, filePath: null }], activeTab: key }));
    },

    closeTab: (key) => {
      if (isDirty(useEditors.getState().editors[key])) {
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
        const workspace = get().workspace;
        const saved = workspace ? await useEditors.getState().save(key, workspace.path) : false;
        if (!saved) {
          // Keep the tab open; the editor shows the save error.
          set({ pendingClose: null });
          return;
        }
      }
      removeTab(key);
    },

    setActiveTab: (key) => set({ activeTab: key }),

    saveActive: async () => {
      const { activeTab, workspace } = get();
      if (activeTab && workspace) await useEditors.getState().save(activeTab, workspace.path);
    },

    sendActive: () => {
      const { activeTab } = get();
      if (activeTab) void useEditors.getState().send(activeTab);
    },

    setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
    setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
    setSnippetOpen: (snippetOpen) => set({ snippetOpen }),
    dismissError: () => set({ error: null }),
    showError: (error) => set({ error }),
  };
});

// Selectors must return stable references: Zustand compares snapshots by
// identity, so a fresh `[]` on every call causes an infinite render loop.
const NO_RECENT: RecentWorkspace[] = [];
const NO_WARNINGS: WorkspaceWarning[] = [];

export const selectRecent = (s: AppState) => s.settings?.recentWorkspaces ?? NO_RECENT;
export const selectWarnings = (s: AppState) => s.workspace?.warnings ?? NO_WARNINGS;

/** Looks up the tree node for a file path, or `null` if it has disappeared. */
export function nodeForPath(workspace: Workspace | null, path: string | null): TreeNode | null {
  if (!workspace || !path) return null;
  return findNode(workspace.collections, path);
}
