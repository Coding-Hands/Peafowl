import { useState } from "react";
import { ArrowDown, ArrowUp, GitMerge, Pencil, Trash2 } from "lucide-react";
import type { AppError, GitBranches } from "../lib/types";
import { useApp } from "../store/app";
import { useGit } from "../store/git";
import { Button, IconButton, Modal } from "./ui";

/** Switch, merge, rename and delete branches. */
export function BranchesDialog({ branches, remotes }: { branches: GitBranches; remotes: string[] }) {
  const open = useGit((s) => s.branchesOpen);
  const setOpen = useGit((s) => s.setBranchesOpen);
  const busy = useGit((s) => s.busy);
  const askName = useApp((s) => s.askName);
  const { switchBranch, deleteBranch, renameBranch, deleteRemoteBranch, mergeBranch } = useGit.getState();
  const [error, setError] = useState<AppError | null>(null);
  const current = branches.current;

  const close = () => {
    setError(null);
    setOpen(false);
  };
  /** Runs a dialog action; closes the dialog when it changes what's checked out. */
  const run = async (action: () => Promise<AppError | null>, closeOnSuccess = false) => {
    const err = await action();
    setError(err);
    if (!err && closeOnSuccess) close();
  };

  // Remote branches by remote name ("origin/x" → remote "origin"). Remote names can't contain "/".
  const remoteOf = (b: string) => remotes.find((r) => b.startsWith(`${r}/`)) ?? b.slice(0, b.indexOf("/"));
  const local = new Set(branches.local.map((b) => b.name));

  return (
    <Modal open={open} onClose={close} title="Branches" className="w-[680px]">
      <div className="flex flex-col gap-3">
        <section aria-label="Local branches">
          <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Local</h3>
          {branches.local.length === 0 ? (
            <p className="text-muted">No branches yet. Make the first commit to create one.</p>
          ) : (
            <ul className="max-h-72 overflow-auto rounded-md border border-line" aria-label="Local branches">
              {branches.local.map((b) => {
                const isCurrent = b.name === current;
                return (
                  <li key={b.name} className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 last:border-b-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono text-[13px]">{b.name}</span>
                        {isCurrent && (
                          <span className="rounded-full border border-accent/40 bg-accent/10 px-1.5 text-[10px] font-semibold text-accent uppercase">
                            Current
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted">
                        {b.upstream ? (
                          <>
                            Tracks <span className="font-mono">{b.upstream}</span>
                            {b.gone ? (
                              " (deleted on the remote)"
                            ) : (
                              <>
                                {" · "}
                                <ArrowUp className="inline size-3" aria-label="ahead" /> {b.ahead}{" "}
                                <ArrowDown className="inline size-3" aria-label="behind" /> {b.behind}
                              </>
                            )}
                          </>
                        ) : (
                          "Not published"
                        )}
                      </div>
                    </div>
                    {!isCurrent && (
                      <>
                        <Button
                          className="h-7 text-xs"
                          disabled={busy !== null}
                          onClick={async () => {
                            close();
                            await switchBranch(b.name, false);
                          }}
                        >
                          Switch
                        </Button>
                        <IconButton
                          label={`Merge ${b.name} into ${current ?? "the current branch"}`}
                          disabled={busy !== null || !current}
                          onClick={() => void run(() => mergeBranch(b.name), true)}
                        >
                          <GitMerge className="size-3.5" />
                        </IconButton>
                      </>
                    )}
                    <IconButton
                      label={`Rename ${b.name}`}
                      disabled={busy !== null}
                      onClick={async () => {
                        const name = await askName({ title: "Rename branch", label: "New name", initial: b.name, confirmLabel: "Rename" });
                        if (name && name !== b.name) await run(() => renameBranch(b.name, name));
                      }}
                    >
                      <Pencil className="size-3.5" />
                    </IconButton>
                    <IconButton
                      label={isCurrent ? "Can't delete the current branch" : `Delete ${b.name}`}
                      disabled={busy !== null || isCurrent}
                      onClick={() => void run(() => deleteBranch(b.name))}
                    >
                      <Trash2 className="size-3.5" />
                    </IconButton>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {branches.remote.length > 0 && (
          <section aria-label="Remote branches">
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Remote</h3>
            <ul className="max-h-56 overflow-auto rounded-md border border-line" aria-label="Remote branches">
              {branches.remote.map((rb) => {
                const remote = remoteOf(rb);
                const name = rb.slice(remote.length + 1);
                return (
                  <li key={rb} className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 last:border-b-0">
                    <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                      <span className="text-muted">{remote}/</span>
                      {name}
                    </span>
                    {!local.has(name) && (
                      <Button
                        className="h-7 text-xs"
                        disabled={busy !== null}
                        title={`Create a local branch "${name}" that tracks ${rb}, and switch to it`}
                        onClick={async () => {
                          close();
                          await switchBranch(name, false, rb);
                        }}
                      >
                        Check out
                      </Button>
                    )}
                    <IconButton
                      label={`Delete ${rb} on the remote`}
                      disabled={busy !== null}
                      onClick={() => void run(() => deleteRemoteBranch(rb))}
                    >
                      <Trash2 className="size-3.5" />
                    </IconButton>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {error && (
          <p role="alert" className="selectable text-xs whitespace-pre-wrap text-danger">
            {error.message}
          </p>
        )}
        <div className="flex justify-end">
          <Button onClick={close}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}
