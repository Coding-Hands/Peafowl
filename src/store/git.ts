import { create } from "zustand";
import { confirmDialog, ipc, toAppError } from "../lib/ipc";
import type { AppError, CommitOutcome, FileChange, GitCommit, GitOverview, SecretFinding } from "../lib/types";
import { useApp, type Tab } from "./app";

export interface SelectedFile {
  path: string;
  staged: boolean;
  untracked: boolean;
}

type Op =
  | "refresh"
  | "fetch"
  | "pull"
  | "push"
  | "sync"
  | "merge"
  | "abort"
  | "commit"
  | "switch"
  | "stage"
  | "discard"
  | "init"
  | "clone"
  | "remote"
  | "branch"
  | "stash";

const LOG_PAGE = 50;

/** A commit offered right after saving (Save and commit). */
export interface QuickCommit {
  /** The changed files the save wrote (repository-relative); staged on commit. */
  files: FileChange[];
  /** Suggested message; the user can edit it. */
  message: string;
  /** How many files are already staged for other reasons; they're committed too. */
  otherStaged: number;
}

/**
 * The workspace-relative paths a tab's save writes: an exact file, or with
 * `tree` a whole directory (a renamed collection or folder moves everything in it).
 */
export function savedTargets(tab: Pick<Tab, "kind" | "path">): { path: string; tree: boolean }[] {
  const p = tab.path;
  switch (tab.kind) {
    case "request":
      return p ? [{ path: p, tree: false }] : [];
    case "environment":
      return p ? [{ path: p, tree: false }] : [];
    case "container":
      return p
        ? [
            { path: `${p}/_collection.json`, tree: false },
            { path: `${p}/_folder.json`, tree: false },
          ]
        : [];
    case "workspace":
      return [{ path: "api-client.json", tree: false }];
    default:
      return [];
  }
}

/**
 * The changed files a save touched. `before` and `after` are the tab as it
 * was and is: a rename moves the file (or a container's whole directory), so
 * both the old and new locations count.
 */
export function filesForSave(
  files: FileChange[],
  workspacePrefix: string,
  before: Pick<Tab, "kind" | "path">,
  after: Pick<Tab, "kind" | "path">,
): FileChange[] {
  const targets = [...savedTargets(before), ...savedTargets(after)];
  if (before.kind === "container" && before.path && after.path && before.path !== after.path) {
    targets.push({ path: before.path, tree: true }, { path: after.path, tree: true });
  }
  const toRepo = (p: string) => (workspacePrefix ? `${workspacePrefix}/${p}` : p);
  const hits = (path: string) =>
    targets.some((t) => {
      const target = toRepo(t.path);
      return path === target || (t.tree && path.startsWith(`${target}/`));
    });
  return files.filter((f) => !f.conflicted && (hits(f.path) || (f.origPath !== null && hits(f.origPath))));
}

/** A commit message for a save, e.g. "Update List products". */
export function suggestMessage(tab: Pick<Tab, "kind" | "path">, files: FileChange[]): string {
  const added = files.length > 0 && files.every((f) => f.untracked || f.index === "A");
  const verb = added ? "Add" : "Update";
  const base = (tab.path ?? "").split("/").pop() ?? "";
  switch (tab.kind) {
    case "request":
      return `${verb} ${base.replace(/\.request\.json$/, "")}`;
    case "environment":
      return `${verb} ${base.replace(/\.json$/, "")} environment`;
    case "container":
      return `${verb} ${base}`;
    default:
      return "Update workspace settings";
  }
}

interface GitState {
  overview: GitOverview | null;
  /** Show changes for the whole repository, not just the workspace folder. */
  allFiles: boolean;
  busy: Op | null;
  error: AppError | null;
  notice: string | null;
  selected: SelectedFile | null;
  diff: string | null;
  /** Hash of the commit shown in the diff pane (instead of a changed file). */
  selectedCommit: string | null;
  log: GitCommit[];
  /** The last history page was shorter than a full page. */
  logComplete: boolean;
  /** Secret findings waiting for the user to confirm or cancel a commit. */
  pendingFindings: { message: string; amend: boolean; findings: SecretFinding[] } | null;
  /** The Branches dialog is open. */
  branchesOpen: boolean;
  /** The Remotes dialog is open. */
  remotesOpen: boolean;
  /** The "Publish branch to" dialog is open (no upstream, several remotes). */
  publishOpen: boolean;
  /** The Save and commit dialog, after a save that changed files. */
  quickCommit: QuickCommit | null;
  /** A short confirmation shown in the top bar ("Committed 1a2b3c4."), cleared after a few seconds. */
  flash: string | null;
  /** The Git identity dialog (from the top bar) is open. */
  identityOpen: boolean;

  refresh: () => Promise<void>;
  setAllFiles: (all: boolean) => Promise<void>;
  select: (file: SelectedFile | null) => Promise<void>;
  stage: (paths: string[]) => Promise<void>;
  unstage: (paths: string[]) => Promise<void>;
  discard: (files: FileChange[]) => Promise<void>;
  /**
   * Commits the staged files. `stageFirst` stages those paths in the same
   * operation first (committing with nothing staged commits every change).
   */
  commit: (message: string, confirmed?: boolean, amend?: boolean, stageFirst?: string[]) => Promise<boolean>;
  selectCommit: (hash: string | null) => Promise<void>;
  loadMoreLog: () => Promise<void>;
  cancelCommit: () => void;
  fetch: () => Promise<void>;
  pull: () => Promise<void>;
  /** Pushes; a branch without an upstream is published to `remote` (or the default remote). */
  push: (remote?: string | null) => Promise<void>;
  /** Pulls (fast-forward) if the branch is behind, then pushes if it's ahead. */
  sync: () => Promise<void>;
  setUpstream: (upstream: string) => Promise<void>;
  setRemotesOpen: (open: boolean) => void;
  setPublishOpen: (open: boolean) => void;
  /** Remote management for the Remotes dialog: errors are returned, not shown in the panel. */
  addRemote: (name: string, url: string) => Promise<AppError | null>;
  updateRemote: (name: string, newName: string | null, url: string | null) => Promise<AppError | null>;
  removeRemote: (name: string) => Promise<AppError | null>;
  mergeUpstream: () => Promise<void>;
  abortMerge: () => Promise<void>;
  /** With `track` ("origin/x"), creates local branch `name` tracking it. */
  switchBranch: (name: string, create: boolean, track?: string | null) => Promise<void>;
  setBranchesOpen: (open: boolean) => void;
  /** Branch management for the Branches dialog: errors are returned, not shown in the panel. */
  deleteBranch: (name: string) => Promise<AppError | null>;
  renameBranch: (oldName: string, newName: string) => Promise<AppError | null>;
  deleteRemoteBranch: (remoteBranch: string) => Promise<AppError | null>;
  mergeBranch: (name: string) => Promise<AppError | null>;
  stash: () => Promise<void>;
  applyStash: (index: number, pop: boolean) => Promise<void>;
  dropStash: (index: number) => Promise<void>;
  /** Keeps one side of a conflicted file ("ours" is the current branch). */
  resolveConflict: (path: string, side: "ours" | "theirs") => Promise<void>;
  markResolved: (path: string) => Promise<void>;
  openFile: (path: string) => Promise<void>;
  init: () => Promise<void>;
  /**
   * Saves the active tab, then offers to commit just the files that save
   * changed. Without Git, a repository or any change, it only saves.
   */
  saveAndCommit: () => Promise<void>;
  /** Stages the Save and commit files and commits them with `message`. */
  confirmQuickCommit: (message: string) => Promise<void>;
  cancelQuickCommit: () => void;
  setIdentityOpen: (open: boolean) => void;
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

  /** Like `op`, but returns the error to the caller (a dialog) instead of showing it in the panel. */
  async function quiet(
    action: (ws: string) => Promise<void>,
    kind: Op = "remote",
    changesFiles = false,
  ): Promise<AppError | null> {
    const ws = workspacePath();
    if (!ws) return null;
    if (get().busy) return { kind: "git", message: "Wait for the current Git operation to finish." };
    set({ busy: kind, error: null, notice: null });
    try {
      await action(ws);
      return null;
    } catch (err) {
      const e = toAppError(err);
      return e.kind === "cancelled" ? null : e;
    } finally {
      set({ busy: null });
      if (changesFiles) await useApp.getState().refreshFromDisk();
      await get().refresh();
    }
  }

  const currentBranch = () => get().overview?.repo?.branches.current ?? "the current branch";

  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const showFlash = (flash: string) => {
    clearTimeout(flashTimer);
    set({ flash });
    flashTimer = setTimeout(() => set({ flash: null }), 4000);
  };

  return {
    overview: null,
    allFiles: false,
    busy: null,
    error: null,
    notice: null,
    selected: null,
    diff: null,
    selectedCommit: null,
    log: [],
    logComplete: true,
    pendingFindings: null,
    branchesOpen: false,
    remotesOpen: false,
    publishOpen: false,
    quickCommit: null,
    flash: null,
    identityOpen: false,

    refresh: async () => {
      const ws = workspacePath();
      if (!ws) return;
      try {
        const overview = await ipc.git.overview(ws, get().allFiles);
        // Keep as many history entries as were loaded ("Load more").
        const limit = Math.max(LOG_PAGE, get().log.length);
        const log = overview.repo ? await ipc.git.log(ws, get().allFiles, 0, limit) : [];
        set({ overview, log, logComplete: log.length < limit });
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
      set({ selected: file, selectedCommit: null, diff: null });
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

    commit: async (message, confirmed = false, amend = false, stageFirst = []) => {
      let committed = false;
      await op("commit", async (ws) => {
        if (stageFirst.length) await ipc.git.stage(ws, stageFirst);
        const result = await ipc.git.commit(ws, message, confirmed, amend);
        if (result.outcome === "needsConfirmation") {
          set({ pendingFindings: { message, amend, findings: result.findings } });
        } else {
          set({ pendingFindings: null, notice: `${amend ? "Amended" : "Committed"} ${result.short}.` });
          committed = true;
        }
      });
      return committed;
    },

    selectCommit: async (hash) => {
      const ws = workspacePath();
      set({ selectedCommit: hash, selected: null, diff: null });
      if (!hash || !ws) return;
      try {
        const diff = await ipc.git.show(ws, hash);
        if (get().selectedCommit === hash) set({ diff });
      } catch (err) {
        set({ error: toAppError(err) });
      }
    },

    loadMoreLog: async () => {
      const ws = workspacePath();
      if (!ws) return;
      try {
        const more = await ipc.git.log(ws, get().allFiles, get().log.length, LOG_PAGE);
        set({ log: [...get().log, ...more], logComplete: more.length < LOG_PAGE });
      } catch (err) {
        set({ error: toAppError(err) });
      }
    },

    cancelCommit: () => set({ pendingFindings: null }),

    fetch: () => op("fetch", (ws) => ipc.git.fetch(ws)),
    pull: () =>
      op("pull", async (ws) => {
        await ipc.git.pull(ws);
        set({ notice: "Up to date with the remote." });
      }, true),
    push: (remote = null) =>
      op("push", async (ws) => {
        await ipc.git.push(ws, remote);
        set({ notice: "Pushed." });
      }),
    sync: () =>
      op(
        "sync",
        async (ws) => {
          const st = get().overview?.repo?.status;
          if (!st?.upstream) return;
          // A pull that can't fast-forward fails with gitDiverged, which offers a merge.
          if (st.behind) await ipc.git.pull(ws);
          if (st.ahead) await ipc.git.push(ws, null);
          set({ notice: `In sync with ${st.upstream}.` });
        },
        true,
      ),
    setUpstream: (upstream) =>
      op("remote", async (ws) => {
        await ipc.git.setUpstream(ws, upstream);
        set({ notice: `This branch now tracks ${upstream}.` });
      }),
    setRemotesOpen: (remotesOpen) => set({ remotesOpen }),
    setPublishOpen: (publishOpen) => set({ publishOpen }),
    addRemote: async (name, url) => {
      const err = await quiet((ws) => ipc.git.addRemote(ws, name, url));
      // Fetch right away: it shows the remote's branches and checks the URL and credentials.
      if (!err) void get().fetch();
      return err;
    },
    updateRemote: (name, newName, url) => quiet((ws) => ipc.git.updateRemote(ws, name, newName, url)),
    removeRemote: (name) => quiet((ws) => ipc.git.removeRemote(ws, name)),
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
    switchBranch: (name, create, track = null) =>
      op("switch", (ws) => ipc.git.switchBranch(ws, name, create, track), true),
    setBranchesOpen: (branchesOpen) => set({ branchesOpen }),
    deleteBranch: async (name) => {
      const err = await quiet((ws) => ipc.git.deleteBranch(ws, name, false), "branch");
      if (err?.kind !== "gitNotMerged") return err;
      const ok = await confirmDialog(`${err.message}\n\nDelete it anyway?`, "Delete branch", "Delete anyway");
      return ok ? quiet((ws) => ipc.git.deleteBranch(ws, name, true), "branch") : null;
    },
    renameBranch: (oldName, newName) => quiet((ws) => ipc.git.renameBranch(ws, oldName, newName), "branch"),
    deleteRemoteBranch: async (remoteBranch) => {
      const slash = remoteBranch.indexOf("/");
      const [remote, name] = [remoteBranch.slice(0, slash), remoteBranch.slice(slash + 1)];
      const ok = await confirmDialog(
        `Delete the branch "${name}" on the remote "${remote}"? This affects everyone who uses that remote.`,
        "Delete remote branch",
        "Delete",
      );
      if (!ok) return null;
      const err = await quiet((ws) => ipc.git.deleteRemoteBranch(ws, remote, name), "push");
      if (!err) set({ notice: `Deleted ${name} on ${remote}.` });
      return err;
    },
    mergeBranch: async (name) => {
      const into = currentBranch();
      let conflicts = false;
      const err = await quiet(
        async (ws) => {
          conflicts = await ipc.git.mergeBranch(ws, name);
        },
        "merge",
        true,
      );
      // With conflicts, the merge banner explains what to do next.
      if (!err && !conflicts) set({ notice: `Merged ${name} into ${into}.` });
      return err;
    },
    stash: () =>
      op(
        "stash",
        async (ws) => {
          const stashed = await ipc.git.stashPush(ws, "");
          set({ notice: stashed ? "Stashed your changes. Restore them from Stashes when you're ready." : "There's nothing to stash." });
        },
        true,
      ),
    applyStash: (index, pop) =>
      op(
        "stash",
        async (ws) => {
          const conflicts = await ipc.git.stashApply(ws, index, pop);
          set({
            notice: conflicts
              ? "The stash conflicts with your current files. Resolve the conflicts below; the stash is kept until you drop it."
              : pop
                ? "Restored the stash and removed it from the list."
                : "Applied the stash. It's still in the list.",
          });
        },
        true,
      ),
    resolveConflict: (path, side) => op("stage", (ws) => ipc.git.resolveConflict(ws, path, side), true),
    markResolved: (path) => op("stage", (ws) => ipc.git.markResolved(ws, path)),
    openFile: async (path) => {
      const ws = workspacePath();
      if (!ws) return;
      try {
        await ipc.git.openFile(ws, path);
      } catch (err) {
        set({ error: toAppError(err) });
      }
    },
    dropStash: async (index) => {
      const ok = await confirmDialog("Delete this stash? Its changes are lost.", "Drop stash", "Drop");
      if (ok) await op("stash", (ws) => ipc.git.stashDrop(ws, index));
    },
    init: () => op("init", (ws) => ipc.git.init(ws)),

    saveAndCommit: async () => {
      const app = useApp.getState();
      const before = app.tabs.find((t) => t.key === app.activeTab);
      if (!app.workspace || !before || savedTargets(before).length === 0) return;
      if (get().busy) {
        app.showError({ kind: "git", message: "Wait for the current Git operation to finish." });
        return;
      }
      if (!(await app.saveTab(before.key))) return; // the editor shows why
      // A rename re-keys the tab; it stays the active one.
      const now = useApp.getState();
      const active = now.tabs.find((t) => t.key === now.activeTab);
      const after = active?.kind === before.kind ? active : before;

      await get().refresh();
      const overview = get().overview;
      const repo = overview?.repo;
      const notCommitted = (why: string) => now.showError({ kind: "git", message: `Saved. ${why}` });
      if (!overview?.version) return notCommitted("Git isn't installed, so nothing was committed.");
      if (!repo) return notCommitted("This workspace isn't in a Git repository, so nothing was committed.");
      if (repo.status.merging) {
        return notCommitted("A merge is in progress. Finish or abort it in Source control before committing.");
      }
      if (!repo.identity.name || !repo.identity.email) {
        set({ identityOpen: true });
        return;
      }
      const files = filesForSave(repo.status.files, repo.workspacePrefix, before, after);
      if (!files.length) {
        showFlash("Saved. Nothing new to commit.");
        return;
      }
      const own = new Set(files.map((f) => f.path));
      const otherStaged = repo.status.files.filter((f) => isStaged(f) && !own.has(f.path)).length + repo.otherStaged;
      set({ quickCommit: { files, message: suggestMessage(after, files), otherStaged } });
    },

    confirmQuickCommit: async (message) => {
      const quick = get().quickCommit;
      const ws = workspacePath();
      if (!quick || !ws || !message.trim() || get().busy) return;
      set({ quickCommit: null, busy: "commit", error: null, notice: null });
      let outcome: CommitOutcome | null = null;
      try {
        await ipc.git.stage(ws, quick.files.map((f) => f.path));
        outcome = await ipc.git.commit(ws, message, false);
      } catch (err) {
        const e = toAppError(err);
        if (e.kind !== "cancelled") useApp.getState().showError(e);
      } finally {
        set({ busy: null });
        await get().refresh();
      }
      if (outcome?.outcome === "needsConfirmation") {
        // The files stay staged; Source control shows the findings and "Commit anyway".
        set({ pendingFindings: { message, amend: false, findings: outcome.findings } });
        useApp.getState().openGit();
      } else if (outcome) {
        showFlash(`Committed ${outcome.short}.`);
      }
    },

    cancelQuickCommit: () => set({ quickCommit: null }),
    setIdentityOpen: (identityOpen) => set({ identityOpen }),

    cancel: () => void ipc.git.cancel(),
    dismiss: () => set({ error: null, notice: null }),
    reset: () =>
      set({
        overview: null,
        selected: null,
        selectedCommit: null,
        diff: null,
        log: [],
        logComplete: true,
        branchesOpen: false,
        error: null,
        notice: null,
        pendingFindings: null,
        remotesOpen: false,
        publishOpen: false,
        quickCommit: null,
        identityOpen: false,
      }),
  };
});
