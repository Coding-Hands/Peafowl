import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileChange, GitOverview, RepoInfo } from "../lib/types";

const gitMock = vi.hoisted(() => ({
  overview: vi.fn(),
  log: vi.fn(),
  diff: vi.fn(),
  stage: vi.fn(),
  unstage: vi.fn(),
  commit: vi.fn(),
  pull: vi.fn(),
  incoming: vi.fn(),
  push: vi.fn(),
  fetch: vi.fn(),
  addRemote: vi.fn(),
  updateRemote: vi.fn(),
  removeRemote: vi.fn(),
  setUpstream: vi.fn(),
  switchBranch: vi.fn(),
  deleteBranch: vi.fn(),
  renameBranch: vi.fn(),
  deleteRemoteBranch: vi.fn(),
  mergeBranch: vi.fn(),
  stashPush: vi.fn(),
  stashApply: vi.fn(),
  stashDrop: vi.fn(),
  show: vi.fn(),
  lastCommitMessage: vi.fn(),
  resolveConflict: vi.fn(),
  markResolved: vi.fn(),
  openFile: vi.fn(),
  setSshPassphrase: vi.fn(),
  removeSshPassphrase: vi.fn(),
  mergeUpstream: vi.fn(),
  setToken: vi.fn(),
  removeToken: vi.fn(),
}));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, git: gitMock, reloadWorkspace: vi.fn().mockResolvedValue(null) }, confirmDialog: vi.fn() };
});

HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const { GitPanel } = await import("./GitPanel");
const { repoNameFromUrl } = await import("./CloneDialog");
const { SettingsDialog } = await import("./SettingsDialog");
const { useApp } = await import("../store/app");
const { useGit } = await import("../store/git");
const { confirmDialog } = await import("../lib/ipc");
const { useEditors } = await import("../store/editors");
const { IncomingBanner, PullGuardDialog, QuickCommitDialog, UnsavedCommitDialog } = await import("./GitQuickDialogs");

const branch = (name: string, upstream: string | null = null) => ({ name, upstream, ahead: 0, behind: 0, gone: false });

const origin = { name: "origin", fetchUrl: "https://example.com/r.git", pushUrl: "https://example.com/r.git" };

const overview = (files: FileChange[], patch: Partial<RepoInfo> = {}): GitOverview => ({
  version: "2.48.1",
  versionOk: true,
  repo: {
    root: "/repo",
    workspacePrefix: "ws",
    status: { branch: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 0, merging: false, files },
    otherStaged: 0,
    branches: { current: "main", local: [{ name: "main", upstream: "origin/main", ahead: 1, behind: 0, gone: false }], remote: ["origin/main"] },
    identity: { name: "Ann", email: "ann@example.com" },
    remoteUrl: origin.fetchUrl,
    remotes: [origin],
    stashes: [],
    ...patch,
  },
});

/** A repository whose branch has no upstream. */
const unpublished = (patch: Partial<RepoInfo>) => {
  const o = overview([], patch);
  o.repo!.status = { ...o.repo!.status, upstream: null, ahead: 0 };
  o.repo!.branches = { current: "main", local: [{ name: "main", upstream: null, ahead: 0, behind: 0, gone: false }], remote: [], ...patch.branches };
  return o;
};

beforeEach(() => {
  vi.resetAllMocks();
  useGit.getState().reset();
  useApp.setState({
    workspace: { id: "w", name: "W", description: null, path: "/repo/ws", collections: [], environments: [], warnings: [] },
    settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false },
    // Operations that change files re-read the workspace; keep the test workspace.
    refreshFromDisk: async () => {},
  });
  gitMock.log.mockResolvedValue([]);
  gitMock.diff.mockResolvedValue("");
});

describe("repoNameFromUrl", () => {
  it("derives folder names like git clone", () => {
    expect(repoNameFromUrl("https://github.com/team/api-collections.git")).toBe("api-collections");
    expect(repoNameFromUrl("git@github.com:team/apis.git")).toBe("apis");
    expect(repoNameFromUrl("https://example.com/x/repo/")).toBe("repo");
  });
});

describe("SettingsDialog", () => {
  it("renders the Git token section without looping", () => {
    useApp.setState({ settingsOpen: true });
    render(<SettingsDialog />);
    expect(screen.getByLabelText("Git access token")).toBeInTheDocument();
  });
});

describe("SettingsDialog SSH keys", () => {
  it("saves an SSH key passphrase", async () => {
    const saved = { ...useApp.getState().settings!, sshKeys: ["~/.ssh/id_ed25519"] };
    gitMock.setSshPassphrase.mockResolvedValue(saved);
    useApp.setState({ settingsOpen: true });
    render(<SettingsDialog />);
    fireEvent.change(screen.getByLabelText("SSH key file"), { target: { value: "~/.ssh/id_ed25519" } });
    fireEvent.change(screen.getByLabelText("SSH key passphrase"), { target: { value: "hunter2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save passphrase" }));
    });
    expect(gitMock.setSshPassphrase).toHaveBeenCalledWith("~/.ssh/id_ed25519", "hunter2");
    expect(within(screen.getByRole("list", { name: "Stored SSH keys" })).getByText("~/.ssh/id_ed25519")).toBeInTheDocument();
  });
});

describe("GitPanel", () => {
  it("groups staged and unstaged changes and stages a file", async () => {
    gitMock.overview.mockResolvedValue(
      overview([
        { path: "ws/collections/A/r.request.json", origPath: null, index: "M", worktree: ".", untracked: false, conflicted: false },
        { path: "ws/collections/A/new.request.json", origPath: null, index: ".", worktree: "?", untracked: true, conflicted: false },
      ]),
    );
    gitMock.stage.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    const staged = screen.getByRole("region", { name: "Staged" });
    expect(within(staged).getByText("collections/A/r.request.json")).toBeInTheDocument();
    const changes = screen.getByRole("region", { name: "Changes" });
    await act(async () => {
      fireEvent.click(within(changes).getByRole("button", { name: "Stage ws/collections/A/new.request.json" }));
    });
    expect(gitMock.stage).toHaveBeenCalledWith("/repo/ws", ["ws/collections/A/new.request.json"]);
  });

  it("asks before committing likely secrets", async () => {
    gitMock.overview.mockResolvedValue(
      overview([{ path: "ws/x.json", origPath: null, index: "M", worktree: ".", untracked: false, conflicted: false }]),
    );
    gitMock.commit
      .mockResolvedValueOnce({
        outcome: "needsConfirmation",
        findings: [{ path: "ws/x.json", line: 3, rule: "GitHub token", excerpt: "ghp_••••••••" }],
      })
      .mockResolvedValueOnce({ outcome: "committed", short: "abc123" });
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "Update" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Commit 1 file/ }));
    });
    expect(screen.getByText("GitHub token")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Commit anyway" }));
    });
    expect(gitMock.commit).toHaveBeenLastCalledWith("/repo/ws", "Update", true, false);
    expect(useGit.getState().notice).toBe("Committed abc123.");
  });

  it("commits every listed change when nothing is staged", async () => {
    gitMock.overview.mockResolvedValue(
      overview([
        { path: "ws/a.json", origPath: null, index: ".", worktree: "M", untracked: false, conflicted: false },
        { path: "ws/b.json", origPath: null, index: ".", worktree: "?", untracked: true, conflicted: false },
      ]),
    );
    gitMock.stage.mockResolvedValue(undefined);
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await act(async () => {
      render(<GitPanel />);
    });
    const button = screen.getByRole("button", { name: "Commit all 2 files" });
    // No message yet: the click asks for one instead of committing.
    await act(async () => {
      fireEvent.click(button);
    });
    expect(screen.getByLabelText("Commit message")).toHaveFocus();
    expect(gitMock.commit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "Add requests" } });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(gitMock.stage).toHaveBeenCalledWith("/repo/ws", ["ws/a.json", "ws/b.json"]);
    expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "Add requests", false, false);
  });

  it("turns the commit button into Sync when there is nothing to commit", async () => {
    const o = overview([]);
    o.repo!.status = { ...o.repo!.status, ahead: 2, behind: 1 };
    gitMock.overview.mockResolvedValue(o);
    gitMock.pull.mockResolvedValue(undefined);
    gitMock.push.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sync changes" }));
    });
    expect(gitMock.pull).toHaveBeenCalledWith("/repo/ws");
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", null);
    expect(useGit.getState().notice).toBe("In sync with origin/main.");
  });

  it("offers a merge when the pull can't fast-forward", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    gitMock.pull.mockRejectedValue({ kind: "gitDiverged", message: "diverged" });
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pull/ }));
    });
    expect(screen.getByRole("button", { name: "Merge remote changes" })).toBeInTheDocument();
  });

  it("adds a remote when there is none, then fetches", async () => {
    gitMock.overview.mockResolvedValue(unpublished({ remoteUrl: null, remotes: [] }));
    gitMock.addRemote.mockResolvedValue(undefined);
    gitMock.fetch.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.getByRole("button", { name: /Push/ })).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add remote…" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Remotes" });
    const form = within(dialog).getByRole("region", { name: "Add remote" });
    expect(within(form).getByLabelText("Name")).toHaveValue("origin");
    fireEvent.change(within(form).getByLabelText("URL"), { target: { value: " git@example.com:team/apis.git " } });
    await act(async () => {
      fireEvent.click(within(form).getByRole("button", { name: "Add remote" }));
    });
    expect(gitMock.addRemote).toHaveBeenCalledWith("/repo/ws", "origin", "git@example.com:team/apis.git");
    expect(gitMock.fetch).toHaveBeenCalledWith("/repo/ws");
  });

  it("shows remote errors inside the dialog", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    gitMock.updateRemote.mockRejectedValue({ kind: "invalidInput", message: "Don't put a password or token in the remote URL" });
    useGit.setState({ remotesOpen: true });
    await act(async () => {
      render(<GitPanel />);
    });
    const dialog = screen.getByRole("dialog", { name: "Remotes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit origin" }));
    const list = within(dialog).getByRole("list", { name: "Remotes" });
    fireEvent.change(within(list).getByLabelText("URL"), { target: { value: "https://me:tok@example.com/r.git" } });
    await act(async () => {
      fireEvent.click(within(list).getByRole("button", { name: "Save" }));
    });
    expect(gitMock.updateRemote).toHaveBeenCalledWith("/repo/ws", "origin", null, "https://me:tok@example.com/r.git");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("password or token");
  });

  it("asks which remote to publish to when there are several", async () => {
    const backup = { name: "backup", fetchUrl: "/srv/b.git", pushUrl: "/srv/b.git" };
    gitMock.overview.mockResolvedValue(unpublished({ remotes: [backup, origin] }));
    gitMock.push.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Push/ }));
    });
    const dialog = screen.getByRole("dialog", { name: "Publish branch" });
    expect(within(dialog).getByRole("radio", { name: /origin/ })).toBeChecked();
    fireEvent.click(within(dialog).getByRole("radio", { name: /backup/ }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    });
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", "backup");
  });

  it("offers to track a remote branch with the same name", async () => {
    gitMock.overview.mockResolvedValue(unpublished({ branches: { current: "main", local: [], remote: ["origin/main"] } }));
    gitMock.setUpstream.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Track origin/main" }));
    });
    expect(gitMock.setUpstream).toHaveBeenCalledWith("/repo/ws", "origin/main");
  });

  it("deletes an unmerged branch only after confirming", async () => {
    gitMock.overview.mockResolvedValue(
      overview([], { branches: { current: "main", local: [branch("feature"), branch("main", "origin/main")], remote: ["origin/main"] } }),
    );
    gitMock.deleteBranch
      .mockRejectedValueOnce({ kind: "gitNotMerged", message: "The branch feature has unmerged commits." })
      .mockResolvedValueOnce(undefined);
    vi.mocked(confirmDialog).mockResolvedValue(true);
    useGit.setState({ branchesOpen: true });
    await act(async () => {
      render(<GitPanel />);
    });
    const dialog = screen.getByRole("dialog", { name: "Branches" });
    expect(within(dialog).getByRole("button", { name: "Can't delete the current branch" })).toBeDisabled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete feature" }));
    });
    expect(confirmDialog).toHaveBeenCalledWith(expect.stringContaining("Delete it anyway?"), "Delete branch", "Delete anyway");
    expect(gitMock.deleteBranch.mock.calls).toEqual([
      ["/repo/ws", "feature", false],
      ["/repo/ws", "feature", true],
    ]);
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("checks out a remote branch as a local tracking branch", async () => {
    gitMock.overview.mockResolvedValue(
      overview([], { branches: { current: "main", local: [branch("main", "origin/main")], remote: ["origin/main", "origin/dev"] } }),
    );
    gitMock.switchBranch.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "origin/dev" } });
    });
    expect(gitMock.switchBranch).toHaveBeenCalledWith("/repo/ws", "dev", false, "origin/dev");
  });

  it("offers to stash when local changes block a switch", async () => {
    gitMock.overview.mockResolvedValue(
      overview([], { branches: { current: "main", local: [branch("feature"), branch("main", "origin/main")], remote: [] } }),
    );
    gitMock.switchBranch.mockRejectedValue({ kind: "gitLocalChanges", message: "Your local changes would be overwritten." });
    gitMock.stashPush.mockResolvedValue(true);
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "feature" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Stash my changes/ }));
    });
    expect(gitMock.stashPush).toHaveBeenCalledWith("/repo/ws", "");
    expect(useGit.getState().notice).toMatch(/Stashed your changes/);
  });

  it("restores a stash", async () => {
    gitMock.overview.mockResolvedValue(overview([], { stashes: [{ index: 0, message: "On main: wip", date: "2026-11-30T10:00:00Z" }] }));
    gitMock.stashApply.mockResolvedValue(false);
    await act(async () => {
      render(<GitPanel />);
    });
    const stashes = screen.getByRole("region", { name: "Stashes" });
    await act(async () => {
      fireEvent.click(within(stashes).getByRole("button", { name: "Restore and remove: On main: wip" }));
    });
    expect(gitMock.stashApply).toHaveBeenCalledWith("/repo/ws", 0, true);
  });

  it("amends the last commit, but not once it's pushed", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    gitMock.lastCommitMessage.mockResolvedValue("Old message");
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "def456" });
    await act(async () => {
      render(<GitPanel />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: /Amend last commit/ }));
    });
    expect(screen.getByLabelText("Commit message")).toHaveValue("Old message");
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "New message" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Amend last commit/ }));
    });
    expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "New message", false, true);

    const pushed = overview([]);
    pushed.repo!.status.ahead = 0;
    gitMock.overview.mockResolvedValue(pushed);
    await act(async () => {
      await useGit.getState().refresh();
    });
    expect(screen.getByRole("checkbox", { name: /Amend last commit \(already pushed\)/ })).toBeDisabled();
  });

  it("shows a commit from the history", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    const hash = "abc1234def5678abc1234def5678abc1234def56";
    gitMock.log.mockResolvedValue([{ hash, short: "abc1234", author: "Ann", date: "2026-11-30T10:00:00Z", subject: "Add requests" }]);
    gitMock.show.mockResolvedValue("commit abc\n+added line\n");
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.click(screen.getByRole("button", { name: /History/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Add requests/ }));
    });
    expect(gitMock.show).toHaveBeenCalledWith("/repo/ws", hash);
    expect(screen.getByText("Commit abc1234 — Add requests")).toBeInTheDocument();
    expect(screen.getByText("+added line")).toBeInTheDocument();
  });

  it("resolves conflicts and refuses files that still have markers", async () => {
    const o = overview([
      { path: "ws/a.request.json", origPath: null, index: "U", worktree: "U", untracked: false, conflicted: true },
      { path: "ws/b.request.json", origPath: null, index: "D", worktree: "U", untracked: false, conflicted: true },
    ]);
    o.repo!.status.merging = true;
    gitMock.overview.mockResolvedValue(o);
    gitMock.resolveConflict.mockResolvedValue(undefined);
    gitMock.markResolved.mockRejectedValue({ kind: "invalidInput", message: "ws/a.request.json still has conflict markers" });
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.getByText(/conflicts in 2 files/)).toBeInTheDocument();
    const a = screen.getByRole("group", { name: "Resolve ws/a.request.json" });
    const b = screen.getByRole("group", { name: "Resolve ws/b.request.json" });
    expect(screen.getByText("Deleted by you, changed by them")).toBeInTheDocument();
    expect(within(b).queryByRole("button", { name: /Open/ })).toBeNull();
    await act(async () => {
      fireEvent.click(within(a).getByRole("button", { name: "Keep theirs" }));
    });
    expect(gitMock.resolveConflict).toHaveBeenCalledWith("/repo/ws", "ws/a.request.json", "theirs");
    await act(async () => {
      fireEvent.click(within(a).getByRole("button", { name: /Mark resolved/ }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("still has conflict markers");
  });

  it("explains when Git is missing", async () => {
    gitMock.overview.mockResolvedValue({ version: null, versionOk: false, repo: null });
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.getByText("Git isn't installed")).toBeInTheDocument();
  });
});

describe("Pulling from anywhere", () => {
  /** A clean branch 2 commits behind origin/main, which changed a.request.json. */
  const behind = () => {
    const o = overview([]);
    o.repo!.status = { ...o.repo!.status, ahead: 0, behind: 2 };
    gitMock.overview.mockResolvedValue(o);
    gitMock.incoming.mockResolvedValue({
      commits: [
        { hash: "b".repeat(40), short: "bbbbbbb", author: "Bob", date: "2026-11-30T10:00:00Z", subject: "Add auth" },
        { hash: "a".repeat(40), short: "aaaaaaa", author: "Ann", date: "2026-11-30T09:00:00Z", subject: "Fix URL" },
      ],
      files: ["ws/collections/A/a.request.json", "other/outside.json"],
    });
  };

  it("shows new commits in a bar and pulls from it", async () => {
    behind();
    gitMock.pull.mockResolvedValue(undefined);
    await act(async () => {
      await useGit.getState().refresh();
    });
    expect(useGit.getState().incomingPaths).toEqual(["collections/A/a.request.json"]);
    render(<IncomingBanner />);
    const bar = screen.getByRole("region", { name: "New commits" });
    expect(bar).toHaveTextContent("2 new commits on origin/main from Bob and Ann, changing 1 request.");
    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "Pull" }));
    });
    expect(gitMock.pull).toHaveBeenCalledWith("/repo/ws");
    expect(useGit.getState().flash).toBe("Pulled 2 commits.");
  });

  it("sets local changes aside to pull, then puts them back", async () => {
    behind();
    gitMock.pull.mockRejectedValueOnce({ kind: "gitLocalChanges", message: "would be overwritten" }).mockResolvedValueOnce(undefined);
    gitMock.stashPush.mockResolvedValue(true);
    gitMock.stashApply.mockResolvedValue(false);
    await act(async () => {
      await useGit.getState().refresh();
      await useGit.getState().pull();
    });
    expect(gitMock.stashPush).toHaveBeenCalledWith("/repo/ws", "Set aside to pull");
    expect(gitMock.pull).toHaveBeenCalledTimes(2);
    expect(gitMock.stashApply).toHaveBeenCalledWith("/repo/ws", 0, true);
    expect(useGit.getState().notice).toBe("Pulled 2 commits. Your uncommitted changes were set aside and put back.");
  });

  it("asks before a pull replaces unsaved edits, and can drop them", async () => {
    behind();
    gitMock.pull.mockResolvedValue(undefined);
    const key = "collections/A/a.request.json";
    const saved = { name: "A" };
    useApp.setState({ tabs: [{ key, kind: "request", path: key }], activeTab: key });
    useEditors.setState({
      editors: { [key]: { filePath: key, status: "ready", saved, draft: { name: "A (mine)" } } as never },
    });
    await act(async () => {
      await useGit.getState().refresh();
    });
    render(<PullGuardDialog />);
    let pulling: Promise<void> = Promise.resolve();
    await act(async () => {
      pulling = useGit.getState().pull();
    });
    const dialog = screen.getByRole("dialog", { name: "Unsaved edits would be overwritten" });
    expect(within(dialog).getByText(key)).toBeInTheDocument();
    expect(gitMock.pull).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Pull, take theirs" }));
      await pulling;
    });
    expect(useEditors.getState().editors[key].draft).toBe(saved);
    expect(gitMock.pull).toHaveBeenCalled();
  });

  it("fetches in the background and auto-pulls only when turned on", async () => {
    behind();
    gitMock.fetch.mockResolvedValue(undefined);
    gitMock.pull.mockResolvedValue(undefined);
    const settings = useApp.getState().settings!;
    await act(async () => {
      await useGit.getState().refresh();
      await useGit.getState().autoFetch(true);
    });
    expect(gitMock.fetch).not.toHaveBeenCalled(); // turned off in these tests

    useApp.setState({ settings: { ...settings, skipGitAutoFetch: false } });
    await act(async () => {
      await useGit.getState().autoFetch(true);
    });
    expect(gitMock.fetch).toHaveBeenCalledWith("/repo/ws", true);
    expect(gitMock.pull).not.toHaveBeenCalled();
    expect(useGit.getState().busy).toBeNull();

    useApp.setState({ settings: { ...settings, skipGitAutoFetch: false, gitAutoPull: true } });
    await act(async () => {
      await useGit.getState().autoFetch(true);
    });
    expect(gitMock.pull).toHaveBeenCalledWith("/repo/ws");
  });

  it("keeps quiet when a background fetch fails", async () => {
    behind();
    gitMock.fetch.mockRejectedValue({ kind: "git", message: "Authentication failed" });
    useApp.setState({ settings: { ...useApp.getState().settings!, skipGitAutoFetch: false } });
    await act(async () => {
      await useGit.getState().refresh();
      await useGit.getState().autoFetch(true);
    });
    expect(useGit.getState().fetchError).toBe("Authentication failed");
    expect(useGit.getState().error).toBeNull();
  });
});

describe("commit area", () => {
  const modified = (path: string, staged = false): FileChange => ({
    path,
    origPath: null,
    index: staged ? "M" : ".",
    worktree: staged ? "." : "M",
    untracked: false,
    conflicted: false,
  });
  const messageBox = () => screen.getByLabelText("Commit message");
  const click = async (name: string | RegExp) => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  };

  beforeEach(() => {
    useApp.setState({ tabs: [], activeTab: null });
    useEditors.setState({ editors: {} });
  });

  it("shows a persistent inline error for an empty message", async () => {
    gitMock.overview.mockResolvedValue(overview([modified("ws/a.json")]));
    await act(async () => {
      render(<GitPanel />);
    });
    await click("Commit all 1 file");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Enter a commit message.");
    expect(messageBox()).toHaveAttribute("aria-invalid", "true");
    expect(messageBox().getAttribute("aria-describedby")).toContain(alert.id);
    fireEvent.blur(messageBox());
    expect(screen.getByRole("alert")).toBeInTheDocument();
    fireEvent.change(messageBox(), { target: { value: "x" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(gitMock.commit).not.toHaveBeenCalled();
  });

  it("keeps the draft when the panel is unmounted and mounted again", async () => {
    gitMock.overview.mockResolvedValue(overview([modified("ws/a.json")]));
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<GitPanel />);
    });
    fireEvent.change(messageBox(), { target: { value: "Work in progress" } });
    view.unmount();
    await act(async () => {
      render(<GitPanel />);
    });
    expect(messageBox()).toHaveValue("Work in progress");
    useGit.getState().reset();
    expect(useGit.getState().commitDraft).toBe("");
  });

  it("clears the draft after a successful commit", async () => {
    gitMock.overview.mockResolvedValue(overview([modified("ws/a.json")]));
    gitMock.stage.mockResolvedValue(undefined);
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.change(messageBox(), { target: { value: "Update a" } });
    await click("Commit all 1 file");
    expect(gitMock.commit).toHaveBeenCalled();
    expect(useGit.getState().commitDraft).toBe("");
  });

  it("hints about a long first line without blocking the commit", async () => {
    gitMock.overview.mockResolvedValue(overview([modified("ws/a.json")]));
    gitMock.stage.mockResolvedValue(undefined);
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.change(messageBox(), { target: { value: `${"a".repeat(80)}\nshort body` } });
    expect(screen.getByText("The first line is 80 characters. 72 or fewer reads best in Git history.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    await click("Commit all 1 file");
    expect(gitMock.commit).toHaveBeenCalled();
  });

  it("says so when Mod+Enter finds nothing to commit", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.keyDown(messageBox(), { key: "Enter", ctrlKey: true });
    expect(screen.getByText("There are no changes to commit.")).toBeInTheDocument();
    fireEvent.change(messageBox(), { target: { value: "x" } });
    expect(screen.queryByText("There are no changes to commit.")).toBeNull();
  });

  it("opens the identity dialog instead of committing without a name and email", async () => {
    gitMock.overview.mockResolvedValue(overview([modified("ws/a.json")], { identity: { name: "", email: "" } }));
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.change(messageBox(), { target: { value: "Update a" } });
    await click("Commit all 1 file");
    expect(useGit.getState().identityOpen).toBe(true);
    expect(gitMock.commit).not.toHaveBeenCalled();
    expect(gitMock.stage).not.toHaveBeenCalled();
  });

  describe("with unsaved tabs", () => {
    const key = "collections/A/a.request.json";
    const file = `ws/${key}`;
    let saved = false;
    const saveTab = vi.fn();

    /** One open tab with unsaved edits. Saving it writes `file`. */
    const setup = async (staged: boolean) => {
      saved = false;
      saveTab.mockImplementation(async () => {
        saved = true;
        return true;
      });
      useApp.setState({ tabs: [{ key, kind: "request", path: key }], activeTab: key, saveTab });
      useEditors.setState({ editors: { [key]: { filePath: key, status: "ready", saved: { name: "A" }, draft: { name: "A2" } } as never } });
      gitMock.overview.mockImplementation(async () =>
        overview([modified("ws/other.json", staged), ...(saved ? [modified(file)] : [])]),
      );
      gitMock.stage.mockResolvedValue(undefined);
      gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
      await act(async () => {
        render(
          <>
            <GitPanel />
            <UnsavedCommitDialog />
          </>,
        );
      });
      fireEvent.change(messageBox(), { target: { value: "Update" } });
      await click(staged ? "Commit 1 file" : "Commit all 1 file");
      return screen.getByRole("dialog", { name: "Unsaved edits would be left out" });
    };

    it("saves them and stages the saved file when specific files were staged", async () => {
      const dialog = await setup(true);
      expect(within(dialog).getByText(key)).toBeInTheDocument();
      expect(gitMock.commit).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Save all and commit" }));
      });
      expect(saveTab).toHaveBeenCalledWith(key);
      expect(gitMock.stage).toHaveBeenCalledWith("/repo/ws", [file]);
      expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "Update", false, false);
    });

    it("commits every listed change after saving when nothing was staged", async () => {
      const dialog = await setup(false);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Save all and commit" }));
      });
      expect(gitMock.stage).toHaveBeenCalledWith("/repo/ws", ["ws/other.json", file]);
      expect(gitMock.commit).toHaveBeenCalled();
    });

    it("does not commit when a save fails", async () => {
      const dialog = await setup(true);
      saveTab.mockResolvedValue(false);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Save all and commit" }));
      });
      expect(gitMock.commit).not.toHaveBeenCalled();
    });

    it("commits without them, without saving", async () => {
      const dialog = await setup(true);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Commit without them" }));
      });
      expect(saveTab).not.toHaveBeenCalled();
      expect(gitMock.commit).toHaveBeenCalledTimes(1);
    });

    it("cancels without committing, and keeps the message", async () => {
      const dialog = await setup(true);
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      });
      expect(saveTab).not.toHaveBeenCalled();
      expect(gitMock.commit).not.toHaveBeenCalled();
      expect(messageBox()).toHaveValue("Update");
    });
  });
});

describe("commit and push", () => {
  const change: FileChange = { path: "ws/a.json", origPath: null, index: ".", worktree: "M", untracked: false, conflicted: false };
  const second = { name: "backup", fetchUrl: "https://example.com/b.git", pushUrl: "https://example.com/b.git" };

  beforeEach(() => {
    useApp.setState({ tabs: [], activeTab: null });
    useEditors.setState({ editors: {} });
  });

  /** Opens Source control with one change, a message typed, and Commit & Push chosen from the menu. */
  const commitAndPush = async (o: GitOverview) => {
    gitMock.overview.mockResolvedValue(o);
    gitMock.stage.mockResolvedValue(undefined);
    gitMock.push.mockResolvedValue(undefined);
    await act(async () => {
      render(<GitPanel />);
    });
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "Update a" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More commit actions" }));
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Commit actions" })).getByRole("menuitem", { name: "Commit & Push" }));
    });
  };
  const publishable = (patch: Partial<RepoInfo>) => {
    const o = unpublished(patch);
    o.repo!.status = { ...o.repo!.status, files: [change] };
    return o;
  };

  it("commits, then pushes, from the split button menu", async () => {
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await commitAndPush(overview([change]));
    expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "Update a", false, false);
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", null);
    expect(gitMock.commit.mock.invocationCallOrder[0]).toBeLessThan(gitMock.push.mock.invocationCallOrder[0]);
    expect(gitMock.pull).not.toHaveBeenCalled();
    expect(useGit.getState().notice).toBe("Committed abc123 and pushed to origin/main.");
  });

  it("pushes only after Commit anyway when the secret scan stops the commit", async () => {
    gitMock.commit
      .mockResolvedValueOnce({
        outcome: "needsConfirmation",
        findings: [{ path: "ws/a.json", line: 3, rule: "GitHub token", excerpt: "ghp_â€¢â€¢â€¢â€¢â€¢â€¢â€¢â€¢" }],
      })
      .mockResolvedValueOnce({ outcome: "committed", short: "abc123" });
    await commitAndPush(overview([change]));
    expect(gitMock.push).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Commit anyway" }));
    });
    expect(gitMock.commit).toHaveBeenLastCalledWith("/repo/ws", "Update a", true, false);
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", null);
  });

  it("keeps the commit and shows the error when the push fails", async () => {
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await commitAndPush(overview([change]));
    gitMock.push.mockRejectedValue({ kind: "git", message: "rejected: behind origin/main" });
    useGit.getState().setCommitDraft("Again");
    await act(async () => {
      await useGit.getState().commit("Again", false, false, [], "push");
    });
    expect(useGit.getState().error?.message).toBe("rejected: behind origin/main");
    expect(useGit.getState().notice).toBe("Committed abc123.");
    expect(useGit.getState().commitDraft).toBe("");
  });

  it("publishes the branch when there is no upstream and one remote", async () => {
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await commitAndPush(publishable({}));
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", null);
    expect(useGit.getState().notice).toBe("Committed abc123 and pushed to origin/main.");
  });

  it("opens the publish dialog when there is no upstream and several remotes", async () => {
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await commitAndPush(publishable({ remotes: [origin, second] }));
    expect(gitMock.push).not.toHaveBeenCalled();
    expect(useGit.getState().publishOpen).toBe(true);
  });

  it("only commits when there is no remote, and says so", async () => {
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await commitAndPush(publishable({ remotes: [], remoteUrl: null }));
    expect(gitMock.commit).toHaveBeenCalled();
    expect(gitMock.push).not.toHaveBeenCalled();
    expect(useGit.getState().notice).toBe("Committed abc123. There is no remote to push to.");
  });

  it("offers Commit & push in the Save and commit dialog", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    gitMock.stage.mockResolvedValue(undefined);
    gitMock.push.mockResolvedValue(undefined);
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "abc123" });
    await act(async () => {
      await useGit.getState().refresh();
    });
    useGit.setState({ quickCommit: { files: [change], message: "Update a", otherStaged: 0 } });
    render(<QuickCommitDialog />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Commit & push" }));
    });
    expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "Update a", false);
    expect(gitMock.push).toHaveBeenCalledWith("/repo/ws", null);
    expect(useGit.getState().flash).toBe("Committed abc123 and pushed to origin/main.");
  });
});

describe("Toolbar push and counts", () => {
  const synced = (ahead: number) => {
    const o = overview([]);
    o.repo!.status = { ...o.repo!.status, ahead, behind: 0 };
    return o;
  };

  it("hides the counts and disables Push when up to date", async () => {
    gitMock.overview.mockResolvedValue(synced(0));
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.queryByTitle("Compared with origin/main")).toBeNull();
    const push = screen.getByRole("button", { name: /Push/ });
    expect(push).toBeDisabled();
    expect(push).toHaveAttribute("title", "Nothing to push: this branch is up to date with origin/main");
  });

  it("shows the counts and enables Push when there are commits to push", async () => {
    gitMock.overview.mockResolvedValue(synced(2));
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.getByTitle("Compared with origin/main")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Push/ })[0]).toBeEnabled();
  });
});
