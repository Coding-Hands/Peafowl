// Main-thread side of OpenAPI loading: runs the worker and fulfils its read
// requests through the app's Rust commands.

import { ipc } from "../lib/ipc";
import type { LoadInput, LoadOutput } from "./load";
import type { DiffInput, DiffOutput, ExportInput, ExportOutput } from "./tasks";

/** For file imports, the token of the spec opened in Rust. */
export interface SpecContext {
  token: string | null;
}

export function loadInWorker(input: LoadInput, ctx: SpecContext): Promise<LoadOutput> {
  return runInWorker("load", input, ctx) as Promise<LoadOutput>;
}

/** Compares a collection's saved spec with a new version. */
export function diffInWorker(input: DiffInput, ctx: SpecContext): Promise<DiffOutput> {
  return runInWorker("diff", input, ctx) as Promise<DiffOutput>;
}

/** Converts export data to an OpenAPI document (and validates it). */
export function exportInWorker(input: ExportInput): Promise<ExportOutput> {
  return runInWorker("export", input, { token: null }) as Promise<ExportOutput>;
}

function runInWorker(type: "load" | "diff" | "export", input: unknown, ctx: SpecContext): Promise<unknown> {
  type Output = { status: "error"; message: string } | Record<string, unknown>;
  return new Promise<Output>((resolve) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const finish = (output: Output) => {
      worker.terminate();
      resolve(output);
    };
    worker.onerror = (e) => finish({ status: "error", message: `The spec processor failed: ${e.message}` });
    worker.onmessage = async (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === "done") {
        finish(msg.output as Output);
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
    worker.postMessage({ type, id: 1, input });
  });
}
