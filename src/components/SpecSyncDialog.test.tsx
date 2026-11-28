import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stringify as toYaml } from "yaml";
import { emptyRequest } from "../lib/http";
import type { Workspace } from "../lib/types";

const openapiMock = vi.hoisted(() => ({ syncInfo: vi.fn(), syncApply: vi.fn(), fetch: vi.fn(), openFile: vi.fn(), readRef: vi.fn(), import: vi.fn() }));
const readRequest = vi.hoisted(() => vi.fn());
const saveRequest = vi.hoisted(() => vi.fn());
const deleteItem = vi.hoisted(() => vi.fn());
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return {
    ...actual,
    ipc: { ...actual.ipc, openapi: openapiMock, readRequest, saveRequest, deleteItem, reloadWorkspace: vi.fn().mockResolvedValue(null) },
  };
});
// jsdom has no Workers: run the worker task in-process.
vi.mock("../openapi/client", async () => {
  const { specDiff } = await import("../openapi/tasks");
  return { diffInWorker: (input: Parameters<typeof specDiff>[0]) => specDiff(input, () => Promise.reject(new Error("no refs"))) };
});

HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const { SpecSyncDialog } = await import("./SpecSyncDialog");
const { useApp } = await import("../store/app");

const op = (operationId: string, extra: Record<string, unknown> = {}) => ({ operationId, tags: ["Orders"], summary: operationId, responses: { "200": { description: "OK" } }, ...extra });
const v1 = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "1.0.0" },
  paths: { "/orders/{id}": { get: op("getOrder"), delete: op("deleteOrder") } },
};
const v2 = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "2.0.0" },
  paths: {
    "/orders/{id}": { get: op("getOrder", { parameters: [{ name: "expand", in: "query", required: true, schema: { type: "string" }, example: "items" }] }) },
    "/orders": { get: op("listOrders") },
  },
};
const workspace: Workspace = { id: "w", name: "W", description: null, path: "/ws", collections: [], environments: [], warnings: [] };

beforeEach(() => {
  vi.resetAllMocks();
  useApp.setState({ workspace, specSync: null, tabs: [], activeTab: null });
  openapiMock.syncInfo.mockResolvedValue({
    name: "Orders",
    openapi: { version: "1.0.0", copy: "openapi/orders.yaml", source: { url: "https://api.test/openapi.yaml" } },
    specCopy: toYaml(v1),
    requests: [
      { path: "collections/Orders/Orders/getOrder.request.json", name: "Get it", folder: "Orders", openapi: { operationId: "getOrder", method: "get", path: "/orders/{id}" } },
      { path: "collections/Orders/Orders/deleteOrder.request.json", name: "Delete it", folder: "Orders", openapi: { operationId: "deleteOrder", method: "delete", path: "/orders/{id}" } },
    ],
  });
  openapiMock.fetch.mockResolvedValue(JSON.stringify(v2));
  openapiMock.syncApply.mockResolvedValue(workspace);
});

describe("SpecSyncDialog", () => {
  it("reviews and applies changes, keeping user edits", async () => {
    // The user renamed the request and edited its description.
    readRequest.mockResolvedValue({
      ...emptyRequest(),
      name: "Get it",
      url: "{{baseUrl}}/orders/{{id}}",
      variables: [{ name: "id", value: "" }],
      description: "My own notes",
      scripts: { preRequest: "", postResponse: "test('a', () => {});" },
    });
    act(() => useApp.setState({ specSync: "collections/Orders" }));
    render(<SpecSyncDialog />);
    const url = (await screen.findByLabelText("New spec URL")) as HTMLInputElement;
    expect(url.value).toBe("https://api.test/openapi.yaml");
    fireEvent.click(screen.getByRole("button", { name: "Load URL" }));
    await screen.findByLabelText("Spec changes");
    expect(screen.getByText("API version: 1.0.0 → 2.0.0")).toBeTruthy();
    expect(screen.getByText("New query parameter `expand` (required)")).toBeTruthy();
    expect(screen.getByText("Changed (1)")).toBeTruthy();
    expect(screen.getByText("New operations (1)")).toBeTruthy();
    expect(screen.getByText("Removed operations (1)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Apply 2 changes" }));
    await screen.findByLabelText("Sync result");
    const saved = saveRequest.mock.calls[0][2];
    expect(saved.url).toBe("{{baseUrl}}/orders/{{id}}?expand=items");
    expect(saved.description).toBe("My own notes");
    expect(saved.name).toBe("Get it");
    expect(saved.scripts.postResponse).toContain("test(");
    expect(deleteItem).not.toHaveBeenCalled(); // removals are opt-in
    const apply = openapiMock.syncApply.mock.calls[0][2];
    expect(apply.add.map((a: { folder: string; request: { name: string; method: string } }) => [a.folder, a.request.name, a.request.method])).toEqual([["Orders", "listOrders", "GET"]]);
    expect(apply.requestMeta).toEqual([{ path: "collections/Orders/Orders/getOrder.request.json", openapi: { operationId: "getOrder", method: "get", path: "/orders/{id}" } }]);
    expect(apply.openapi.version).toBe("2.0.0");
    expect(apply.specCopy[0]).toBe("openapi.yaml");
    expect(screen.getByText(/Updated 1 request, added 1, moved 0 to the trash/)).toBeTruthy();
    // The spec didn't change the description, so the edit is kept without a conflict.
    expect(screen.queryByText(/Kept as you had them/)).toBeNull();
  });

  it("explains when a collection can't be compared", async () => {
    openapiMock.syncInfo.mockResolvedValue({ name: "Manual", openapi: null, specCopy: null, requests: [] });
    act(() => useApp.setState({ specSync: "collections/Manual" }));
    render(<SpecSyncDialog />);
    expect(await screen.findByText(/wasn't imported from an OpenAPI spec/)).toBeTruthy();
  });
});
