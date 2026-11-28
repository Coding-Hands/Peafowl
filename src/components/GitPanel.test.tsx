import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileChange, GitOverview } from "../lib/types";

const gitMock = vi.hoisted(() => ({
  overview: vi.fn(),
  log: vi.fn(),
  diff: vi.fn(),
  stage: vi.fn(),
  unstage: vi.fn(),
  commit: vi.fn(),
  pull: vi.fn(),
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

const overview = (files: FileChange[]): GitOverview => ({
  version: "2.48.1",
  versionOk: true,
  repo: {
    root: "/repo",
    workspacePrefix: "ws",
    status: { branch: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 0, merging: false, files },
    otherStaged: 0,
    branches: { current: "main", local: [{ name: "main", upstream: "origin/main" }], remote: ["origin/main"] },
    identity: { name: "Ann", email: "ann@example.com" },
    remoteUrl: "https://example.com/r.git",
  },
});

beforeEach(() => {
  vi.resetAllMocks();
  useGit.getState().reset();
  useApp.setState({
    workspace: { id: "w", name: "W", description: null, path: "/repo/ws", collections: [], environments: [], warnings: [] },
    settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], trustedWorkspaces: [], skipUpdateChecks: true },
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
    expect(gitMock.commit).toHaveBeenLastCalledWith("/repo/ws", "Update", true);
    expect(useGit.getState().notice).toBe("Committed abc123.");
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

  it("explains when Git is missing", async () => {
    gitMock.overview.mockResolvedValue({ version: null, versionOk: false, repo: null });
    await act(async () => {
      render(<GitPanel />);
    });
    expect(screen.getByText("Git isn't installed")).toBeInTheDocument();
  });
});
