import { useState } from "react";
import { Loader2 } from "lucide-react";
import { exportBruno } from "../interop/bruno";
import { safeName } from "../interop/plan";
import { exportPostman } from "../interop/postman";
import { exportInWorker } from "../openapi/client";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError } from "../lib/types";
import { cn } from "../lib/utils";
import { nodeForPath, useApp } from "../store/app";
import { Button, Modal } from "./ui";

type Format = "postman" | "bruno" | "openapi-yaml" | "openapi-json";

/** Exports a collection or folder as a Postman collection or a Bruno folder. */
export function ExportDialog() {
  const target = useApp((s) => s.exportTarget);
  const setTarget = useApp((s) => s.setExportTarget);
  const workspacePath = useApp((s) => s.workspace?.path);
  const node = useApp((s) => nodeForPath(s.workspace, s.exportTarget));
  const hasEnvironments = useApp((s) => (s.workspace?.environments.length ?? 0) > 0);
  const [format, setFormat] = useState<Format>("postman");
  const [withEnvs, setWithEnvs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [done, setDone] = useState<{ path: string; notes: string[] } | null>(null);

  const close = () => {
    if (busy) return;
    setDone(null);
    setError(null);
    setTarget(null);
  };

  const doExport = async () => {
    if (!target || !workspacePath || !node) return;
    setBusy(true);
    setError(null);
    try {
      // OpenAPI uses the environments' base URLs as servers.
      const data = await ipc.interop.exportData(workspacePath, target, withEnvs || format.startsWith("openapi"));
      let saved: string | null;
      let notes: string[];
      if (format.startsWith("openapi")) {
        const out = await exportInWorker({ data, format: format === "openapi-json" ? "json" : "yaml" });
        if (out.status !== "ok") throw { kind: "invalidInput", message: out.message } satisfies AppError;
        notes = [...out.errors.map((e) => `Validation: ${e}`), ...out.notes];
        const json = format === "openapi-json";
        saved = await ipc.saveTextFile("Export OpenAPI document", out.fileName, json ? "OpenAPI (JSON)" : "OpenAPI (YAML)", json ? "json" : "yaml", out.text);
      } else if (format === "postman") {
        const out = exportPostman(data);
        notes = out.notes;
        saved =
          out.files.length === 1
            ? await ipc.saveTextFile("Export Postman collection", out.files[0].path, "Postman collection", "json", out.files[0].text)
            : await ipc.interop.exportFolder("Choose where to save the Postman files", `${safeName(node.name)} (Postman)`, out.files);
      } else {
        const out = exportBruno(data);
        notes = out.notes;
        saved = await ipc.interop.exportFolder("Choose where to create the Bruno collection folder", out.folderName, out.files);
      }
      setBusy(false);
      if (saved) setDone({ path: saved, notes });
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  const what = node?.kind === "folder" ? "folder" : "collection";
  return (
    <Modal open={target !== null} onClose={close} title={`Export ${what}${node ? `: ${node.name}` : ""}`} className="w-[560px]">
      <div className="flex flex-col gap-4">
        {done ? (
          <>
            <p role="status">
              Exported to <span className="selectable font-mono text-xs break-all">{done.path}</span>
            </p>
            {done.notes.length > 0 && (
              <div className="text-xs">
                <p className="text-muted">Not exported or changed:</p>
                <ul className="selectable max-h-48 list-disc overflow-auto pl-5">
                  {done.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="primary" onClick={close}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <div role="radiogroup" aria-label="Format" className="flex flex-col gap-2">
              {(
                [
                  ["postman", "Postman Collection v2.1", "A .postman_collection.json file (plus environment files if included)."],
                  ["bruno", "Bruno collection", "A folder with bruno.json and a .bru file per request."],
                  ["openapi-yaml", "OpenAPI 3.1 (YAML)", "Paths, parameters, bodies, auth and examples. Validated after export."],
                  ["openapi-json", "OpenAPI 3.1 (JSON)", "The same document as JSON."],
                ] as [Format, string, string][]
              ).map(([id, label, hint]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={format === id}
                  data-autofocus={format === id ? true : undefined}
                  onClick={() => setFormat(id)}
                  className={cn("rounded-md border p-2.5 text-left", format === id ? "border-accent bg-accent/5" : "border-line hover:bg-hover")}
                >
                  <span className="font-medium">{label}</span>
                  <span className="block text-xs text-muted">{hint}</span>
                </button>
              ))}
            </div>
            {hasEnvironments && !format.startsWith("openapi") && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={withEnvs} onChange={(e) => setWithEnvs(e.target.checked)} className="accent-[var(--accent)]" />
                Include the workspace's environments (secret values are never exported)
              </label>
            )}
            <p className="text-xs text-muted">
              Anything the format can't represent is listed after the export. Workspace variables aren't included.
            </p>
            {error && (
              <p role="alert" className="selectable rounded-md border border-danger/40 bg-danger/10 p-2 text-xs">
                {error.message}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button onClick={close} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" onClick={doExport} disabled={busy || !node}>
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                Export…
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
