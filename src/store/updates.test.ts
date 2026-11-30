import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(name, cb);
    return () => handlers.delete(name);
  }),
}));
const ipcMock = vi.hoisted(() => ({
  updates: { check: vi.fn(), install: vi.fn() },
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, ...ipcMock }, confirmDialog: vi.fn().mockResolvedValue(true) };
});

const { useApp } = await import("./app");
const settings = { theme: "system" as const, recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: false };

beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({ update: { status: "idle" }, settings: null });
});

describe("updates", () => {
  it("checks at startup unless turned off, and offers the update", async () => {
    ipcMock.getSettings.mockResolvedValue(settings);
    ipcMock.updates.check.mockResolvedValue({ status: "available", currentVersion: "0.1.0", version: "0.2.0", notes: "Fixes", date: null });
    await useApp.getState().loadSettings();
    await vi.waitFor(() => expect(useApp.getState().update.status).toBe("available"));
    expect(useApp.getState().update).toMatchObject({ version: "0.2.0", notes: "Fixes", dismissed: false });
    useApp.getState().dismissUpdate();
    expect(useApp.getState().update).toMatchObject({ dismissed: true });

    vi.clearAllMocks();
    useApp.setState({ update: { status: "idle" } });
    ipcMock.getSettings.mockResolvedValue({ ...settings, skipUpdateChecks: true });
    await useApp.getState().loadSettings();
    expect(ipcMock.updates.check).not.toHaveBeenCalled();
  });

  it("reports results only for manual checks", async () => {
    ipcMock.updates.check.mockResolvedValue({ status: "unavailable", reason: "Not configured" });
    await useApp.getState().checkForUpdates(false);
    expect(useApp.getState().update.status).toBe("idle");
    await useApp.getState().checkForUpdates(true);
    expect(useApp.getState().update).toEqual({ status: "unavailable", reason: "Not configured" });

    ipcMock.updates.check.mockRejectedValue({ kind: "http", message: "offline" });
    await useApp.getState().checkForUpdates(false);
    expect(useApp.getState().update.status).toBe("idle");
    await useApp.getState().checkForUpdates(true);
    expect(useApp.getState().update).toEqual({ status: "error", message: "offline" });
  });

  it("installs with progress, and reports failures", async () => {
    useApp.setState({ update: { status: "available", version: "0.2.0", currentVersion: "0.1.0", notes: null, dismissed: false } });
    let finish: (v?: unknown) => void = () => {};
    let fail: (e: unknown) => void = () => {};
    ipcMock.updates.install.mockReturnValue(new Promise((res, rej) => ((finish = res), (fail = rej))));
    const installing = useApp.getState().installUpdate();
    await vi.waitFor(() => expect(handlers.has("update-progress")).toBe(true));
    handlers.get("update-progress")!({ payload: { downloaded: 512, total: 1024 } });
    expect(useApp.getState().update).toEqual({ status: "installing", version: "0.2.0", downloaded: 512, total: 1024 });
    fail({ kind: "http", message: "bad signature" });
    await installing;
    expect(useApp.getState().update).toEqual({ status: "error", message: "bad signature" });
    expect(handlers.has("update-progress")).toBe(false);
    void finish;
  });
});
