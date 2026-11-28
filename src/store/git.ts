import { create } from "zustand";
import { confirmDialog, ipc, toAppError } from "../lib/ipc";
import type { AppError, FileChange, GitCommit, GitOverview, SecretFinding } from "../lib/types";
import { useApp } from "./app";

export interface SelectedFile {
  path: string;
  staged: boolean;
  untracked: boolean;
}

type Op = "refresh" | "fetch" | "pull" | "push" | "merge" | "abort" | "commit" | "switch" | "stage" | "discard" | "init" | "clone";

interface GitState {
  overview: GitOverview | null;
  /** Show changes for the whole repository, not just the workspace folder. */
  allFiles: boolean;
  busy: Op | null;
  error: AppError | null;
  notice: string | null;
  selected: SelectedFile | null;
  diff: string | null;
  log: GitCommit[];
  /** Secret findings waiting for the user to confirm or cancel a commit. */
  pendingFindings: { message: string; findings: SecretFinding[] } | null;

  refresh: () => Promise<void>;
  setAllFiles: (all: boolean) => Promise<void>;
  select: (file: SelectedFile | null) => Promise<void>;
  stage: (paths: string[]) => Promise<void>;
  unstage: (paths: string[]) => Promise<void>;
  discard: (files: FileChange[]) => Promise<void>;
  commit: (message: string, confirmed?: boolean) => Promise<boolean>;
  cancelCommit: () => void;
  fetch: () => Promise<void>;
  pull: () => Promise<void>;
  push: () => Promise<void>;
  mergeUpstream: () => Promise<void>;
  abortMerge: () => Promise<void>;
  switchBranch: (name: string, create: boolean) => Promise<void>;
  init: () => Promise<void>;
  cancel: () => void;
  dismiss: () => void;
  reset: () => void;
}

const workspacePath = () => useApp.getState().workspace?.path ?? null;

export const isStaged = (f: FileChange) => !f.untracked && !f.conflicted && f.index !== ".";
export const isUnstaged = (f: FileChange) => f.untracked || (!f.conflicted && f.worktree !== ".");

export const useGit = create<GitState>((set, get) => {
  /**
   * Runs an operation with a busy flag. `changesFiles` operations re-read
   * the workspace afterwards (a pull or switch can change request files).
   */
  async function op(kind: Op, action: (ws: string) => Promise<void>, changesFiles = false) {
    const ws = workspacePath();
    if (!ws || get().busy) return;
    set({ busy: kind, error: null, notice: null });
    try {
      await action(ws);
    } catch (err) {
      const e = toAppError(err);
      if (e.kind !== "cancelled") set({ error: e });
    } finally {
      set({ busy: null });
      if (changesFiles) await useApp.getState().refreshFromDisk();
      await get().refresh();
    }
  }

  return {
    overview: null,
    allFiles: false,
    busy: null,
    error: null,
    notice: null,
    selected: null,
    diff: null,
    log: [],
    pendingFindings: null,

    refresh: async () => {
      const ws = workspacePath();
      if (!ws) return;
      try {
        const overview = await ipc.git.overview(ws, get().allFiles);
        const log = overview.repo ? await ipc.git.log(ws, get().allFiles) : [];
        set({ overview, log });
        // Keep the diff in sync, or clear it if the file is no longer changed.
        const sel = get().selected;
        if (sel) {
          const still = overview.repo?.status.files.find(
            (f) => f.path === sel.path && (sel.staged ? isStaged(f) : isUnstaged(f)),
          );
          if (still) set({ diff: await ipc.git.diff(ws, sel.path, sel.staged, sel.untracked) });
          else set({ selected: null, diff: null });
        }
      } catch (err) {
        set({ error: toAppError(err) });
      }
    },

    setAllFiles: async (allFiles) => {
      set({ allFiles });
      await get().refresh();
    },

    select: async (file) => {
      const ws = workspacePath();
      set({ selected: file, diff: null });
      if (!file || !ws) return;
      try {
        set({ diff: await ipc.git.diff(ws, file.path, file.staged, file.untracked) });
      } catch (err) {
        set({ error: toAppError(err) });
      }
    },

    stage: (paths) => op("stage", (ws) => ipc.git.stage(ws, paths)),
    unstage: (paths) => op("stage", (ws) => ipc.git.unstage(ws, paths)),

    discard: async (files) => {
      if (!files.length) return;
      const what = files.length === 1 ? `"${files[0].path}"` : `${files.length} files`;
      const ok = await confirmDialog(
        `Discard your changes to ${what}? Edits to tracked files are lost; new files are moved to the trash.`,
        "Discard changes",
        "Discard",
      );
      if (!ok) return;
      await op(
        "discard",
        (ws) =>
          ipc.git.discard(
            ws,
            files.filter((f) => !f.untracked).map((f) => f.path),
            files.filter((f) => f.untracked).map((f) => f.path),
          ),
        true,
      );
    },

    commit: async (message, confirmed = false) => {
      let committed = false;
      await op("commit", async (ws) => {
        const result = await ipc.git.commit(ws, message, confirmed);
        if (result.outcome === "needsConfirmation") {
          set({ pendingFindings: { message, findings: result.findings } });
        } else {
          set({ pendingFindings: null, notice: `Committed ${result.short}.` });
          committed = true;
        }
      });
      return committed;
    },

    cancelCommit: () => set({ pendingFindings: null }),

    fetch: () => op("fetch", (ws) => ipc.git.fetch(ws)),
    pull: () =>
      op("pull", async (ws) => {
        await ipc.git.pull(ws);
        set({ notice: "Up to date with the remote." });
      }, true),
    push: () =>
      op("push", async (ws) => {
        await ipc.git.push(ws);
        set({ notice: "Pushed." });
      }),
    mergeUpstream: () =>
      op("merge", async (ws) => {
        const conflicts = await ipc.git.mergeUpstream(ws);
        // With conflicts, the merge banner explains what to do next.
        set({ notice: conflicts ? null : "Merged the remote changes. Push when you're ready." });
      }, true),
    abortMerge: async () => {
      const ok = await confirmDialog("Abort the merge and return to the state before it?", "Abort merge", "Abort merge");
      if (ok) await op("abort", (ws) => ipc.git.abortMerge(ws), true);
    },
    switchBranch: (name, create) => op("switch", (ws) => ipc.git.switchBranch(ws, name, create), true),
    init: () => op("init", (ws) => ipc.git.init(ws)),

    cancel: () => void ipc.git.cancel(),
    dismiss: () => set({ error: null, notice: null }),
    reset: () => set({ overview: null, selected: null, diff: null, log: [], error: null, notice: null, pendingFindings: null }),
  };
});
