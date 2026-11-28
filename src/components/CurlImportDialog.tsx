import { useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { parseCurl } from "../interop/curl";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError, TreeNode } from "../lib/types";
import { methodClass } from "../lib/utils";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

const SCRATCH = "";

/** Collections and folders, flattened with their trail, for the destination list. */
function containers(nodes: TreeNode[], trail: string[] = []): { path: string; label: string }[] {
  return nodes.flatMap((n) =>
    n.kind === "request" ? [] : [{ path: n.path, label: [...trail, n.name].join(" / ") }, ...containers(n.children, [...trail, n.name])],
  );
}

export function CurlImportDialog() {
  const open = useApp((s) => s.interopImport === "curl");
  const setSource = useApp((s) => s.setInteropImport);
  const workspace = useApp((s) => s.workspace);
  const newScratchFrom = useApp((s) => s.newScratchFrom);
  const applyWorkspace = useApp((s) => s.applyWorkspace);
  const openRequest = useApp((s) => s.openRequest);
  const [command, setCommand] = useState("");
  const [destination, setDestination] = useState(SCRATCH);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  const parsed = useMemo(() => {
    if (!command.trim()) return null;
    try {
      return { ok: true as const, ...parseCurl(command) };
    } catch (err) {
      return { ok: false as const, message: err instanceof Error ? err.message : String(err) };
    }
  }, [command]);
  const targets = useMemo(() => containers(workspace?.collections ?? []), [workspace]);

  const close = () => {
    if (busy) return;
    setCommand("");
    setName("");
    setError(null);
    setSource(null);
  };

  const doImport = async () => {
    if (!parsed?.ok || !workspace) return;
    const r = parsed.request;
    const fields = { method: r.method, url: r.url, headers: r.headers, body: r.body, auth: r.auth, settings: r.settings };
    const finalName = name.trim() || r.name;
    if (destination === SCRATCH) {
      newScratchFrom({ ...fields, name: finalName });
      close();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const change = await ipc.createItem(workspace.path, "request", destination, finalName);
      const doc = await ipc.readRequest(workspace.path, change.path);
      await ipc.saveRequest(workspace.path, change.path, { ...doc, ...fields });
      applyWorkspace(await ipc.reloadWorkspace(workspace.path));
      openRequest(change.path);
      setBusy(false);
      close();
    } catch (err) {
      setError(toAppError(err));
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} title="Import cURL" className="w-[680px]">
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="curl-command" className="font-medium">
            cURL command
          </label>
          <textarea
            id="curl-command"
            aria-describedby="curl-hint"
            data-autofocus
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            rows={8}
            spellCheck={false}
            placeholder={"curl 'https://api.example.com/orders' \\\n  -H 'Accept: application/json'"}
            className="selectable rounded-md border border-line bg-surface p-2 font-mono text-xs outline-none focus:border-accent"
          />
          <p id="curl-hint" className="text-xs text-muted">
            Bash, Windows cmd and PowerShell commands work, including a browser's “Copy as cURL”. You can also paste a command straight into a
            request's URL field.
          </p>
        </div>

        {parsed && !parsed.ok && (
          <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-2 text-xs">
            {parsed.message}
          </p>
        )}
        {parsed?.ok && (
          <section aria-label="cURL preview" className="flex flex-col gap-1 rounded-md border border-line bg-surface p-3 text-xs">
            <p className="selectable truncate font-mono">
              <span className={`font-semibold ${methodClass(parsed.request.method)}`}>{parsed.request.method}</span> {parsed.request.url}
            </p>
            <p className="text-muted">
              {parsed.request.headers.length} header{parsed.request.headers.length === 1 ? "" : "s"} · body: {parsed.request.body.type}
              {parsed.request.auth.type !== "inherit" ? ` · auth: ${parsed.request.auth.type}` : ""}
            </p>
            {parsed.notes.length > 0 && (
              <ul className="list-disc pl-5 text-warn">
                {parsed.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        <div className="flex gap-3">
          <label className="flex flex-1 flex-col gap-1">
            <span className="font-medium">Add to</span>
            <select
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              aria-label="Destination"
              className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            >
              <option value={SCRATCH}>New scratch request (not saved)</option>
              {targets.map((t) => (
                <option key={t.path} value={t.path}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-1 flex-col gap-1">
            <span className="font-medium">Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={parsed?.ok ? parsed.request.name : "Request name"}
              className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            />
          </label>
        </div>

        {error && (
          <p role="alert" className="selectable rounded-md border border-danger/40 bg-danger/10 p-2 text-xs">
            {error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={doImport} disabled={!parsed?.ok || busy}>
            {busy && <Loader2 className="size-3.5 animate-spin" />}
            Import
          </Button>
        </div>
      </div>
    </Modal>
  );
}
