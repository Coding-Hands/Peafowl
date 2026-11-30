import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenedWorkspace, Settings, Workspace } from "../lib/types";
import type { EnvDraft } from "./docs";

const ipcMock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  removeRecentWorkspace: vi.fn(),
  openWorkspace: vi.fn(),
  initWorkspace: vi.fn(),
  reloadWorkspace: vi.fn(),
  readRequest: vi.fn(),
  readEnvironment: vi.fn(),
  renameItem: vi.fn(),
  createItem: vi.fn(),
  deleteItem: vi.fn(),
  inspectRequest: vi.fn(),
  saveRequest: vi.fn(),
  sendRequest: vi.fn(),
  cancelRequest: vi.fn(),
  saveResponseBody: vi.fn(),
}));
const confirmMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: ipcMock,
  pickFolder: vi.fn(),
  confirmDialog: confirmMock,
}));

const { useApp } = await import("./app");
const { useEditors } = await import("./editors");
const { emptyRequest } = await import("../lib/http");

const outcome = (o: Record<string, unknown>) => ({
  response: null,
  error: null,
  preScript: null,
  postScript: null,
  scriptsSkipped: false,
  ...o,
});

const settings: Settings = { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false };

const request = (path: string) => ({
  kind: "request" as const,
  id: path,
  name: path.split("/").pop()!,
  path,
  order: null,
  method: "GET",
  url: null,
  children: [],
  examples: [],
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
      examples: [],
    },
  ],
  environments: [{ id: "e1", name: "Dev", path: "environments/Dev.json" }],
  warnings: [],
});

const opened = (ws: Workspace): OpenedWorkspace => ({ workspace: ws, settings });

beforeEach(() => {
  vi.resetAllMocks();
  ipcMock.cancelRequest.mockResolvedValue(true);
  useEditors.setState({ editors: {} });
  useApp.setState({
    settings,
    workspace: null,
    error: null,
    pendingInit: null,
    tabs: [],
    activeTab: null,
    expanded: {},
    pendingClose: null,
  });
});

const ONE = "collections/A/one.request.json";
const doc = (url = "https://x") => ({ ...emptyRequest(), id: "r1", name: "one", url });

/** Opens ONE in a tab with its editor loaded, optionally with an unsaved edit. */
async function openOne({ dirty = false } = {}) {
  useApp.setState({ workspace: workspace() });
  ipcMock.readRequest.mockResolvedValue(doc());
  useApp.getState().openRequest(ONE);
  await useEditors.getState().openFile(ONE, "/ws", ONE);
  if (dirty) useEditors.getState().update(ONE, (d) => ({ ...d, url: "https://changed" }));
}

describe("unsaved changes", () => {
  it("asks before closing a dirty tab, and closes clean tabs directly", async () => {
    await openOne({ dirty: true });
    useApp.getState().closeTab(ONE);
    expect(useApp.getState().pendingClose).toBe(ONE);
    expect(useApp.getState().tabs).toHaveLength(1);

    await useApp.getState().resolvePendingClose("cancel");
    expect(useApp.getState().tabs).toHaveLength(1);

    await useApp.getState().resolvePendingClose("cancel");
    useApp.getState().closeTab(ONE);
    await useApp.getState().resolvePendingClose("discard");
    expect(useApp.getState().tabs).toHaveLength(0);
    expect(useEditors.getState().editors[ONE]).toBeUndefined();
  });

  it("saves then closes, but keeps the tab if saving fails", async () => {
    await openOne({ dirty: true });
    ipcMock.saveRequest.mockRejectedValueOnce({ kind: "io", message: "disk full" });
    useApp.getState().closeTab(ONE);
    await useApp.getState().resolvePendingClose("save");
    expect(useApp.getState().tabs).toHaveLength(1);
    expect(useEditors.getState().editors[ONE].saveError?.message).toBe("disk full");

    ipcMock.saveRequest.mockResolvedValueOnce(doc("https://changed"));
    useApp.getState().closeTab(ONE);
    await useApp.getState().resolvePendingClose("save");
    expect(ipcMock.saveRequest).toHaveBeenLastCalledWith("/ws", ONE, expect.objectContaining({ url: "https://changed" }));
    expect(useApp.getState().tabs).toHaveLength(0);
  });

  it("asks before switching workspaces with unsaved changes", async () => {
    await openOne({ dirty: true });
    confirmMock.mockResolvedValueOnce(false);
    await useApp.getState().openWorkspaceAt("/other");
    expect(ipcMock.openWorkspace).not.toHaveBeenCalled();
    expect(useApp.getState().workspace?.path).toBe("/ws");

    confirmMock.mockResolvedValueOnce(true);
    ipcMock.openWorkspace.mockResolvedValue(opened(workspace("/other")));
    await useApp.getState().openWorkspaceAt("/other");
    expect(useApp.getState().workspace?.path).toBe("/other");
    expect(useEditors.getState().editors).toEqual({});
  });

  it("does not ask when nothing is dirty", async () => {
    await openOne();
    ipcMock.openWorkspace.mockResolvedValue(opened(workspace("/other")));
    await useApp.getState().openWorkspaceAt("/other");
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it("keeps dirty and scratch tabs when their files disappear on reload", async () => {
    await openOne({ dirty: true });
    useApp.getState().newScratchRequest();
    ipcMock.reloadWorkspace.mockResolvedValue(workspace("/ws", []));
    await useApp.getState().reloadWorkspace();
    expect(useApp.getState().tabs).toHaveLength(2);
  });
});

describe("editor sending", () => {
  it("shows the response of the latest send only", async () => {
    await openOne();
    let resolveFirst: (v: unknown) => void = () => {};
    ipcMock.sendRequest.mockReturnValueOnce(new Promise((r) => (resolveFirst = r)));
    const first = useEditors.getState().send(ONE, { workspacePath: "/ws", environmentPath: null });
    expect(useEditors.getState().editors[ONE].inflight).not.toBeNull();

    // Cancelling marks the request cancelled at once; a late result is ignored.
    useEditors.getState().cancel(ONE);
    expect(ipcMock.cancelRequest).toHaveBeenCalled();
    resolveFirst(outcome({ response: { status: 200 } }));
    await first;
    const editor = useEditors.getState().editors[ONE];
    expect(editor.inflight).toBeNull();
    expect(editor.response).toBeNull();
    expect(editor.responseError?.kind).toBe("cancelled");
  });

  it("sends the draft and stores the response", async () => {
    await openOne({ dirty: true });
    ipcMock.sendRequest.mockResolvedValue(outcome({ response: { status: 201 } }));
    useApp.getState().sendTab(ONE);
    await vi.waitFor(() => expect(useEditors.getState().editors[ONE].response).not.toBeNull());
    expect(ipcMock.sendRequest).toHaveBeenCalledWith(
      "/ws",
      { requestPath: ONE, environmentPath: null },
      expect.objectContaining({ url: "https://changed", method: "GET", variables: [], scripts: { preRequest: "", postResponse: "" } }),
    );
    expect(useEditors.getState().editors[ONE].response).toEqual({ status: 201 });
    // The inspection is refreshed after sending (tokens may have changed).
    await vi.waitFor(() => expect(ipcMock.inspectRequest).toHaveBeenCalled());
  });

  it("keeps script results, including when a pre-request script stops the send", async () => {
    await openOne();
    const pre = { tests: [], logs: [{ level: "log", text: "hi" }], vars: {}, error: "Error: nope", durationMs: 1 };
    ipcMock.sendRequest.mockResolvedValue(
      outcome({ error: { kind: "script", message: "Pre-request script failed: Error: nope" }, preScript: pre }),
    );
    useApp.getState().sendTab(ONE);
    await vi.waitFor(() => expect(useEditors.getState().editors[ONE].responseError).not.toBeNull());
    const editor = useEditors.getState().editors[ONE];
    expect(editor.response).toBeNull();
    expect(editor.responseError?.kind).toBe("script");
    expect(editor.preScript?.logs[0].text).toBe("hi");

    const post = { tests: [{ name: "ok", passed: true, error: null }], logs: [], vars: { a: "1" }, error: null, durationMs: 1 };
    ipcMock.sendRequest.mockResolvedValue(outcome({ response: { status: 200 }, postScript: post, scriptsSkipped: false }));
    useApp.getState().sendTab(ONE);
    await vi.waitFor(() => expect(useEditors.getState().editors[ONE].response).not.toBeNull());
    expect(useEditors.getState().editors[ONE].responseError).toBeNull();
    expect(useEditors.getState().editors[ONE].preScript).toBeNull();
    expect(useEditors.getState().editors[ONE].postScript?.tests).toHaveLength(1);
  });

  it("keeps edits made while a save is in progress", async () => {
    await openOne({ dirty: true });
    let finish: (v: unknown) => void = () => {};
    ipcMock.saveRequest.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const saving = useEditors.getState().save(ONE, "/ws");
    useEditors.getState().update(ONE, (d) => ({ ...d, url: "https://newer" }));
    finish(doc("https://changed"));
    await saving;
    const editor = useEditors.getState().editors[ONE];
    expect(editor.draft.url).toBe("https://newer");
    expect(editor.saved.url).toBe("https://changed");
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
    useApp.setState({ workspace: workspace("/old"), tabs: [{ key: "x", kind: "request", path: "x" }], activeTab: "x" });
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
    expect(s.tabs.map((t) => t.key)).toEqual(["collections/A/one.request.json"]);
    expect(s.activeTab).toBe("collections/A/one.request.json");
  });
});

describe("environments, tree operations and docs", () => {
  it("sends with the selected environment", async () => {
    await openOne();
    useApp.setState({ settings: { ...settings, selectedEnvironments: { "/ws": "environments/Dev.json" }, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false } });
    ipcMock.sendRequest.mockResolvedValue(outcome({ response: { status: 200 } }));
    useApp.getState().sendTab(ONE);
    await vi.waitFor(() => expect(ipcMock.sendRequest).toHaveBeenCalled());
    expect(ipcMock.sendRequest.mock.calls[0][1]).toEqual({ requestPath: ONE, environmentPath: "environments/Dev.json" });
  });

  it("ignores a selected environment that no longer exists", async () => {
    await openOne();
    useApp.setState({ settings: { ...settings, selectedEnvironments: { "/ws": "environments/Gone.json" } } });
    ipcMock.sendRequest.mockResolvedValue(outcome({ response: { status: 200 } }));
    useApp.getState().sendTab(ONE);
    await vi.waitFor(() => expect(ipcMock.sendRequest).toHaveBeenCalled());
    expect(ipcMock.sendRequest.mock.calls[0][1].environmentPath).toBeNull();
  });

  it("renaming a folder moves open tabs, editors and expansion state with it", async () => {
    await openOne({ dirty: true });
    useApp.getState().toggleExpanded("collections/A", true);
    const renamed = "collections/B/one.request.json";
    ipcMock.renameItem.mockResolvedValue({ path: "collections/B", workspace: workspace("/ws", [renamed]) });
    const renaming = useApp.getState().renameItem("collections/A");
    useApp.getState().namePrompt!.resolve("B");
    await renaming;

    const s = useApp.getState();
    expect(s.tabs).toEqual([{ key: renamed, kind: "request", path: renamed }]);
    expect(s.activeTab).toBe(renamed);
    expect(s.expanded["collections/B"]).toBe(true);
    const editor = useEditors.getState().editors[renamed];
    expect(editor.filePath).toBe(renamed);
    expect(editor.draft.url).toBe("https://changed"); // unsaved edit survives
  });

  it("renaming a request updates the name held by its open editor", async () => {
    await openOne({ dirty: true });
    const renamed = "collections/A/uno.request.json";
    ipcMock.renameItem.mockResolvedValue({ path: renamed, workspace: workspace("/ws", [renamed]) });
    const renaming = useApp.getState().renameItem(ONE);
    useApp.getState().namePrompt!.resolve("uno");
    await renaming;
    const editor = useEditors.getState().editors[renamed];
    expect(editor.saved.name).toBe("uno");
    expect(editor.draft.name).toBe("uno");
  });

  it("cancelling the name prompt does nothing", async () => {
    useApp.setState({ workspace: workspace() });
    const creating = useApp.getState().createItem("collection", null);
    useApp.getState().namePrompt!.resolve(null);
    await creating;
    expect(ipcMock.createItem).not.toHaveBeenCalled();
    expect(useApp.getState().namePrompt).toBeNull();
  });

  it("deleting a folder closes the tabs inside it after confirmation", async () => {
    await openOne();
    confirmMock.mockResolvedValueOnce(false);
    await useApp.getState().deleteItem("collections/A");
    expect(ipcMock.deleteItem).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    ipcMock.deleteItem.mockResolvedValue(workspace("/ws", []));
    await useApp.getState().deleteItem("collections/A");
    expect(useApp.getState().tabs).toEqual([]);
    expect(useEditors.getState().editors[ONE]).toBeUndefined();
  });

  it("counts unsaved environment edits in the discard guard", async () => {
    const { useDocs } = await import("./docs");
    useApp.setState({ workspace: workspace() });
    ipcMock.readEnvironment.mockResolvedValue({
      id: "e1",
      name: "Dev",
      path: "environments/Dev.json",
      variables: [],
      storage: "os",
    });
    useApp.getState().openDoc("environment", "environments/Dev.json");
    await useDocs.getState().open("environment", "/ws", "environments/Dev.json");
    useDocs.getState().update<EnvDraft>("environment:environments/Dev.json", (d) => ({ ...d, name: "Dev 2" }));

    useApp.getState().closeTab("environment:environments/Dev.json");
    expect(useApp.getState().pendingClose).toBe("environment:environments/Dev.json");
  });
});

describe("examples", () => {
  const response = {
    responseId: "x",
    status: 201,
    statusText: "Created",
    httpVersion: "HTTP/1.1",
    headers: [{ name: "Content-Type", value: "application/json" }],
    contentType: "application/json",
    body: { kind: "text" as const, text: '{"id":7}' },
    size: 8,
    timing: { ttfbMs: 1, totalMs: 2 },
    url: "https://x",
    redirected: false,
    requestUrl: "https://x",
    streamed: false,
  };
  const example = (name: string, status = 200) => ({
    name,
    summary: "",
    method: "GET",
    url: "https://x",
    headers: [],
    body: { type: "none" as const },
    response: { status, statusText: "", headers: [], body: { type: "none" as const } },
  });

  /** saveRequest echoes what it was given, like a save that changes nothing. */
  function echoSaves() {
    ipcMock.saveRequest.mockImplementation(async (_ws: string, _path: string, d: unknown) => structuredClone(d));
    ipcMock.reloadWorkspace.mockResolvedValue(workspace());
  }

  it("saves a response as an example at once, leaving other unsaved edits unsaved", async () => {
    await openOne({ dirty: true });
    useEditors.setState((s) => ({ editors: { ...s.editors, [ONE]: { ...s.editors[ONE], response } } }));
    echoSaves();

    const saving = useApp.getState().saveResponseAsExample(ONE);
    expect(useApp.getState().namePrompt?.initial).toBe("201 Created");
    useApp.getState().namePrompt!.resolve("Created");
    await saving;

    const written = ipcMock.saveRequest.mock.calls[0][2];
    expect(written.url).toBe("https://x"); // the request on disk, not the draft
    expect(written.examples).toHaveLength(1);
    expect(written.examples[0]).toMatchObject({
      name: "Created",
      url: "https://changed", // the request as it was sent
      response: { status: 201, headers: [{ key: "Content-Type", value: "application/json" }], body: { type: "json", text: '{\n  "id": 7\n}' } },
    });
    const editor = useEditors.getState().editors[ONE];
    expect(editor.saved.examples).toEqual(written.examples);
    expect(editor.draft.examples).toEqual(written.examples);
    expect(editor.draft.url).toBe("https://changed");
    expect(useApp.getState().tabs[0].example).toBe(0);
  });

  it("renaming one example keeps unsaved edits to another", async () => {
    useApp.setState({ workspace: workspace() });
    ipcMock.readRequest.mockResolvedValue({ ...doc(), examples: [example("A"), example("B")] });
    useApp.getState().openRequest(ONE);
    await useEditors.getState().openFile(ONE, "/ws", ONE);
    useEditors.getState().update(ONE, (d) => ({ ...d, examples: d.examples.map((e, i) => (i === 1 ? { ...e, summary: "edited" } : e)) }));
    echoSaves();

    const renaming = useApp.getState().renameExample(ONE, 0);
    await vi.waitFor(() => expect(useApp.getState().namePrompt).not.toBeNull());
    useApp.getState().namePrompt!.resolve("B"); // taken: becomes "B 2"
    await renaming;

    const editor = useEditors.getState().editors[ONE];
    expect(editor.saved.examples.map((e) => [e.name, e.summary])).toEqual([["B 2", ""], ["B", ""]]);
    expect(editor.draft.examples.map((e) => [e.name, e.summary])).toEqual([["B 2", ""], ["B", "edited"]]);
  });

  it("deleting an example keeps the tab on the example it was showing", async () => {
    useApp.setState({ workspace: workspace() });
    ipcMock.readRequest.mockResolvedValue({ ...doc(), examples: [example("A"), example("B")] });
    useApp.getState().openExample(ONE, 1);
    await useEditors.getState().openFile(ONE, "/ws", ONE);
    confirmMock.mockResolvedValue(true);
    echoSaves();

    await useApp.getState().deleteExample(ONE, 0);
    expect(ipcMock.saveRequest.mock.calls[0][2].examples.map((e: { name: string }) => e.name)).toEqual(["B"]);
    expect(useApp.getState().tabs[0].example).toBe(0);

    await useApp.getState().deleteExample(ONE, 0);
    expect(useApp.getState().tabs[0].example).toBeNull();
  });
});
