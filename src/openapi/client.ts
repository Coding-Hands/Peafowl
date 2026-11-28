// Main-thread side of OpenAPI loading: runs the worker and fulfils its read
// requests through the app's Rust commands.

import { ipc } from "../lib/ipc";
import type { LoadInput, LoadOutput } from "./load";

/** For file imports, the token of the spec opened in Rust. */
export interface SpecContext {
  token: string | null;
}

export function loadInWorker(input: LoadInput, ctx: SpecContext): Promise<LoadOutput> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const finish = (output: LoadOutput) => {
      worker.terminate();
      resolve(output);
    };
    worker.onerror = (e) => finish({ status: "error", message: `The spec processor failed: ${e.message}` });
    worker.onmessage = async (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "done") {
        finish(msg.output as LoadOutput);
        return;
      }
      if (msg.type === "readRef") {
        try {
          const text =
            msg.ref.kind === "url"
              ? await ipc.openapi.fetch(msg.ref.url)
              : ctx.token
                ? await ipc.openapi.readRef(ctx.token, msg.ref.path)
                : Promise.reject(new Error("No spec folder to read from."));
          worker.postMessage({ type: "refResult", reqId: msg.reqId, ok: true, text });
        } catch (err) {
          const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
          worker.postMessage({ type: "refResult", reqId: msg.reqId, ok: false, error: message });
        }
      }
    };
    worker.postMessage({ type: "load", id: 1, input });
  });
}
