import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentDoc } from "../lib/types";

const ipcMock = vi.hoisted(() => ({ readEnvironment: vi.fn(), saveEnvironment: vi.fn() }));
vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: ipcMock,
}));

const { useApp } = await import("./app");
const { docKey, envDraftFrom, useDocs } = await import("./docs");
const { editEnvironmentVariable } = await import("./envEdit");

const ENV = "environments/Dev.json";
const doc: EnvironmentDoc = {
  id: "e",
  name: "Dev",
  path: ENV,
  storage: "os",
  variables: [
    { name: "base", value: "https://x", localValue: null, secret: false, enabled: true, hasSecretValue: false, secretInFile: false },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  ipcMock.readEnvironment.mockResolvedValue(doc);
  ipcMock.saveEnvironment.mockResolvedValue(doc);
  useDocs.setState({ docs: {} });
  useApp.setState({
    contextVersion: 0,
    workspace: {
      id: "w",
      name: "W",
      description: null,
      path: "/ws",
      collections: [],
      environments: [{ id: "e", name: "Dev", path: ENV }],
      warnings: [],
    },
  });
});

describe("editEnvironmentVariable", () => {
  it("saves the change and refreshes every editor", async () => {
    await editEnvironmentVariable(ENV, "base", { localValue: "http://localhost" });
    expect(ipcMock.saveEnvironment).toHaveBeenCalledWith("/ws", ENV, "Dev", [
      expect.objectContaining({ name: "base", value: "https://x", localValue: "http://localhost" }),
    ]);
    expect(useApp.getState().contextVersion).toBe(1);
  });

  it("adds a missing variable", async () => {
    await editEnvironmentVariable(ENV, "id", { value: "42" });
    const saved = ipcMock.saveEnvironment.mock.calls[0][3];
    expect(saved.map((v: { name: string }) => v.name)).toEqual(["base", "id"]);
  });

  it("reloads the environment's open tab", async () => {
    const draft = envDraftFrom(doc);
    const key = docKey("environment", ENV);
    useDocs.setState({
      docs: { [key]: { kind: "environment", path: ENV, status: "ready", loadError: null, saved: draft, draft, saving: false, saveError: null } },
    });
    await editEnvironmentVariable(ENV, "base", { value: "https://y" });
    // Read once for the edit and once more for the reloaded tab.
    expect(ipcMock.readEnvironment).toHaveBeenCalledTimes(2);
  });

  it("refuses while the environment's tab has unsaved edits", async () => {
    const saved = envDraftFrom(doc);
    const draft = { ...saved, name: "Dev 2" };
    const key = docKey("environment", ENV);
    useDocs.setState({
      docs: { [key]: { kind: "environment", path: ENV, status: "ready", loadError: null, saved, draft, saving: false, saveError: null } },
    });
    await expect(editEnvironmentVariable(ENV, "base", { value: "z" })).rejects.toThrow(/Save or discard your changes to the "Dev"/);
    expect(ipcMock.saveEnvironment).not.toHaveBeenCalled();
    expect(useApp.getState().contextVersion).toBe(0);
  });
});
