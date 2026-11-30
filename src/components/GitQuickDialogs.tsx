import { useEffect, useState, type FormEvent } from "react";
import { GitCommitHorizontal } from "lucide-react";
import { ipc, toAppError } from "../lib/ipc";
import type { FileChange } from "../lib/types";
import { useGit } from "../store/git";
import { Button, Modal } from "./ui";

const inputClass = "h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent";

/** Commits just the files the last save wrote (Save and commit, Mod+Shift+S). */
export function QuickCommitDialog() {
  const quick = useGit((s) => s.quickCommit);
  const confirm = useGit((s) => s.confirmQuickCommit);
  const cancel = useGit((s) => s.cancelQuickCommit);
  const branch = useGit((s) => s.overview?.repo?.branches.current ?? null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (quick) setMessage(quick.message);
  }, [quick]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (message.trim()) void confirm(message.trim());
  };

  return (
    <Modal open={!!quick} onClose={cancel} title="Commit saved changes" className="w-[520px]">
      {quick && (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="font-medium">Commit message</span>
            <input
              data-autofocus
              aria-label="Commit message"
              value={message}
              maxLength={500}
              onChange={(e) => setMessage(e.target.value)}
              onFocus={(e) => e.target.select()}
              className={inputClass}
            />
          </label>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted">
              {quick.files.length === 1 ? "1 file" : `${quick.files.length} files`}
              {branch ? ` to ${branch}` : ""}
            </span>
            <ul aria-label="Files to commit" className="max-h-40 overflow-auto rounded-md border border-line text-xs">
              {quick.files.map((f) => (
                <li key={f.path} className="flex gap-2 border-b border-line px-2.5 py-1.5 font-mono last:border-b-0">
                  <span className="w-3 shrink-0 text-muted">{changeLetter(f)}</span>
                  <span className="truncate" title={f.path}>
                    {f.path}
                  </span>
                </li>
              ))}
            </ul>
            {quick.otherStaged > 0 && (
              <p role="note" className="text-xs text-warn">
                {quick.otherStaged} other staged file{quick.otherStaged === 1 ? "" : "s"} will be committed too.
              </p>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <Button onClick={cancel}>Not now</Button>
            <Button type="submit" variant="primary" disabled={!message.trim()}>
              <GitCommitHorizontal className="size-3.5" /> Commit
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function changeLetter(f: FileChange): string {
  if (f.untracked) return "A";
  const code = f.index !== "." ? f.index : f.worktree;
  return code === "?" ? "A" : code;
}

/** Sets the name and email Git records on commits (global config), from the top bar. */
export function IdentityDialog() {
  const open = useGit((s) => s.identityOpen);
  const setOpen = useGit((s) => s.setIdentityOpen);
  const identity = useGit((s) => s.overview?.repo?.identity ?? null);
  const refresh = useGit((s) => s.refresh);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(identity?.name ?? "");
    setEmail(identity?.email ?? "");
    setError(null);
    // Only when the dialog opens: a refresh mustn't overwrite what's being typed.
  }, [open]);

  const missing = !identity?.name || !identity?.email;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await ipc.git.setIdentity(name, email);
      await refresh();
      setOpen(false);
    } catch (err) {
      setError(toAppError(err).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={() => setOpen(false)} title="Git identity" className="w-[440px]">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <p className="text-muted">
          {missing
            ? "Git needs your name and email to record who made each commit."
            : "The name and email Git records on your commits."}
        </p>
        <label className="flex flex-col gap-1.5">
          <span className="font-medium">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" className={inputClass} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="font-medium">Email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            className={inputClass}
          />
        </label>
        <p className="text-xs text-muted">
          Saved in your global Git config, for all repositories. A name or email set in a repository's own config still
          takes priority there.
        </p>
        {error && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={saving || !name.trim() || !email.trim()}>
            Save for all repositories
          </Button>
        </div>
      </form>
    </Modal>
  );
}
