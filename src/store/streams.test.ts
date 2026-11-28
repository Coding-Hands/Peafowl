import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(name, cb);
    return () => handlers.delete(name);
  }),
}));
const ipcMock = vi.hoisted(() => ({
  ws: { connect: vi.fn(), send: vi.fn(), close: vi.fn() },
  sendRequest: vi.fn(),
  cancelRequest: vi.fn(),
  inspectRequest: vi.fn(),
}));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ipc")>();
  return { ...actual, ipc: { ...actual.ipc, ...ipcMock } };
});

const { useEditors } = await import("./editors");
const ctx = { workspacePath: "/ws", environmentPath: null };
const emit = (name: string, payload: unknown) => handlers.get(name)!({ payload });

beforeEach(() => {
  vi.clearAllMocks();
  ipcMock.inspectRequest.mockResolvedValue(null);
  ipcMock.cancelRequest.mockResolvedValue(true);
  ipcMock.ws.close.mockResolvedValue(true);
  useEditors.getState().reset();
  useEditors.getState().openScratch("t");
});

describe("WebSocket requests", () => {
  it("connects, logs sent and received messages, and disconnects", async () => {
    const s = useEditors.getState();
    s.update("t", (d) => ({ ...d, protocol: "websocket", url: "wss://x/{{room}}", body: { type: "json", text: '{"hi":1}' } }));
    ipcMock.ws.connect.mockResolvedValue({ connectionId: "c1", url: "wss://x/lobby", protocol: "chat", headers: [] });
    await s.connect("t", ctx);
    expect(ipcMock.ws.connect.mock.calls[0][2]).toMatchObject({ url: "wss://x/{{room}}" });
    let ws = useEditors.getState().editors.t.ws!;
    expect(ws).toMatchObject({ status: "open", connectionId: "c1", protocol: "chat" });
    expect(ws.log[0].text).toBe("Connected to wss://x/lobby (subprotocol chat)");

    ipcMock.ws.send.mockResolvedValue(undefined);
    await useEditors.getState().sendMessage("t");
    expect(ipcMock.ws.send).toHaveBeenCalledWith("c1", '{"hi":1}');
    emit("ws-event", { connectionId: "c1", kind: "sent", text: '{"hi":1}', binary: null, truncated: false, code: null, reason: null, at: 1 });
    emit("ws-event", { connectionId: "c1", kind: "message", text: "pong", binary: null, truncated: false, code: null, reason: null, at: 2 });
    emit("ws-event", { connectionId: "c1", kind: "message", text: null, binary: 12, truncated: false, code: null, reason: null, at: 3 });
    emit("ws-event", { connectionId: "other", kind: "message", text: "stray", binary: null, truncated: false, code: null, reason: null, at: 4 });
    ws = useEditors.getState().editors.t.ws!;
    expect(ws.log.map((l) => [l.dir, l.text, l.binary])).toEqual([
      ["info", "Connected to wss://x/lobby (subprotocol chat)", undefined],
      ["out", '{"hi":1}', undefined],
      ["in", "pong", undefined],
      ["in", "", 12],
    ]);

    useEditors.getState().disconnect("t");
    expect(ipcMock.ws.close).toHaveBeenCalledWith("c1");
    emit("ws-event", { connectionId: "c1", kind: "closed", text: null, binary: null, truncated: false, code: 1000, reason: "", at: 5 });
    ws = useEditors.getState().editors.t.ws!;
    expect(ws.status).toBe("closed");
    expect(ws.log.at(-1)!.text).toBe("Disconnected (1000)");

    useEditors.getState().clearLog("t");
    expect(useEditors.getState().editors.t.ws!.log).toEqual([]);
  });

  it("logs connection failures and closes the connection when the tab closes", async () => {
    const s = useEditors.getState();
    s.update("t", (d) => ({ ...d, protocol: "websocket", url: "wss://down" }));
    ipcMock.ws.connect.mockRejectedValue({ kind: "connection", message: "Could not connect: refused" });
    await s.connect("t", ctx);
    expect(useEditors.getState().editors.t.ws).toMatchObject({ status: "closed" });
    expect(useEditors.getState().editors.t.ws!.log[0]).toMatchObject({ dir: "error", text: "Could not connect: refused" });

    ipcMock.ws.connect.mockResolvedValue({ connectionId: "c2", url: "wss://up", protocol: null, headers: [] });
    await useEditors.getState().connect("t", ctx);
    useEditors.getState().remove("t");
    expect(ipcMock.ws.close).toHaveBeenCalledWith("c2");
  });
});

describe("event streams", () => {
  it("collects streamed text for the request in flight and stops without discarding it", async () => {
    let finish: (v: unknown) => void = () => {};
    ipcMock.sendRequest.mockReturnValue(new Promise((r) => (finish = r)));
    const sending = useEditors.getState().send("t", ctx);
    await vi.waitFor(() => expect(ipcMock.sendRequest).toHaveBeenCalled());
    const requestId = ipcMock.sendRequest.mock.calls[0][2].requestId;
    emit("http-stream", { requestId, text: "data: 1\n\n" });
    emit("http-stream", { requestId: "other", text: "nope" });
    emit("http-stream", { requestId, text: "data: 2\n\n" });
    expect(useEditors.getState().editors.t.stream).toBe("data: 1\n\ndata: 2\n\n");

    // Stopping a stream waits for the (partial) response instead of discarding it.
    useEditors.getState().cancel("t");
    expect(ipcMock.cancelRequest).toHaveBeenCalledWith(requestId);
    expect(useEditors.getState().editors.t.inflight).toBe(requestId);
    finish({ response: { status: 200, streamed: true }, error: null, preScript: null, postScript: null, scriptsSkipped: false });
    await sending;
    expect(useEditors.getState().editors.t.response).toMatchObject({ streamed: true });
    expect(useEditors.getState().editors.t.inflight).toBeNull();
  });
});
