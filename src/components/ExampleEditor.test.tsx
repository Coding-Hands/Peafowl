import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestDoc, Workspace } from "../lib/types";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, inspectRequest: vi.fn().mockResolvedValue(null) }, confirmDialog: vi.fn() };
});

// The resizable panels measure themselves; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const { Sidebar } = await import("./Sidebar");
const { TabContent } = await import("./Tabs");
const { useApp } = await import("../store/app");
const { useEditors } = await import("../store/editors");
const { emptyRequest } = await import("../lib/http");

const PATH = "collections/Shop/Create.request.json";

const workspace: Workspace = {
  id: "w",
  name: "W",
  description: null,
  path: "/ws",
  collections: [
    {
      kind: "collection",
      id: null,
      name: "Shop",
      path: "collections/Shop",
      order: null,
      method: null,
      url: null,
      examples: [],
      children: [
        {
          kind: "request",
          id: "r",
          name: "Create",
          path: PATH,
          order: null,
          method: "POST",
          url: "https://x",
          children: [],
          examples: [
            { name: "Created", status: 201 },
            { name: "Body only", status: null },
          ],
        },
      ],
    },
  ],
  environments: [],
  warnings: [],
};

const doc: RequestDoc = {
  ...emptyRequest(),
  id: "r",
  name: "Create",
  method: "POST",
  url: "https://x",
  headers: [{ key: "X-Req", value: "1" }],
  examples: [
    {
      name: "Created",
      summary: "",
      method: "POST",
      url: "https://x?dry=1",
      headers: [],
      body: { type: "json", text: '{"qty":1}' },
      response: { status: 201, statusText: "Created", headers: [{ key: "Location", value: "/orders/7" }], body: { type: "json", text: '{"id":7}' } },
    },
    { name: "Body only", summary: "", body: { type: "text", text: "hi" } },
  ],
};

beforeEach(() => {
  useEditors.getState().reset();
  useEditors.setState({
    editors: {
      [PATH]: { ...useEditors.getState().editors[PATH], ...readyEditor() },
    },
  });
  useApp.setState({ workspace, tabs: [], activeTab: null, expanded: { "collections/Shop": true } });
});

function readyEditor() {
  useEditors.getState().openScratch("tmp");
  const base = useEditors.getState().editors.tmp;
  return { ...base, filePath: PATH, saved: doc, draft: doc };
}

describe("examples in the sidebar", () => {
  it("lists a request's examples under a chevron and opens one", () => {
    render(<Sidebar />);
    expect(screen.queryByRole("treeitem", { name: /Created/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show examples of Create" }));
    const created = screen.getByRole("treeitem", { name: /Created/ });
    expect(created.textContent).toContain("201");
    expect(screen.getByRole("treeitem", { name: /Body only/ }).textContent).toContain("e.g.");

    fireEvent.click(created);
    const s = useApp.getState();
    expect(s.activeTab).toBe(PATH);
    expect(s.tabs[0].example).toBe(0);
    expect(created.getAttribute("aria-selected")).toBe("true");
  });
});

describe("the example view", () => {
  it("edits the example's request and response as unsaved changes of the request", () => {
    act(() => useApp.getState().openExample(PATH, 0));
    render(<TabContent />);
    expect(screen.getByRole("heading", { name: "Created" })).toBeTruthy();
    expect((screen.getByLabelText("Example URL") as HTMLInputElement).value).toBe("https://x?dry=1");

    fireEvent.change(screen.getByLabelText("Response status code"), { target: { value: "202" } });
    fireEvent.change(screen.getByLabelText("Example URL"), { target: { value: "https://y" } });
    const draft = useEditors.getState().editors[PATH].draft;
    expect(draft.examples[0].response?.status).toBe(202);
    expect(draft.examples[0].url).toBe("https://y");
    expect(draft.url).toBe("https://x");
    expect(screen.getByRole("button", { name: /^Save$/ })).toBeTruthy();
  });

  it("shows the request's values for a body-only example and can copy it into the request", () => {
    act(() => useApp.getState().openExample(PATH, 1));
    render(<TabContent />);
    expect((screen.getByLabelText("Example URL") as HTMLInputElement).value).toBe("https://x");
    expect(screen.getByText(/doesn't store its own method, URL or headers/)).toBeTruthy();
    expect(screen.getByText("This example has no saved response.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Use in request" }));
    const draft = useEditors.getState().editors[PATH].draft;
    expect(draft.body).toEqual({ type: "text", text: "hi" });
    expect(draft.headers).toEqual([{ key: "X-Req", value: "1" }]);
    expect(useApp.getState().tabs[0].example).toBeNull();
  });
});
