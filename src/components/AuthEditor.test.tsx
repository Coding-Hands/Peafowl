import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Auth } from "../lib/types";

const ipcMock = vi.hoisted(() => ({ addEnvironmentSecret: vi.fn(), readEnvironment: vi.fn() }));
vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: ipcMock,
}));

const { AuthEditor } = await import("./AuthEditor");
const { useApp } = await import("../store/app");

function Harness({ initial, owner = "request" }: { initial: Auth; owner?: "request" | "folder" | "collection" }) {
  const [auth, setAuth] = useState<Auth>(initial);
  return (
    <>
      <AuthEditor auth={auth} onChange={setAuth} owner={owner} />
      <output data-testid="auth">{JSON.stringify(auth)}</output>
    </>
  );
}

const current = () => JSON.parse(screen.getByTestId("auth").textContent!) as Auth;

beforeEach(() => {
  vi.resetAllMocks();
  useApp.setState({
    workspace: {
      id: "w",
      name: "W",
      description: null,
      path: "/ws",
      collections: [],
      environments: [{ id: "e", name: "Dev", path: "environments/Dev.json" }],
      warnings: [],
    },
    settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: {}, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false },
    error: null,
    namePrompt: null,
  });
});

describe("AuthEditor", () => {
  it("switches types with sensible defaults", () => {
    render(<Harness initial={{ type: "inherit" }} />);
    fireEvent.change(screen.getByLabelText("Authentication type"), { target: { value: "apiKey" } });
    expect(current()).toEqual({ type: "apiKey", key: "", value: "", in: "header" });
  });

  it("stores 'no auth' on a collection by omitting it", () => {
    render(<Harness initial={{ type: "bearer", token: "{{t}}" }} owner="collection" />);
    fireEvent.change(screen.getByLabelText("Authentication type"), { target: { value: "none" } });
    expect(current()).toEqual({ type: "inherit" });
    expect(screen.queryByRole("option", { name: "Inherit from parent" })).toBeNull();
  });

  it("warns about literal secrets but not variables", () => {
    render(<Harness initial={{ type: "bearer", token: "{{token}}" }} />);
    expect(screen.queryByText(/committed to Git/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "abc123" } });
    expect(screen.getByText(/committed to Git/)).toBeInTheDocument();
  });

  it("needs an environment to move a value into a secret", async () => {
    render(<Harness initial={{ type: "basic", username: "u", password: "hunter2" }} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Move to secret variable/ }));
    });
    expect(useApp.getState().error?.message).toMatch(/Select an environment/);
    expect(ipcMock.addEnvironmentSecret).not.toHaveBeenCalled();
  });

  it("moves a literal value into a secret variable", async () => {
    useApp.setState({
      settings: { theme: "system", recentWorkspaces: [], panelLayouts: {}, selectedEnvironments: { "/ws": "environments/Dev.json" }, gitHosts: [], sshKeys: [], trustedWorkspaces: [], skipUpdateChecks: true, skipGitAutoFetch: true, gitAutoPull: false },
    });
    ipcMock.addEnvironmentSecret.mockResolvedValue({});
    render(<Harness initial={{ type: "basic", username: "u", password: "hunter2" }} />);
    fireEvent.click(screen.getByRole("button", { name: /Move to secret variable/ }));
    await vi.waitFor(() => expect(useApp.getState().namePrompt?.initial).toBe("password"));
    await act(async () => useApp.getState().namePrompt!.resolve("db_password"));
    await vi.waitFor(() => expect(current()).toEqual({ type: "basic", username: "u", password: "{{db_password}}" }));
    expect(ipcMock.addEnvironmentSecret).toHaveBeenCalledWith("/ws", "environments/Dev.json", "db_password", "hunter2");
  });
});
