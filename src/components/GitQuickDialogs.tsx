import { useEffect, useState, type FormEvent } from "react";
import { ArrowDown, GitCommitHorizontal, Loader2, X } from "lucide-react";
import { ipc, toAppError } from "../lib/ipc";
import type { FileChange } from "../lib/types";
import { useApp } from "../store/app";
import { runGitFromAnywhere, useGit } from "../store/git";
import { Button, IconButton, Modal } from "./ui";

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
            <Button disabled={!message.trim()} onClick={() => void confirm(message.trim(), "push")}>
              Commit &amp; push
            </Button>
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

/** Before a pull: open tabs with unsaved edits to files the pull changes. */
export function PullGuardDialog() {
  const guard = useGit((s) => s.pullGuard);
  const branch = useGit((s) => s.overview?.repo?.status.upstream ?? "the remote");
  const n = guard?.tabs.length ?? 0;
  return (
    <Modal open={!!guard} onClose={() => guard?.resolve("cancel")} title="Unsaved edits would be overwritten" className="w-[520px]">
      {guard && (
        <div className="flex flex-col gap-3">
          <p>
            {n === 1 ? "This tab has" : `These ${n} tabs have`} unsaved edits to files that changed on {branch}:
          </p>
          <ul aria-label="Tabs with unsaved edits" className="max-h-40 overflow-auto rounded-md border border-line text-xs">
            {guard.tabs.map((t) => (
              <li key={t.key} className="truncate border-b border-line px-2.5 py-1.5 font-mono last:border-b-0" title={t.label}>
                {t.label}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted">
            Take theirs to drop your edits and show the pulled version. Keep mine to pull but leave your edits open;
            saving them then replaces the pulled changes to {n === 1 ? "that file" : "those files"}.
          </p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => guard.resolve("cancel")}>Cancel</Button>
            <Button onClick={() => guard.resolve("mine")}>Pull, keep mine</Button>
            <Button variant="primary" data-autofocus onClick={() => guard.resolve("theirs")}>
              Pull, take theirs
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Before committing from Source control: open tabs with unsaved edits the commit would leave out. */
export function UnsavedCommitDialog() {
  const guard = useGit((s) => s.commitGuard);
  const n = guard?.tabs.length ?? 0;
  return (
    <Modal open={!!guard} onClose={() => guard?.resolve("cancel")} title="Unsaved edits would be left out" className="w-[520px]">
      {guard && (
        <div className="flex flex-col gap-3">
          <p>
            {n === 1 ? "This tab has" : `These ${n} tabs have`} unsaved edits. A commit only includes what is saved:
          </p>
          <ul aria-label="Tabs with unsaved edits" className="max-h-40 overflow-auto rounded-md border border-line text-xs">
            {guard.tabs.map((t) => (
              <li key={t.key} className="truncate border-b border-line px-2.5 py-1.5 font-mono last:border-b-0" title={t.label}>
                {t.label}
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <Button onClick={() => guard.resolve("cancel")}>Cancel</Button>
            <Button onClick={() => guard.resolve("skip")}>Commit without them</Button>
            <Button variant="primary" data-autofocus onClick={() => guard.resolve("save")}>
              Save all and commit
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** "3 new commits on origin/main": shown anywhere in the app, with Pull. */
export function IncomingBanner() {
  const incoming = useGit((s) => s.incoming);
  const incomingPaths = useGit((s) => s.incomingPaths);
  const dismissed = useGit((s) => s.dismissedIncoming);
  const repo = useGit((s) => s.overview?.repo ?? null);
  const busy = useGit((s) => s.busy);
  // Source control has its own Sync button.
  const onGitTab = useApp((s) => s.activeTab === "git");
  if (onGitTab || !repo?.status.upstream || !incoming?.commits.length || dismissed === incoming.commits[0].hash) return null;

  const st = repo.status;
  const count = st.behind;
  const authors = [...new Set(incoming.commits.map((c) => c.author))];
  const who = authors.length <= 2 ? authors.join(" and ") : `${authors.slice(0, 2).join(", ")} and ${authors.length - 2} more`;
  const requests = incomingPaths.filter((p) => p.endsWith(".request.json")).length;
  const files = incomingPaths.length;
  const scope = requests
    ? `${requests} request${requests === 1 ? "" : "s"}`
    : files
      ? `${files} file${files === 1 ? "" : "s"}`
      : "files outside this workspace";
  const diverged = st.ahead > 0;
  const working = busy === "pull" || busy === "sync";

  return (
    <div role="region" aria-label="New commits" className="flex shrink-0 items-center gap-2 border-b border-line bg-info/10 px-3 py-1.5 text-xs">
      <ArrowDown className="size-3.5 shrink-0 text-info" />
      <span className="min-w-0 truncate">
        <span className="font-semibold">
          {count} new commit{count === 1 ? "" : "s"}
        </span>{" "}
        on {st.upstream} from {who}, changing {scope}.
        {diverged && " You have unpushed commits too, so this needs a merge."}
      </span>
      <details className="relative shrink-0">
        <summary className="cursor-pointer text-muted hover:text-fg">What's new</summary>
        <div className="absolute top-6 left-0 z-30 w-[440px] max-w-[80vw] rounded-md border border-line bg-surface p-2 shadow-lg">
          <ul aria-label="Incoming commits" className="max-h-48 overflow-auto">
            {incoming.commits.map((c) => (
              <li key={c.hash} className="flex gap-2 py-0.5" title={new Date(c.date).toLocaleString()}>
                <span className="shrink-0 font-mono text-muted">{c.short}</span>
                <span className="truncate">{c.subject}</span>
                <span className="ml-auto shrink-0 text-muted">{c.author}</span>
              </li>
            ))}
          </ul>
          {incomingPaths.length > 0 && (
            <ul aria-label="Changed files" className="mt-2 max-h-32 overflow-auto border-t border-line pt-2 font-mono text-muted">
              {incomingPaths.map((p) => (
                <li key={p} className="truncate" title={p}>
                  {p}
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
      <Button
        variant="primary"
        className="ml-auto h-7 shrink-0 text-xs"
        disabled={busy !== null}
        onClick={() => void runGitFromAnywhere(diverged ? () => useGit.getState().sync() : () => useGit.getState().pull())}
      >
        {working && <Loader2 className="size-3.5 animate-spin" />}
        {diverged ? "Sync" : "Pull"}
      </Button>
      <IconButton label="Hide until there are newer commits" onClick={() => useGit.getState().dismissIncoming()}>
        <X className="size-3.5" />
      </IconButton>
    </div>
  );
}
