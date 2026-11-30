import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../lib/types";

const interopMock = vi.hoisted(() => ({
  importCollection: vi.fn(),
  importEnvironments: vi.fn(),
  openFile: vi.fn(),
  openBrunoFolder: vi.fn(),
  exportData: vi.fn(),
  exportFolder: vi.fn(),
}));
const saveTextFile = vi.hoisted(() => vi.fn());
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: { ...actual.ipc, interop: interopMock, saveTextFile, inspectRequest: vi.fn().mockResolvedValue(null) },
    confirmDialog: vi.fn(),
  };
});

HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const { InteropImportDialog } = await import("./InteropImportDialog");
const { CurlImportDialog } = await import("./CurlImportDialog");
const { ExportDialog } = await import("./ExportDialog");
const { RequestEditor } = await import("./RequestEditor");
const { useApp } = await import("../store/app");
const { useEditors } = await import("../store/editors");

const workspace: Workspace = {
  id: "w",
  name: "W",
  description: null,
  path: "/ws",
  collections: [{ kind: "collection", id: null, name: "Shop", path: "collections/Shop", order: null, method: null, url: null, children: [], examples: [] }],
  environments: [{ name: "Dev", path: "environments/Dev.json" } as Workspace["environments"][number]],
  warnings: [],
};

const postman = {
  info: { name: "Imported", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
  item: [
    {
      name: "Ping",
      request: { method: "GET", url: "https://x/ping" },
      event: [{ listen: "test", script: { exec: ["pm.test('ok', () => {});"] } }],
    },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  useEditors.getState().reset();
  useApp.setState({
    workspace,
    settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: ["/ws"], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false },
    interopImport: null,
    exportTarget: null,
    tabs: [],
    activeTab: null,
  });
});

describe("InteropImportDialog", () => {
  it("previews a Postman collection and leaves scripts out by default in a trusted workspace", async () => {
    interopMock.openFile.mockResolvedValue({ fileName: "c.json", path: "/tmp/c.json", text: JSON.stringify(postman) });
    interopMock.importCollection.mockResolvedValue({ result: { collectionPath: "collections/Imported" }, workspace });
    act(() => useApp.setState({ interopImport: "postman" }));
    render(<InteropImportDialog />);
    fireEvent.click(screen.getByRole("button", { name: /Choose file/ }));
    await screen.findByLabelText("Import preview");
    expect(screen.getByText(/1 request · 0 folders · 1 script/)).toBeTruthy();
    const scripts = screen.getByRole("checkbox", { name: /Import 1 script/ }) as HTMLInputElement;
    expect(scripts.checked).toBe(false);
    expect(screen.getByText(/run as soon as you send/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Import 1 request" }));
    await vi.waitFor(() => expect(interopMock.importCollection).toHaveBeenCalled());
    const plan = interopMock.importCollection.mock.calls[0][1];
    expect(plan.name).toBe("Imported");
    expect(plan.items[0].scripts).toEqual({ preRequest: "", postResponse: "" });
    await vi.waitFor(() => expect(useApp.getState().interopImport).toBeNull());
  });

  it("keeps scripts when the workspace isn't trusted, and imports environments", async () => {
    useApp.setState((s) => ({ settings: { ...s.settings!, trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false } }));
    interopMock.openFile.mockResolvedValue({ fileName: "c.json", path: "/tmp/c.json", text: JSON.stringify(postman) });
    act(() => useApp.setState({ interopImport: "postman" }));
    const { unmount } = render(<InteropImportDialog />);
    fireEvent.click(screen.getByRole("button", { name: /Choose file/ }));
    await screen.findByLabelText("Import preview");
    expect((screen.getByRole("checkbox", { name: /Import 1 script/ }) as HTMLInputElement).checked).toBe(true);
    unmount();

    interopMock.openFile.mockResolvedValue({
      fileName: "e.json",
      path: "/tmp/e.json",
      text: JSON.stringify({ name: "Prod", values: [{ key: "t", value: "s", type: "secret" }], _postman_variable_scope: "environment" }),
    });
    interopMock.importEnvironments.mockResolvedValue({ paths: ["environments/Prod.json"], workspace });
    render(<InteropImportDialog />);
    fireEvent.click(screen.getByRole("button", { name: /Choose file/ }));
    await screen.findByText(/1 secret, stored in the credential store/);
    fireEvent.click(screen.getByRole("button", { name: "Import 1 environment" }));
    await vi.waitFor(() => expect(interopMock.importEnvironments).toHaveBeenCalledWith("/ws", [{ name: "Prod", variables: [{ name: "t", value: "s", secret: true, enabled: true }] }]));
  });

  it("shows parse errors", async () => {
    interopMock.openFile.mockResolvedValue({ fileName: "bad.json", path: "/tmp/bad.json", text: "{ nope" });
    act(() => useApp.setState({ interopImport: "postman" }));
    render(<InteropImportDialog />);
    fireEvent.click(screen.getByRole("button", { name: /Choose file/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("isn't valid JSON");
  });
});

describe("CurlImportDialog", () => {
  it("opens a parsed command as a scratch request", async () => {
    act(() => useApp.setState({ interopImport: "curl" }));
    render(<CurlImportDialog />);
    fireEvent.change(screen.getByLabelText("cURL command"), { target: { value: "curl -X DELETE https://api.test/items/1 -x proxy:1" } });
    expect(screen.getByLabelText("cURL preview").textContent).toContain("DELETE https://api.test/items/1");
    expect(screen.getByText(/proxies/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    const key = useApp.getState().activeTab!;
    expect(key).toMatch(/^scratch:/);
    const draft = useEditors.getState().editors[key].draft;
    expect(draft.method).toBe("DELETE");
    expect(draft.url).toBe("https://api.test/items/1");
    expect(draft.name).toBe("/items/1");
  });

  it("reports commands it can't read", () => {
    act(() => useApp.setState({ interopImport: "curl" }));
    render(<CurlImportDialog />);
    fireEvent.change(screen.getByLabelText("cURL command"), { target: { value: "wget x" } });
    expect(screen.getByRole("alert").textContent).toMatch(/cURL command/);
    expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("pasting cURL into the URL field", () => {
  it("fills in the request", () => {
    useEditors.getState().openScratch("s1");
    render(<RequestEditor tabKey="s1" editor={useEditors.getState().editors.s1} />);
    const url = screen.getByLabelText("URL");
    fireEvent.paste(url, { clipboardData: { getData: () => "curl https://api.test/x -H 'X-A: 1' --data-raw '{\"a\":1}' --cert c.pem" } });
    const e = useEditors.getState().editors.s1;
    expect(e.draft.method).toBe("POST");
    expect(e.draft.url).toBe("https://api.test/x");
    expect(e.draft.headers).toEqual([{ key: "X-A", value: "1" }]);
    expect(e.draft.body).toEqual({ type: "json", text: '{"a":1}' });
    expect(e.importNotes?.join(" ")).toMatch(/client certificates/);
  });
});

describe("ExportDialog", () => {
  it("exports a collection as Postman and lists what wasn't representable", async () => {
    interopMock.exportData.mockResolvedValue({
      kind: "collection",
      environments: [],
      problems: [],
      root: { path: "collections/Shop", name: "Shop", description: "", headers: [{ key: "X-Team", value: "core" }], auth: { type: "inherit" }, variables: [], items: [] },
    });
    saveTextFile.mockResolvedValue("C:/out/Shop.postman_collection.json");
    act(() => useApp.setState({ exportTarget: "collections/Shop" }));
    render(<ExportDialog />);
    fireEvent.click(screen.getByRole("checkbox", { name: /Include the workspace's environments/ }));
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    await screen.findByText(/Exported to/);
    expect(interopMock.exportData).toHaveBeenCalledWith("/ws", "collections/Shop", true);
    expect(saveTextFile.mock.calls[0][1]).toBe("Shop.postman_collection.json");
    expect(JSON.parse(saveTextFile.mock.calls[0][4]).info.name).toBe("Shop");
    expect(screen.getByText(/Collection headers aren't supported by Postman/)).toBeTruthy();
  });

  it("exports Bruno into a new folder", async () => {
    interopMock.exportData.mockResolvedValue({
      kind: "folder",
      environments: [],
      problems: [],
      root: { path: "collections/Shop", name: "Shop", description: "", headers: [], auth: { type: "inherit" }, variables: [], items: [] },
    });
    interopMock.exportFolder.mockResolvedValue(null);
    act(() => useApp.setState({ exportTarget: "collections/Shop" }));
    render(<ExportDialog />);
    fireEvent.click(screen.getByRole("radio", { name: /Bruno collection/ }));
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    await vi.waitFor(() => expect(interopMock.exportFolder).toHaveBeenCalled());
    const [, folderName, files] = interopMock.exportFolder.mock.calls[0];
    expect(folderName).toBe("Shop");
    expect(files.map((f: { path: string }) => f.path)).toEqual(["bruno.json", "collection.bru"]);
    // Cancelled in the folder dialog: still on the options screen.
    expect(screen.queryByText(/Exported to/)).toBeNull();
  });
});
