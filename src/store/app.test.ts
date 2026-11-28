import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenedWorkspace, Settings, Workspace } from "../lib/types";

const ipcMock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  removeRecentWorkspace: vi.fn(),
  openWorkspace: vi.fn(),
  initWorkspace: vi.fn(),
  reloadWorkspace: vi.fn(),
}));

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: ipcMock,
  pickFolder: vi.fn(),
}));

const { useApp } = await import("./app");

const settings: Settings = { theme: "system", recentWorkspaces: [], panelLayouts: {} };

const request = (path: string) => ({
  kind: "request" as const,
  id: path,
  name: path.split("/").pop()!,
  path,
  order: null,
  method: "GET",
  url: null,
  children: [],
});

const workspace = (path = "/ws", requests = ["collections/A/one.request.json", "collections/A/two.request.json"]): Workspace => ({
  id: "ws",
  name: "WS",
  description: null,
  path,
  collections: [
    {
      kind: "collection",
      id: "a",
      name: "A",
      path: "collections/A",
      order: null,
      method: null,
      url: null,
      children: requests.map(request),
    },
  ],
  warnings: [],
});

const opened = (ws: Workspace): OpenedWorkspace => ({ workspace: ws, settings });

beforeEach(() => {
  vi.resetAllMocks();
  useApp.setState({
    settings,
    workspace: null,
    error: null,
    pendingInit: null,
    tabs: [],
    activeTab: null,
    expanded: {},
  });
});

describe("opening workspaces", () => {
  it("offers to initialize a folder that is not a workspace", async () => {
    ipcMock.openWorkspace.mockRejectedValue({ kind: "notAWorkspace", message: "nope" });
    await useApp.getState().openWorkspaceAt("C:\\work\\orders-api");

    const s = useApp.getState();
    expect(s.error).toBeNull();
    expect(s.pendingInit).toEqual({ path: "C:\\work\\orders-api", suggestedName: "orders-api", reason: "open" });
  });

  it("surfaces other errors", async () => {
    ipcMock.openWorkspace.mockRejectedValue({ kind: "io", message: "denied" });
    await useApp.getState().openWorkspaceAt("/x");
    expect(useApp.getState().error).toEqual({ kind: "io", message: "denied" });
  });

  it("initializes and opens after confirmation", async () => {
    useApp.setState({ pendingInit: { path: "/ws", suggestedName: "ws", reason: "create" } });
    ipcMock.initWorkspace.mockResolvedValue(opened(workspace()));
    await useApp.getState().confirmInit("My WS");

    expect(ipcMock.initWorkspace).toHaveBeenCalledWith("/ws", "My WS");
    expect(useApp.getState().workspace?.path).toBe("/ws");
    expect(useApp.getState().pendingInit).toBeNull();
  });

  it("opens instead when the folder is already a workspace", async () => {
    useApp.setState({ pendingInit: { path: "/ws", suggestedName: "ws", reason: "create" } });
    ipcMock.initWorkspace.mockRejectedValue({ kind: "alreadyAWorkspace", message: "exists" });
    ipcMock.openWorkspace.mockResolvedValue(opened(workspace()));
    await useApp.getState().confirmInit("ws");

    expect(useApp.getState().workspace?.path).toBe("/ws");
    expect(useApp.getState().error).toBeNull();
  });

  it("resets tabs when switching to a different workspace", async () => {
    useApp.setState({ workspace: workspace("/old"), tabs: [{ path: "x" }], activeTab: "x" });
    ipcMock.openWorkspace.mockResolvedValue(opened(workspace("/new")));
    await useApp.getState().openWorkspaceAt("/new");
    expect(useApp.getState().tabs).toEqual([]);
  });
});

describe("tabs", () => {
  beforeEach(() => useApp.setState({ workspace: workspace() }));

  it("opens a request once and expands its ancestors", () => {
    const { openRequest } = useApp.getState();
    openRequest("collections/A/one.request.json");
    openRequest("collections/A/one.request.json");

    const s = useApp.getState();
    expect(s.tabs).toHaveLength(1);
    expect(s.activeTab).toBe("collections/A/one.request.json");
    expect(s.expanded["collections/A"]).toBe(true);
  });

  it("activates the right-hand neighbour when closing the active tab", () => {
    const { openRequest } = useApp.getState();
    openRequest("collections/A/one.request.json");
    openRequest("collections/A/two.request.json");
    useApp.getState().setActiveTab("collections/A/one.request.json");
    useApp.getState().closeTab("collections/A/one.request.json");
    expect(useApp.getState().activeTab).toBe("collections/A/two.request.json");

    useApp.getState().closeTab("collections/A/two.request.json");
    expect(useApp.getState().activeTab).toBeNull();
  });

  it("drops tabs for requests deleted on disk when reloading", async () => {
    const { openRequest } = useApp.getState();
    openRequest("collections/A/one.request.json");
    openRequest("collections/A/two.request.json");
    ipcMock.reloadWorkspace.mockResolvedValue(workspace("/ws", ["collections/A/one.request.json"]));
    await useApp.getState().reloadWorkspace();

    const s = useApp.getState();
    expect(s.tabs.map((t) => t.path)).toEqual(["collections/A/one.request.json"]);
    expect(s.activeTab).toBe("collections/A/one.request.json");
  });
});
