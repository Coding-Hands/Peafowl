/// <reference lib="webworker" />
// Parses, validates and converts OpenAPI documents off the UI thread.
// File and network reads are requested from the main thread, which performs
// them through the app's restricted Rust commands.

import { exportOpenApi, specDiff, type DiffInput, type ExportInput } from "./tasks";
import { loadSpec, type LoadInput, type RefReader } from "./load";

type Incoming =
  | { type: "load"; id: number; input: LoadInput }
  | { type: "diff"; id: number; input: DiffInput }
  | { type: "export"; id: number; input: ExportInput }
  | { type: "refResult"; reqId: number; ok: true; text: string }
  | { type: "refResult"; reqId: number; ok: false; error: string };

const pending = new Map<number, { resolve: (text: string) => void; reject: (err: Error) => void }>();
let nextReq = 1;

const readRef: RefReader = (ref) =>
  new Promise((resolve, reject) => {
    const reqId = nextReq++;
    pending.set(reqId, { resolve, reject });
    self.postMessage({ type: "readRef", reqId, ref });
  });

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const msg = event.data;
  if (msg.type === "refResult") {
    const p = pending.get(msg.reqId);
    pending.delete(msg.reqId);
    if (!p) return;
    if (msg.ok) p.resolve(msg.text);
    else p.reject(new Error(msg.error));
    return;
  }
  const fail = (err: unknown) => ({ status: "error" as const, message: err instanceof Error ? err.message : String(err) });
  if (msg.type === "load") {
    const output = await loadSpec(msg.input, readRef).catch(fail);
    self.postMessage({ type: "done", id: msg.id, output });
  } else if (msg.type === "diff") {
    const output = await specDiff(msg.input, readRef).catch(fail);
    self.postMessage({ type: "done", id: msg.id, output });
  } else if (msg.type === "export") {
    const output = await exportOpenApi(msg.input).catch(fail);
    self.postMessage({ type: "done", id: msg.id, output });
  }
};
