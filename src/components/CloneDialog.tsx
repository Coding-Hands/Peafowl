import { useState, type FormEvent } from "react";
import { FolderOpen, Loader2, Square } from "lucide-react";
import { ipc, pickFolder, toAppError } from "../lib/ipc";
import type { AppError } from "../lib/types";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

/** Folder name Git would choose for a repository URL. */
export function repoNameFromUrl(url: string): string {
  const last = url.trim().replace(/[/\\]+$/, "").split(/[/\\:]/).pop() ?? "";
  return last.replace(/\.git$/i, "");
}

export function CloneDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const openWorkspaceAt = useApp((s) => s.openWorkspaceAt);
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const folderName = nameEdited ? name : repoNameFromUrl(url);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const path = await ipc.git.clone(url, parent, folderName);
      onClose();
      await openWorkspaceAt(path);
    } catch (err) {
      const appError = toAppError(err);
      if (appError.kind !== "cancelled") setError(appError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={() => !busy && onClose()} title="Clone repository" className="w-[560px]">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Repository URL</span>
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/team/api-collections.git or git@github.com:team/api-collections.git"
            spellCheck={false}
            className="h-8 rounded-md border border-line bg-surface px-2 font-mono text-xs outline-none focus:border-accent"
          />
          <span className="text-xs text-muted">Private repositories use your Git credentials (or an access token added in Settings).</span>
        </label>
        <div className="flex flex-col gap-1">
          <span className="font-medium">Clone into</span>
          <div className="flex items-center gap-2">
            <Button
              onClick={async () => {
                const dir = await pickFolder("Choose where to clone the repository");
                if (dir) setParent(dir);
              }}
            >
              <FolderOpen className="size-3.5" /> Choose folder
            </Button>
            <span className="selectable min-w-0 truncate font-mono text-xs text-muted">{parent || "No folder chosen"}</span>
          </div>
        </div>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Folder name</span>
          <input
            value={folderName}
            onChange={(e) => {
              setNameEdited(true);
              setName(e.target.value);
            }}
            className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
          />
        </label>
        {error && (
          <p role="alert" className="selectable text-xs whitespace-pre-wrap text-danger">
            {error.message}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {busy ? (
            <>
              <Button disabled>
                <Loader2 className="size-3.5 animate-spin" /> Cloning…
              </Button>
              <Button onClick={() => void ipc.git.cancel()}>
                <Square className="size-3.5" /> Cancel
              </Button>
            </>
          ) : (
            <>
              <Button onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={!url.trim() || !parent || !folderName.trim()}>
                Clone
              </Button>
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
