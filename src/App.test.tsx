import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./lib/types";

const ipcMock = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  removeRecentWorkspace: vi.fn(),
  openWorkspace: vi.fn(),
  initWorkspace: vi.fn(),
  reloadWorkspace: vi.fn(),
}));

vi.mock("./lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/ipc")>()),
  ipc: ipcMock,
  pickFolder: vi.fn(),
}));

// jsdom has no ResizeObserver, matchMedia or <dialog> modal support.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const { default: App } = await import("./App");
const { useApp } = await import("./store/app");

const settings: Settings = {
  theme: "system",
  recentWorkspaces: [{ path: "C:\\work\\orders", name: "Orders API", openedAt: 1 }],
  panelLayouts: {},
  selectedEnvironments: {},
  gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  useApp.setState({ settings: null, workspace: null, error: null, pendingInit: null, tabs: [], activeTab: null });
});

describe("App", () => {
  it("renders while settings are still loading", () => {
    ipcMock.getSettings.mockReturnValue(new Promise(() => {}));
    render(<App />);
    expect(screen.getByText("Search requests and commands")).toBeInTheDocument();
  });

  it("shows the welcome screen with recent workspaces once settings load", async () => {
    ipcMock.getSettings.mockResolvedValue(settings);
    await act(async () => {
      render(<App />);
    });
    expect(screen.getByRole("button", { name: "Open workspace" })).toBeInTheDocument();
    expect(screen.getByText("Orders API")).toBeInTheDocument();
    // Title bar and welcome heading both carry the release-stage badge.
    expect(screen.getAllByText("Beta")).toHaveLength(2);
  });

  it("focuses the name field when a name prompt opens", async () => {
    ipcMock.getSettings.mockResolvedValue(settings);
    await act(async () => {
      render(<App />);
    });
    let result: Promise<string | null> = Promise.resolve(null);
    act(() => {
      result = useApp.getState().askName({ title: "New collection", label: "Name", initial: "", confirmLabel: "Create" });
    });
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(document.activeElement).toBe(input);
    act(() => useApp.getState().namePrompt!.resolve("Orders"));
    await expect(result).resolves.toBe("Orders");
  });

  it("shows the collection tree when a workspace is open", async () => {
    ipcMock.getSettings.mockResolvedValue(settings);
    await act(async () => {
      render(<App />);
    });
    act(() => {
      useApp.setState({
        workspace: {
          id: "ws",
          name: "Orders API",
          description: null,
          path: "C:\\work\\orders",
          collections: [
            {
              kind: "collection",
              id: "c",
              name: "Orders",
              path: "collections/Orders",
              order: null,
              method: null,
              url: null,
              children: [],
              examples: [],
            },
          ],
          environments: [],
          warnings: [{ path: "collections/Orders", message: "Missing _collection.json" }],
        },
      });
    });
    expect(screen.getByRole("tree", { name: "Collections" })).toBeInTheDocument();
    expect(screen.getByRole("treeitem", { name: /Orders/ })).toBeInTheDocument();
    expect(screen.getByText("1 warning")).toBeInTheDocument();
  });

  it("goes back to the start screen from the workspace menu", async () => {
    ipcMock.getSettings.mockResolvedValue({
      ...settings,
      recentWorkspaces: [...settings.recentWorkspaces, { path: "C:\\work\\users", name: "Users API", openedAt: 0 }],
    });
    await act(async () => {
      render(<App />);
    });
    act(() => {
      useApp.setState({ workspace: { id: "ws", name: "Orders API", description: null, path: "C:\\work\\orders", collections: [], environments: [], warnings: [] } });
    });
    fireEvent.click(screen.getByRole("button", { name: /Orders API/ }));
    // Other recent workspaces are offered; the open one isn't.
    expect(screen.getByRole("menuitem", { name: "Users API" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Orders API" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Close workspace" }));
    });
    expect(useApp.getState().workspace).toBeNull();
    expect(screen.getByText("Recent")).toBeInTheDocument();
  });
});
