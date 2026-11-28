import { create } from "zustand";
import { ipc, pickFolder, toAppError } from "../lib/ipc";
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

export interface Tab {
  /** Workspace-relative path of the request; also the tab key. */
  path: string;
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

  paletteOpen: boolean;
  settingsOpen: boolean;

  loadSettings: () => Promise<void>;
  setTheme: (theme: Theme) => Promise<void>;
  savePanelLayout: (groupId: string, layout: PanelLayout) => Promise<void>;

  openWorkspaceWithPicker: () => Promise<void>;
  createWorkspaceWithPicker: () => Promise<void>;
  openWorkspaceAt: (path: string) => Promise<void>;
  confirmInit: (name: string) => Promise<void>;
  cancelInit: () => void;
  reloadWorkspace: () => Promise<void>;
  closeWorkspace: () => void;
  removeRecent: (path: string) => Promise<void>;

  toggleExpanded: (path: string, open?: boolean) => void;
  openRequest: (path: string) => void;
  closeTab: (path: string) => void;
  setActiveTab: (path: string) => void;

  setPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  dismissError: () => void;
}

/** Tabs and expansion state reset whenever a different workspace is opened. */
const freshWorkspaceView = { tabs: [] as Tab[], activeTab: null, expanded: {} };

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
    set({
      workspace,
      ...(settings ? { settings } : {}),
      ...(sameWorkspace ? {} : freshWorkspaceView),
      pendingInit: null,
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

    openWorkspaceAt: (path) =>
      run(async () => {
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
      }),

    confirmInit: (name) =>
      run(async () => {
        const pending = get().pendingInit;
        if (!pending) return;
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
      }),

    cancelInit: () => set({ pendingInit: null }),

    reloadWorkspace: () =>
      run(async () => {
        const current = get().workspace;
        if (!current) return;
        const workspace = await ipc.reloadWorkspace(current.path);
        // Drop tabs whose requests no longer exist on disk.
        const tabs = get().tabs.filter((t) => findNode(workspace.collections, t.path));
        const activeTab = tabs.some((t) => t.path === get().activeTab)
          ? get().activeTab
          : (tabs[0]?.path ?? null);
        set({ workspace, tabs, activeTab });
      }),

    closeWorkspace: () => set({ workspace: null, ...freshWorkspaceView }),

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
        const tabs = s.tabs.some((t) => t.path === path) ? s.tabs : [...s.tabs, { path }];
        return { tabs, activeTab: path, expanded };
      }),

    closeTab: (path) =>
      set((s) => {
        const index = s.tabs.findIndex((t) => t.path === path);
        if (index === -1) return {};
        const tabs = s.tabs.filter((t) => t.path !== path);
        let activeTab = s.activeTab;
        if (activeTab === path) {
          // Activate the neighbour, preferring the tab to the right.
          activeTab = (tabs[index] ?? tabs[index - 1])?.path ?? null;
        }
        return { tabs, activeTab };
      }),

    setActiveTab: (path) => set({ activeTab: path }),

    setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
    setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
    dismissError: () => set({ error: null }),
  };
});

// Selectors must return stable references: Zustand compares snapshots by
// identity, so a fresh `[]` on every call causes an infinite render loop.
const NO_RECENT: RecentWorkspace[] = [];
const NO_WARNINGS: WorkspaceWarning[] = [];

export const selectRecent = (s: AppState) => s.settings?.recentWorkspaces ?? NO_RECENT;
export const selectWarnings = (s: AppState) => s.workspace?.warnings ?? NO_WARNINGS;

/** Looks up the tree node for a tab, or `null` if it has disappeared. */
export function nodeForPath(workspace: Workspace | null, path: string | null): TreeNode | null {
  if (!workspace || !path) return null;
  return findNode(workspace.collections, path);
}
