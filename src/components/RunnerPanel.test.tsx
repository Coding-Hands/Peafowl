import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEvent, RunItemResult, RunSummary, TreeNode } from "../lib/types";

const runnerMock = vi.hoisted(() => ({ run: vi.fn(), cancel: vi.fn(), openDataFile: vi.fn() }));
const saveTextFile = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => [] as ((e: { payload: unknown }) => void)[]);

vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, runner: runnerMock, saveTextFile, setWorkspaceTrust: vi.fn() }, confirmDialog: vi.fn() };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => {
    listeners.push(cb);
    return () => listeners.splice(listeners.indexOf(cb), 1);
  }),
}));

const { RunnerPanel, requestsUnder } = await import("./RunnerPanel");
const { ScriptsSection } = await import("./ScriptsEditor");
const { useApp } = await import("../store/app");
const { useRunner } = await import("../store/runner");

const req = (name: string, path: string): TreeNode => ({ kind: "request", id: null, name, path, order: null, method: "GET", url: "", children: [], examples: [] });
const collection: TreeNode = {
  kind: "collection",
  id: null,
  name: "Shop",
  path: "collections/Shop",
  order: null,
  method: null,
  url: null,
  examples: [],
  children: [
    req("Login", "collections/Shop/Login.request.json"),
    { kind: "folder", id: null, name: "Orders", path: "collections/Shop/Orders", order: null, method: null, url: null, children: [req("List", "collections/Shop/Orders/List.request.json")], examples: [] },
  ],
};

const result = (over: Partial<RunItemResult>): RunItemResult => ({
  iteration: 1,
  index: 0,
  path: "collections/Shop/Login.request.json",
  name: "Login",
  method: "POST",
  url: "https://api/login",
  status: 200,
  statusText: "OK",
  timeMs: 50,
  size: 2,
  error: null,
  preScript: null,
  postScript: { tests: [{ name: "logged in", passed: true, error: null }], logs: [{ level: "log", text: "token saved" }], vars: {}, error: null, durationMs: 1 },
  scriptsSkipped: false,
  passed: true,
  ...over,
});

const TAB = { key: "runner:collections/Shop", kind: "runner" as const, path: "collections/Shop" };

beforeEach(() => {
  vi.resetAllMocks();
  runnerMock.cancel.mockResolvedValue(true);
  listeners.length = 0;
  useRunner.getState().reset();
  useApp.setState({
    workspace: { id: "w", name: "W", description: null, path: "/ws", collections: [collection], environments: [], warnings: [] },
    settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: ["/ws"], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false },
    tabs: [TAB],
    activeTab: TAB.key,
  });
});

describe("RunnerPanel", () => {
  it("lists requests in tree order", () => {
    expect(requestsUnder(collection).map((n) => n.name)).toEqual(["Login", "List"]);
  });

  it("runs, shows live results and exports reports", async () => {
    let finish: (s: RunSummary) => void = () => {};
    runnerMock.run.mockImplementation(() => new Promise((r) => (finish = r)));
    useApp.getState().openRunner("collections/Shop");
    render(<RunnerPanel tab={TAB} />);
    expect(screen.getByText(/2 requests in tree order/)).toBeTruthy();
    expect(screen.queryByText(/don't run until you trust it/)).toBeNull();

    fireEvent.change(screen.getByLabelText("Iterations"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: /Run/ }));
    await vi.waitFor(() => expect(runnerMock.run).toHaveBeenCalled());
    const [workspacePath, runId, options] = runnerMock.run.mock.calls[0];
    expect(workspacePath).toBe("/ws");
    expect(options).toMatchObject({ containerPath: "collections/Shop", iterations: 2, delayMs: 0, stopOnFailure: false, data: [] });
    expect(screen.getByRole("button", { name: /Stop/ })).toBeTruthy();

    const emit = (e: RunEvent) => act(() => listeners.forEach((l) => l({ payload: e })));
    emit({ type: "started", runId, iterations: 2, requests: ["a", "b"] });
    const failed = result({
      index: 1,
      name: "List",
      path: "collections/Shop/Orders/List.request.json",
      passed: false,
      postScript: { tests: [{ name: "has orders", passed: false, error: "expected 0 to equal 2" }], logs: [], vars: {}, error: null, durationMs: 1 },
    });
    emit({ type: "result", runId, result: result({}) });
    emit({ type: "result", runId, result: failed });
    // Events of other runs are ignored.
    emit({ type: "result", runId: "other", result: result({ name: "Stray" }) });
    expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0);
    expect(screen.queryByText("Stray")).toBeNull();
    expect(screen.getByText("expected 0 to equal 2")).toBeTruthy(); // failed rows start expanded
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");

    await act(async () =>
      finish({
        runId,
        containerPath: "collections/Shop",
        iterations: 2,
        requests: ["a", "b"],
        results: [result({}), failed],
        cancelled: false,
        stoppedOnFailure: false,
        startedAt: 0,
        durationMs: 120,
        scriptsTrusted: true,
      }),
    );
    expect(screen.getByText(/Run finished/)).toBeTruthy();
    expect(screen.getByText("1 passed")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Failed" }));
    expect(screen.queryByText("Login")).toBeNull();
    expect(screen.getByText("List")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Export JUnit XML" }));
    await vi.waitFor(() => expect(saveTextFile).toHaveBeenCalled());
    const [, fileName, , ext, xml] = saveTextFile.mock.calls[0];
    expect(fileName).toBe("Shop junit.xml");
    expect(ext).toBe("xml");
    expect(xml).toContain('<failure message="expected 0 to equal 2"/>');
    expect(listeners).toHaveLength(0);
  });

  it("uses one iteration per data row and warns when scripts can't run", async () => {
    useApp.setState((s) => ({ settings: { ...s.settings!, trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false } }));
    runnerMock.openDataFile.mockResolvedValue({ fileName: "users.csv", columns: ["user"], rows: [{ user: "ann" }, { user: "bob" }] });
    runnerMock.run.mockResolvedValue({ runId: "x", containerPath: "", iterations: 2, requests: [], results: [], cancelled: false, stoppedOnFailure: false, startedAt: 0, durationMs: 0, scriptsTrusted: false });
    useApp.getState().openRunner("collections/Shop");
    render(<RunnerPanel tab={TAB} />);
    expect(screen.getByText(/don't run until you trust it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Choose CSV or JSON/ }));
    await screen.findByText("users.csv");
    expect((screen.getByLabelText("Iterations") as HTMLInputElement).value).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: /Run/ }));
    await vi.waitFor(() => expect(runnerMock.run).toHaveBeenCalled());
    expect(runnerMock.run.mock.calls[0][2].data).toEqual([{ user: "ann" }, { user: "bob" }]);
  });

  it("stops a run", async () => {
    runnerMock.run.mockReturnValue(new Promise(() => {}));
    useApp.getState().openRunner("collections/Shop");
    render(<RunnerPanel tab={TAB} />);
    fireEvent.click(screen.getByRole("button", { name: /Run/ }));
    await vi.waitFor(() => expect(runnerMock.run).toHaveBeenCalled());
    runnerMock.cancel.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(runnerMock.cancel).toHaveBeenCalledWith(runnerMock.run.mock.calls[0][1]);
  });
});

describe("ScriptsSection", () => {
  it("inserts snippets into the selected script", () => {
    const onChange = vi.fn();
    render(<ScriptsSection scripts={{ preRequest: "", postResponse: "" }} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Insert snippet"), { target: { value: "0" } });
    expect(onChange).toHaveBeenCalledWith({ preRequest: "", postResponse: expect.stringContaining('test("Status is 200"') });
    fireEvent.click(screen.getByRole("radio", { name: /Pre-request/ }));
    fireEvent.change(screen.getByLabelText("Insert snippet"), { target: { value: "0" } });
    expect(onChange).toHaveBeenLastCalledWith({ preRequest: expect.stringContaining("vars.set"), postResponse: "" });
  });

  it("shows the trust banner only for untrusted workspaces with scripts", () => {
    const { rerender } = render(<ScriptsSection scripts={{ preRequest: "x()", postResponse: "" }} onChange={() => {}} />);
    expect(screen.queryByText(/don't run until you trust it/)).toBeNull();
    act(() => useApp.setState((s) => ({ settings: { ...s.settings!, trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false } })));
    rerender(<ScriptsSection scripts={{ preRequest: "x()", postResponse: "" }} onChange={() => {}} />);
    expect(screen.getByText(/don't run until you trust it/)).toBeTruthy();
  });
});
