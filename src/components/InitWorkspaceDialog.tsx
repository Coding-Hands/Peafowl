import { useEffect, useState, type FormEvent } from "react";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

/** Asks for a name before turning a folder into a workspace (plan §8.1). */
export function InitWorkspaceDialog() {
  const pending = useApp((s) => s.pendingInit);
  const busy = useApp((s) => s.busy);
  const confirmInit = useApp((s) => s.confirmInit);
  const cancelInit = useApp((s) => s.cancelInit);
  const [name, setName] = useState("");

  useEffect(() => {
    if (pending) setName(pending.suggestedName);
  }, [pending]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) void confirmInit(name);
  };

  return (
    <Modal
      open={pending !== null}
      onClose={cancelInit}
      title={pending?.reason === "open" ? "Initialize workspace?" : "New workspace"}
    >
      {pending && (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <p className="text-muted">
            {pending.reason === "open"
              ? "This folder isn't a workspace yet. Initializing it adds "
              : "This adds "}
            <code className="font-mono text-fg">api-client.json</code>,{" "}
            <code className="font-mono text-fg">collections/</code> and{" "}
            <code className="font-mono text-fg">environments/</code>, and adds{" "}
            <code className="font-mono text-fg">*.local.json</code> to{" "}
            <code className="font-mono text-fg">.gitignore</code> and an LF line-ending rule for JSON files to{" "}
            <code className="font-mono text-fg">.gitattributes</code>. Existing files are not changed.
          </p>
          <div className="selectable truncate rounded-md bg-surface px-2 py-1.5 font-mono text-xs text-muted">
            {pending.path}
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="font-medium">Workspace name</span>
            <input
              data-autofocus
              value={name}
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
              className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button onClick={cancelInit}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
              Initialize
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
