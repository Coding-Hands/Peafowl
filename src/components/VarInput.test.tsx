import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentDoc, VariableInfo } from "../lib/types";

const ipcMock = vi.hoisted(() => ({ readEnvironment: vi.fn(), saveEnvironment: vi.fn(), revealSecret: vi.fn() }));
vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  ipc: ipcMock,
}));

const { VarInput, VariableScopeProvider } = await import("./VarInput");
const { useApp } = await import("../store/app");

const ENV = "environments/Dev.json";
const env = { id: "e", name: "Dev", path: ENV };
const envDoc: EnvironmentDoc = {
  id: "e",
  name: "Dev",
  path: ENV,
  storage: "os",
  variables: [
    { name: "base", value: "https://x", localValue: "http://localhost", secret: false, enabled: true, hasSecretValue: false, secretInFile: false },
  ],
};
const base: VariableInfo = {
  name: "base",
  value: "http://localhost",
  source: "Environment: Dev",
  secret: false,
  owner: { kind: "environment", path: ENV },
};

function renderInput(value: string, variables: VariableInfo[] | null = [base]) {
  return render(
    <VariableScopeProvider value={{ variables, tabKey: "t", environment: env }}>
      <VarInput value={value} onChange={() => {}} aria-label="URL" />
    </VariableScopeProvider>,
  );
}

/** Lays the token out at x 10–60 so the pointer can land on it, then hovers it. */
function hoverToken(name: string) {
  const token = document.querySelector<HTMLElement>(`[data-var="${name}"]`)!;
  token.getBoundingClientRect = () =>
    ({ left: 10, right: 60, top: 0, bottom: 20, width: 50, height: 20, x: 10, y: 0, toJSON: () => ({}) }) as DOMRect;
  fireEvent.mouseMove(screen.getByLabelText("URL"), { clientX: 20, clientY: 10 });
  act(() => {
    vi.advanceTimersByTime(300);
  });
  vi.useRealTimers();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  ipcMock.readEnvironment.mockResolvedValue(envDoc);
  ipcMock.saveEnvironment.mockResolvedValue(envDoc);
  useApp.setState({
    workspace: { id: "w", name: "W", description: null, path: "/ws", collections: [], environments: [env], warnings: [] },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("VarInput", () => {
  it("is a plain input outside a request editor", () => {
    render(<VarInput value="{{base}}/a" onChange={() => {}} aria-label="URL" />);
    expect(screen.getByLabelText("URL")).toHaveValue("{{base}}/a");
    expect(screen.queryByTestId("var-mirror")).toBeNull();
  });

  it("highlights defined and undefined references differently", () => {
    renderInput("{{base}}/{{ missing }}");
    expect(document.querySelector('[data-var="base"]')).toHaveClass("bg-accent/15");
    expect(document.querySelector('[data-var="missing"]')).toHaveClass("bg-warn/15");
  });

  it("does not flag anything before the request is inspected", () => {
    renderInput("{{missing}}", null);
    expect(document.querySelector('[data-var="missing"]')).toHaveClass("bg-accent/15");
  });

  it("shows an environment variable's values on hover and edits the local override", async () => {
    renderInput("{{base}}/a");
    hoverToken("base");
    const popover = await screen.findByRole("dialog", { name: "Variable base" });
    expect(popover).toHaveTextContent("Dev");
    expect(await screen.findByText("https://x")).toBeInTheDocument();
    expect(screen.getByText("http://localhost")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit base" }));
    const local = screen.getByLabelText("Local");
    expect(local).toHaveFocus();
    fireEvent.change(local, { target: { value: "http://127.0.0.1" } });
    fireEvent.keyDown(local, { key: "Enter" });
    await vi.waitFor(() =>
      expect(ipcMock.saveEnvironment).toHaveBeenCalledWith("/ws", ENV, "Dev", [
        expect.objectContaining({ name: "base", value: "https://x", localValue: "http://127.0.0.1" }),
      ]),
    );
  });

  it("offers to define an undefined variable in the environment", async () => {
    renderInput("{{id}}");
    hoverToken("id");
    expect(await screen.findByText(/Not defined/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Value"), { target: { value: "42" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Dev" }));
    await vi.waitFor(() => expect(ipcMock.saveEnvironment).toHaveBeenCalled());
    expect(ipcMock.saveEnvironment.mock.calls[0][3]).toContainEqual(expect.objectContaining({ name: "id", value: "42" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes on Escape", async () => {
    renderInput("{{base}}");
    hoverToken("base");
    await screen.findByRole("dialog");
    fireEvent.keyDown(screen.getByLabelText("URL"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
