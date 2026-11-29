import { FolderOpen, FolderPlus, GitBranch, X } from "lucide-react";
import { selectRecent, useApp } from "../store/app";
import { shortcutLabel } from "../lib/utils";
import { Button, IconButton, Kbd, StageBadge } from "./ui";
import logoUrl from "../../assets/brand/peafowl.svg";

/** Shown when no workspace is open: open, create, or pick a recent workspace. */
export function WelcomeScreen() {
  const recent = useApp(selectRecent);
  const busy = useApp((s) => s.busy);
  const openWorkspaceWithPicker = useApp((s) => s.openWorkspaceWithPicker);
  const createWorkspaceWithPicker = useApp((s) => s.createWorkspaceWithPicker);
  const openWorkspaceAt = useApp((s) => s.openWorkspaceAt);
  const removeRecent = useApp((s) => s.removeRecent);

  return (
    <div className="flex h-full items-center justify-center overflow-auto p-8">
      <div className="w-full max-w-lg">
        <div className="flex items-center gap-3">
          <img src={logoUrl} alt="" className="size-12" />
          <h1 className="text-2xl font-semibold tracking-tight">Peafowl</h1>
          <StageBadge className="px-2 text-[11px] leading-5" />
        </div>
        <p className="mt-1 text-muted">
          A local-first API client. Workspaces are plain folders you can keep in Git.
        </p>

        <div className="mt-6 flex gap-2">
          <Button variant="primary" onClick={openWorkspaceWithPicker} disabled={busy}>
            <FolderOpen className="size-4" />
            Open workspace
          </Button>
          <Button onClick={createWorkspaceWithPicker} disabled={busy}>
            <FolderPlus className="size-4" />
            New workspace
          </Button>
          <Button onClick={() => useApp.getState().setCloneOpen(true)} disabled={busy}>
            <GitBranch className="size-4" />
            Clone repository
          </Button>
        </div>

        <section className="mt-8">
          <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">Recent</h2>
          {recent.length === 0 ? (
            <p className="mt-2 text-muted">No recent workspaces yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line rounded-md border border-line bg-surface">
              {recent.map((r) => (
                <li key={r.path} className="group flex items-center">
                  <button
                    type="button"
                    className="min-w-0 flex-1 px-3 py-2 text-left hover:bg-hover"
                    onClick={() => openWorkspaceAt(r.path)}
                    disabled={busy}
                  >
                    <div className="truncate font-medium">{r.name}</div>
                    <div className="truncate text-xs text-muted">{r.path}</div>
                  </button>
                  <IconButton
                    label={`Remove ${r.name} from recent`}
                    className="mr-2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                    onClick={() => removeRecent(r.path)}
                  >
                    <X className="size-3.5" />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="mt-8 text-xs text-muted">
          Press <Kbd>{shortcutLabel("Mod+K")}</Kbd> for the command palette.
        </p>
      </div>
    </div>
  );
}
