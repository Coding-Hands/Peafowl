import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileChange, GitOverview, RepoInfo } from "../lib/types";

const gitMock = vi.hoisted(() => ({
  overview: vi.fn(),
  log: vi.fn(),
  stage: vi.fn(),
  commit: vi.fn(),
}));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, git: gitMock } };
});

const { filesForSave, suggestMessage, useGit } = await import("./git");
const { useApp } = await import("./app");
const { initials } = await import("../components/TopBar");

const change = (path: string, patch: Partial<FileChange> = {}): FileChange => ({
  path,
  origPath: null,
  index: ".",
  worktree: "M",
  untracked: false,
  conflicted: false,
  ...patch,
});

const overview = (files: FileChange[], patch: Partial<RepoInfo> = {}): GitOverview => ({
  version: "2.48.1",
  versionOk: true,
  repo: {
    root: "/repo",
    workspacePrefix: "ws",
    status: { branch: "main", detached: false, upstream: null, ahead: 0, behind: 0, merging: false, files },
    otherStaged: 0,
    branches: { current: "main", local: [], remote: [] },
    identity: { name: "Ann Lee", email: "ann@example.com" },
    remoteUrl: null,
    remotes: [],
    stashes: [],
    ...patch,
  },
});

describe("filesForSave", () => {
  const files = [
    change("ws/collections/A/List.request.json"),
    change("ws/collections/A/Other.request.json"),
    change("ws/collections/A/_collection.json"),
    change("ws/environments/Dev.json"),
    change("ws/api-client.json"),
  ];
  const req = { kind: "request" as const, path: "collections/A/List.request.json" };

  it("picks only the saved request file", () => {
    expect(filesForSave(files, "ws", req, req).map((f) => f.path)).toEqual(["ws/collections/A/List.request.json"]);
  });

  it("picks a container's settings file, not the requests in it", () => {
    const tab = { kind: "container" as const, path: "collections/A" };
    expect(filesForSave(files, "ws", tab, tab).map((f) => f.path)).toEqual(["ws/collections/A/_collection.json"]);
  });

  it("takes everything under both directories when a container is renamed", () => {
    const moved = [change("ws/collections/A/x.request.json", { worktree: "D" }), change("ws/collections/B/x.request.json", { untracked: true, worktree: "?" }), change("ws/collections/C/y.request.json")];
    const paths = filesForSave(moved, "ws", { kind: "container", path: "collections/A" }, { kind: "container", path: "collections/B" }).map((f) => f.path);
    expect(paths).toEqual(["ws/collections/A/x.request.json", "ws/collections/B/x.request.json"]);
  });

  it("takes the old and new file of a renamed environment", () => {
    const renamed = [change("ws/environments/Dev.json", { worktree: "D" }), change("ws/environments/Prod.json", { untracked: true, worktree: "?" })];
    const paths = filesForSave(renamed, "ws", { kind: "environment", path: "environments/Dev.json" }, { kind: "environment", path: "environments/Prod.json" }).map((f) => f.path);
    expect(paths).toEqual(["ws/environments/Dev.json", "ws/environments/Prod.json"]);
  });

  it("handles a workspace at the repository root and skips conflicts", () => {
    const root = [change("api-client.json"), change("collections/A/List.request.json", { conflicted: true })];
    expect(filesForSave(root, "", { kind: "workspace", path: null }, { kind: "workspace", path: null }).map((f) => f.path)).toEqual(["api-client.json"]);
    expect(filesForSave(root, "", req, req)).toEqual([]);
  });
});

describe("suggestMessage", () => {
  it("names the item and says Add for new files", () => {
    const req = { kind: "request" as const, path: "collections/A/List products.request.json" };
    expect(suggestMessage(req, [change("x")])).toBe("Update List products");
    expect(suggestMessage(req, [change("x", { untracked: true })])).toBe("Add List products");
    expect(suggestMessage({ kind: "environment", path: "environments/Dev.json" }, [change("x")])).toBe("Update Dev environment");
    expect(suggestMessage({ kind: "container", path: "collections/Store API" }, [change("x")])).toBe("Update Store API");
  });
});

describe("initials", () => {
  it("uses the first and last word, else the email", () => {
    expect(initials("Ann Lee", "a@x")).toBe("AL");
    expect(initials("ann  maria  lee", "a@x")).toBe("AL");
    expect(initials("Ann", "a@x")).toBe("A");
    expect(initials("", "zed@x")).toBe("Z");
  });
});

describe("saveAndCommit", () => {
  const tab = { key: "collections/A/List.request.json", kind: "request" as const, path: "collections/A/List.request.json" };
  const saveTab = vi.fn();
  const showError = vi.fn();
  const openGit = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useGit.getState().reset();
    useGit.setState({ busy: null, flash: null });
    gitMock.log.mockResolvedValue([]);
    gitMock.stage.mockResolvedValue(undefined);
    saveTab.mockResolvedValue(true);
    useApp.setState({
      workspace: { path: "/repo/ws" } as never,
      tabs: [tab],
      activeTab: tab.key,
      saveTab,
      showError,
      openGit,
    });
  });

  it("saves, then offers only the saved file with a suggested message", async () => {
    gitMock.overview.mockResolvedValue(
      overview([change("ws/collections/A/List.request.json"), change("ws/collections/A/Other.request.json"), change("ws/x.json", { index: "M", worktree: "." })]),
    );
    await useGit.getState().saveAndCommit();
    expect(saveTab).toHaveBeenCalledWith(tab.key);
    const quick = useGit.getState().quickCommit;
    expect(quick?.files.map((f) => f.path)).toEqual(["ws/collections/A/List.request.json"]);
    expect(quick?.message).toBe("Update List");
    expect(quick?.otherStaged).toBe(1);
  });

  it("stages and commits those files, then flashes the result", async () => {
    gitMock.overview.mockResolvedValue(overview([change("ws/collections/A/List.request.json")]));
    gitMock.commit.mockResolvedValue({ outcome: "committed", short: "1a2b3c4" });
    await useGit.getState().saveAndCommit();
    await useGit.getState().confirmQuickCommit("Update List");
    expect(gitMock.stage).toHaveBeenCalledWith("/repo/ws", ["ws/collections/A/List.request.json"]);
    expect(gitMock.commit).toHaveBeenCalledWith("/repo/ws", "Update List", false);
    expect(useGit.getState().quickCommit).toBeNull();
    expect(useGit.getState().flash).toBe("Committed 1a2b3c4.");
  });

  it("opens Source control with the findings when the secret scan objects", async () => {
    gitMock.overview.mockResolvedValue(overview([change("ws/collections/A/List.request.json")]));
    const findings = [{ rule: "GitHub token", path: "ws/collections/A/List.request.json", line: 3, excerpt: "ghp_…" }];
    gitMock.commit.mockResolvedValue({ outcome: "needsConfirmation", findings });
    await useGit.getState().saveAndCommit();
    await useGit.getState().confirmQuickCommit("Update List");
    expect(useGit.getState().pendingFindings).toEqual({ message: "Update List", amend: false, findings });
    expect(openGit).toHaveBeenCalled();
  });

  it("does nothing more when the save fails", async () => {
    saveTab.mockResolvedValue(false);
    await useGit.getState().saveAndCommit();
    expect(gitMock.overview).not.toHaveBeenCalled();
    expect(useGit.getState().quickCommit).toBeNull();
  });

  it("only saves outside a repository, and says so", async () => {
    gitMock.overview.mockResolvedValue({ version: "2.48.1", versionOk: true, repo: null });
    await useGit.getState().saveAndCommit();
    expect(useGit.getState().quickCommit).toBeNull();
    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("isn't in a Git repository") }));
  });

  it("asks for an identity first when Git has none", async () => {
    gitMock.overview.mockResolvedValue(overview([change("ws/collections/A/List.request.json")], { identity: { name: "", email: "" } }));
    await useGit.getState().saveAndCommit();
    expect(useGit.getState().identityOpen).toBe(true);
    expect(useGit.getState().quickCommit).toBeNull();
  });

  it("flashes when the save changed nothing", async () => {
    gitMock.overview.mockResolvedValue(overview([]));
    await useGit.getState().saveAndCommit();
    expect(useGit.getState().quickCommit).toBeNull();
    expect(useGit.getState().flash).toBe("Saved. Nothing new to commit.");
  });
});
