import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestDoc } from "../lib/types";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, inspectRequest: vi.fn().mockResolvedValue(null) }, confirmDialog: vi.fn() };
});

const { RequestEditor } = await import("./RequestEditor");
const { isDirty, useEditors } = await import("../store/editors");
const { emptyRequest } = await import("../lib/http");

const KEY = "collections/Shop/List.request.json";
const doc: RequestDoc = { ...emptyRequest(), id: "r", name: "List", url: "https://x/orders?search=Cash&store=3&status=4" };

const editor = () => useEditors.getState().editors[KEY];

function Harness() {
  const current = useEditors((s) => s.editors[KEY]);
  return <RequestEditor tabKey={KEY} editor={current} />;
}

beforeEach(() => {
  useEditors.getState().reset();
  useEditors.getState().openScratch(KEY);
  useEditors.setState((s) => ({ editors: { [KEY]: { ...s.editors[KEY], filePath: KEY, saved: doc, draft: doc } } }));
});

describe("query parameters", () => {
  const table = () => screen.getByRole("table", { name: "Query parameters" });
  const checkbox = (name: string) => within(table()).getByRole("checkbox", { name: `Enable ${name}` }) as HTMLInputElement;
  const keys = () => within(table()).getAllByRole("checkbox").map((c) => c.getAttribute("aria-label")!.replace("Enable ", ""));
  const badge = () => screen.getByRole("tab", { name: /^Params/ }).textContent;

  it("switches a parameter off and on without losing it or its place", () => {
    render(<Harness />);
    expect(badge()).toBe("Params3");

    fireEvent.click(checkbox("store"));
    expect(editor().draft.url).toBe("https://x/orders?search=Cash&status=4");
    expect(editor().draft.disabledParams).toEqual([{ key: "store", value: "3", index: 1 }]);
    expect(keys()).toEqual(["search", "store", "status"]);
    expect(checkbox("store").checked).toBe(false);
    expect(badge()).toBe("Params2");
    expect(isDirty(editor())).toBe(true);

    fireEvent.click(checkbox("store"));
    expect(editor().draft.url).toBe(doc.url);
    expect(isDirty(editor())).toBe(false);
  });

  it("edits and removes a disabled parameter", () => {
    render(<Harness />);
    fireEvent.click(checkbox("store"));
    fireEvent.change(within(table()).getByLabelText("Value 2"), { target: { value: "14" } });
    expect(editor().draft.disabledParams).toEqual([{ key: "store", value: "14", index: 1 }]);
    expect(editor().draft.url).toBe("https://x/orders?search=Cash&status=4");

    fireEvent.click(within(table()).getByRole("button", { name: "Remove store" }));
    expect(editor().draft.disabledParams).toEqual([]);
    expect(keys()).toEqual(["search", "status"]);
  });

  it("drops disabled parameters when a cURL command replaces the request", () => {
    render(<Harness />);
    fireEvent.click(checkbox("store"));
    fireEvent.paste(screen.getByLabelText("URL"), { clipboardData: { getData: () => "curl https://y/items?a=1" } });
    expect(editor().draft.url).toBe("https://y/items?a=1");
    expect(editor().draft.disabledParams).toEqual([]);
  });
});
