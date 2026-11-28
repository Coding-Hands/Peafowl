import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Square,
  TriangleExclamationPoint,
  Undo2,
  X,
} from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { ipc, toAppError } from "../lib/ipc";
import type { FileChange, RepoInfo } from "../lib/types";
import { cn, shortcutLabel } from "../lib/utils";
import { useApp } from "../store/app";
import { isStaged, isUnstaged, useGit } from "../store/git";
import { Button, IconButton, Modal } from "./ui";

/** The Source control tab. */
export function GitPanel() {
  const overview = useGit((s) => s.overview);
  const refresh = useGit((s) => s.refresh);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!overview) return <div className="p-4 text-muted">Loading…</div>;
  if (!overview.version) {
    return (
      <Message title="Git isn't installed">
        Install Git from <span className="selectable font-mono">https://git-scm.com/downloads</span> (on macOS, run{" "}
        <code className="font-mono">xcode-select --install</code>; on Linux, use your package manager), then restart the app.
        Everything else in the app works without Git.
      </Message>
    );
  }
  if (!overview.versionOk) {
    return (
      <Message title="Git is too old">
        This app needs Git 2.25 or newer; you have {overview.version}. Please update Git.
      </Message>
    );
  }
  if (!overview.repo) return <NotARepo />;
  return <RepoView repo={overview.repo} />;
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="max-w-xl p-6">
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="mt-2 text-muted">{children}</p>
    </div>
  );
}

function NotARepo() {
  const init = useGit((s) => s.init);
  const busy = useGit((s) => s.busy);
  return (
    <div className="max-w-xl p-6">
      <h2 className="text-base font-semibold">This workspace isn't in a Git repository</h2>
      <p className="mt-2 text-muted">
        Initialize one to track changes to your requests and share them with your team through any Git host. You can
        also clone an existing repository from the welcome screen.
      </p>
      <Button variant="primary" className="mt-4" onClick={init} disabled={busy !== null}>
        {busy === "init" ? <Loader2 className="size-3.5 animate-spin" /> : <GitBranch className="size-3.5" />}
        Initialize repository
      </Button>
      <Feedback />
    </div>
  );
}

/** Errors and notices, with the follow-up action where there is one. */
function Feedback() {
  const error = useGit((s) => s.error);
  const notice = useGit((s) => s.notice);
  const dismiss = useGit((s) => s.dismiss);
  const mergeUpstream = useGit((s) => s.mergeUpstream);
  if (!error && !notice) return null;
  return (
    <div
      role={error ? "alert" : "status"}
      className={cn(
        "mt-3 flex items-start gap-2 rounded-md border p-2.5 text-xs",
        error ? "border-danger/40 bg-danger/10" : "border-line bg-surface",
      )}
    >
      {error && <TriangleExclamationPoint className="mt-px size-3.5 shrink-0 text-danger" />}
      <div className="flex-1">
        <p className="selectable whitespace-pre-wrap">{error?.message ?? notice}</p>
        {error?.kind === "gitDiverged" && (
          <Button className="mt-2 h-7 text-xs" onClick={mergeUpstream}>
            Merge remote changes
          </Button>
        )}
      </div>
      <IconButton label="Dismiss" onClick={dismiss} className="-my-1 size-6">
        <X className="size-3.5" />
      </IconButton>
    </div>
  );
}

function RepoView({ repo }: { repo: RepoInfo }) {
  const selected = useGit((s) => s.selected);
  const diff = useGit((s) => s.diff);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Toolbar repo={repo} />
      <div className="shrink-0 px-3">
        <Banners repo={repo} />
        <Feedback />
      </div>
      <Group id="git" orientation="horizontal" className="min-h-0 flex-1">
        <Panel id="changes" defaultSize="40" minSize={260}>
          <ChangesColumn repo={repo} />
        </Panel>
        <Separator />
        <Panel id="diff" minSize="30">
          <div className="flex h-full min-h-0 flex-col">
            <div className="shrink-0 truncate border-b border-line px-3 py-2 font-mono text-xs text-muted">
              {selected ? `${selected.path}${selected.staged ? " (staged)" : ""}` : "Select a file to see its changes"}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">{diff !== null && <DiffView diff={diff} />}</div>
          </div>
        </Panel>
      </Group>
    </div>
  );
}

function Toolbar({ repo }: { repo: RepoInfo }) {
  const busy = useGit((s) => s.busy);
  const { fetch, pull, push, refresh, cancel, switchBranch } = useGit.getState();
  const askName = useApp((s) => s.askName);
  const st = repo.status;
  const network = busy === "fetch" || busy === "pull" || busy === "push";
  const current = repo.branches.current ?? "";

  const onBranch = async (value: string) => {
    if (value === "\u0000new") {
      const name = await askName({ title: "New branch", label: "Branch name", initial: "", confirmLabel: "Create and switch" });
      if (name) await switchBranch(name, true);
    } else if (value && value !== current) {
      // "origin/x" creates a local tracking branch "x".
      const local = value.includes("/") && repo.branches.remote.includes(value) ? value.slice(value.indexOf("/") + 1) : value;
      await switchBranch(local, false);
    }
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-2">
      <label className="flex items-center gap-1.5">
        <GitBranch className="size-4 text-muted" aria-hidden />
        <span className="sr-only">Branch</span>
        <select
          value={current}
          disabled={busy !== null}
          onChange={(e) => void onBranch(e.target.value)}
          className="h-8 max-w-56 rounded-md border border-line bg-app px-1.5 outline-none focus:border-accent"
        >
          {st.detached && <option value="">(detached HEAD)</option>}
          {repo.branches.local.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}
            </option>
          ))}
          {repo.branches.remote.filter((r) => !repo.branches.local.some((l) => r.endsWith(`/${l.name}`))).length > 0 && (
            <optgroup label="Remote branches">
              {repo.branches.remote
                .filter((r) => !repo.branches.local.some((l) => r.endsWith(`/${l.name}`)))
                .map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
            </optgroup>
          )}
          <option value={"\u0000new"}>New branch…</option>
        </select>
      </label>
      <span className="text-xs text-muted" title={st.upstream ? `Compared with ${st.upstream}` : undefined}>
        {st.upstream ? (
          <>
            <ArrowUp className="inline size-3" /> {st.ahead} <ArrowDown className="ml-1 inline size-3" /> {st.behind}
          </>
        ) : repo.remoteUrl ? (
          "Not published yet"
        ) : (
          "No remote"
        )}
      </span>
      <div className="ml-auto flex items-center gap-1.5">
        {network ? (
          <>
            <Button disabled>
              <Loader2 className="size-3.5 animate-spin" />
              {busy === "fetch" ? "Fetching…" : busy === "pull" ? "Pulling…" : "Pushing…"}
            </Button>
            <Button onClick={cancel}>
              <Square className="size-3.5" /> Cancel
            </Button>
          </>
        ) : (
          <>
            <Button onClick={fetch} disabled={busy !== null || !repo.remoteUrl} title="Download remote changes without applying them">
              Fetch
            </Button>
            <Button onClick={pull} disabled={busy !== null || !st.upstream} title="Fast-forward to the remote branch">
              <ArrowDown className="size-3.5" /> Pull
            </Button>
            <Button onClick={push} disabled={busy !== null || !repo.remoteUrl || st.merging} title="Upload your commits">
              <ArrowUp className="size-3.5" /> Push
            </Button>
          </>
        )}
        <IconButton label="Refresh" onClick={() => void refresh()} disabled={busy !== null}>
          <RefreshCw className="size-4" />
        </IconButton>
      </div>
    </div>
  );
}

function Banners({ repo }: { repo: RepoInfo }) {
  const abortMerge = useGit((s) => s.abortMerge);
  const conflicts = repo.status.files.filter((f) => f.conflicted).length;
  return (
    <>
      {repo.status.merging && (
        <Banner>
          A merge is in progress{conflicts ? ` with conflicts in ${conflicts} file${conflicts === 1 ? "" : "s"}` : ""}.
          Resolve conflicts in your editor, stage the files and commit, or{" "}
          <button type="button" className="font-semibold underline" onClick={abortMerge}>
            abort the merge
          </button>
          .
        </Banner>
      )}
      {(!repo.identity.name || !repo.identity.email) && <IdentityForm />}
      {repo.otherStaged > 0 && (
        <Banner>
          {repo.otherStaged} staged file{repo.otherStaged === 1 ? "" : "s"} outside this workspace will also be committed.
          Turn on "Whole repository" to see them.
        </Banner>
      )}
    </>
  );
}

function Banner({ children }: { children: ReactNode }) {
  return (
    <div role="note" className="mt-3 flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 p-2.5 text-xs">
      <TriangleExclamationPoint className="mt-px size-3.5 shrink-0 text-warn" />
      <p>{children}</p>
    </div>
  );
}

function IdentityForm() {
  const refresh = useGit((s) => s.refresh);
  const showError = useApp((s) => s.showError);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  return (
    <form
      className="mt-3 flex flex-wrap items-end gap-2 rounded-md border border-line bg-surface p-2.5 text-xs"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await ipc.git.setIdentity(name, email);
          await refresh();
        } catch (err) {
          showError(toAppError(err));
        }
      }}
    >
      <p className="w-full">Git needs your name and email to record who made each commit.</p>
      <label className="flex flex-col gap-1">
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} className="h-7 rounded border border-line bg-app px-1.5" />
      </label>
      <label className="flex flex-col gap-1">
        Email
        <input value={email} onChange={(e) => setEmail(e.target.value)} className="h-7 rounded border border-line bg-app px-1.5" />
      </label>
      <Button type="submit" className="h-7 text-xs" disabled={!name.trim() || !email.trim()}>
        Save for all repositories
      </Button>
    </form>
  );
}

const STATUS_LABELS: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  T: "Type changed",
  U: "Conflict",
  "?": "New",
};

function ChangesColumn({ repo }: { repo: RepoInfo }) {
  const allFiles = useGit((s) => s.allFiles);
  const setAllFiles = useGit((s) => s.setAllFiles);
  const { stage, unstage, discard } = useGit.getState();
  const files = repo.status.files;
  const conflicted = files.filter((f) => f.conflicted);
  const staged = files.filter(isStaged);
  const unstaged = files.filter(isUnstaged);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <CommitBox stagedCount={staged.length} merging={repo.status.merging} />
      <label className="flex items-center gap-1.5 px-3 pb-1 text-xs text-muted">
        <input type="checkbox" checked={allFiles} onChange={(e) => void setAllFiles(e.target.checked)} className="accent-[var(--accent)]" />
        Whole repository{repo.workspacePrefix ? ` (not just ${repo.workspacePrefix}/)` : ""}
      </label>
      {files.length === 0 && <p className="px-3 py-2 text-muted">No changes.</p>}
      {conflicted.length > 0 && (
        <FileGroup title="Conflicts" files={conflicted} staged={false} repo={repo} action={{ label: "Mark resolved (stage)", icon: Plus, run: (p) => stage(p) }} />
      )}
      {staged.length > 0 && (
        <FileGroup
          title="Staged"
          files={staged}
          staged
          repo={repo}
          action={{ label: "Unstage", icon: Minus, run: (p) => unstage(p) }}
        />
      )}
      {unstaged.length > 0 && (
        <FileGroup
          title="Changes"
          files={unstaged}
          staged={false}
          repo={repo}
          action={{ label: "Stage", icon: Plus, run: (p) => stage(p) }}
          onDiscard={(f) => discard(f)}
        />
      )}
      <History />
    </div>
  );
}

function FileGroup({
  title,
  files,
  staged,
  repo,
  action,
  onDiscard,
}: {
  title: string;
  files: FileChange[];
  staged: boolean;
  repo: RepoInfo;
  action: { label: string; icon: typeof Plus; run: (paths: string[]) => Promise<void> };
  onDiscard?: (files: FileChange[]) => void;
}) {
  const selected = useGit((s) => s.selected);
  const select = useGit((s) => s.select);
  const busy = useGit((s) => s.busy);
  const Icon = action.icon;
  const display = (path: string) =>
    repo.workspacePrefix && path.startsWith(`${repo.workspacePrefix}/`) ? path.slice(repo.workspacePrefix.length + 1) : path;

  return (
    <section className="border-t border-line" aria-label={title}>
      <div className="flex h-8 items-center gap-1 pr-1.5 pl-3">
        <h3 className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">
          {title} <span className="font-normal">{files.length}</span>
        </h3>
        {onDiscard && (
          <IconButton label="Discard all changes" disabled={busy !== null} onClick={() => onDiscard(files)} className="size-6">
            <Undo2 className="size-3.5" />
          </IconButton>
        )}
        <IconButton label={`${action.label} all`} disabled={busy !== null} onClick={() => void action.run(files.map((f) => f.path))} className="size-6">
          <Icon className="size-3.5" />
        </IconButton>
      </div>
      <ul>
        {files.map((f) => {
          const code = f.conflicted ? "U" : f.untracked ? "?" : staged ? f.index : f.worktree;
          const isSel = selected?.path === f.path && selected.staged === staged;
          return (
            <li key={`${f.path}-${staged}`} className="group relative">
              <button
                type="button"
                onClick={() => void select({ path: f.path, staged, untracked: f.untracked })}
                aria-current={isSel}
                title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                className={cn("flex h-7 w-full items-center gap-2 pr-16 pl-3 text-left hover:bg-hover", isSel && "bg-hover")}
              >
                <span
                  className={cn(
                    "w-4 shrink-0 text-center font-mono text-[11px] font-semibold",
                    code === "D" ? "text-danger" : code === "A" || code === "?" ? "text-ok" : code === "U" ? "text-warn" : "text-info",
                  )}
                  title={STATUS_LABELS[code] ?? code}
                >
                  {code === "?" ? "N" : code}
                </span>
                <span className="truncate font-mono text-[12px]">{display(f.path)}</span>
              </button>
              <div className="absolute top-0.5 right-1.5 hidden gap-0.5 group-focus-within:flex group-hover:flex">
                {onDiscard && (
                  <IconButton label={`Discard changes to ${f.path}`} disabled={busy !== null} onClick={() => onDiscard([f])} className="size-6">
                    <Undo2 className="size-3.5" />
                  </IconButton>
                )}
                <IconButton label={`${action.label} ${f.path}`} disabled={busy !== null} onClick={() => void action.run([f.path])} className="size-6">
                  <Icon className="size-3.5" />
                </IconButton>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function CommitBox({ stagedCount, merging }: { stagedCount: number; merging: boolean }) {
  const [message, setMessage] = useState("");
  const commit = useGit((s) => s.commit);
  const busy = useGit((s) => s.busy);
  const pending = useGit((s) => s.pendingFindings);
  const cancelCommit = useGit((s) => s.cancelCommit);
  const canCommit = stagedCount > 0 && message.trim() !== "" && busy === null;

  const submit = async (confirmed = false) => {
    if (await commit(confirmed ? (pending?.message ?? message) : message, confirmed)) setMessage("");
  };

  return (
    <div className="flex flex-col gap-2 p-3">
      <textarea
        value={message}
        rows={3}
        placeholder={merging ? "Merge commit message" : "Commit message"}
        aria-label="Commit message"
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            if (canCommit) void submit();
          }
        }}
        className="selectable resize-y rounded-md border border-line bg-surface p-2 outline-none focus:border-accent"
      />
      <Button variant="primary" disabled={!canCommit} onClick={() => void submit()} title={`Commit (${shortcutLabel("Mod+Enter")})`}>
        {busy === "commit" ? <Loader2 className="size-3.5 animate-spin" /> : <GitCommitHorizontal className="size-3.5" />}
        {stagedCount ? `Commit ${stagedCount} file${stagedCount === 1 ? "" : "s"}` : "Stage files to commit"}
      </Button>
      <Modal open={!!pending} onClose={cancelCommit} title="Possible secrets in this commit" className="w-[620px]">
        {pending && (
          <div className="flex flex-col gap-3">
            <p>These look like credentials. Once pushed, they stay in the repository's history even if removed later.</p>
            <ul className="max-h-64 overflow-auto rounded-md border border-line text-xs" aria-label="Findings">
              {pending.findings.map((f, i) => (
                <li key={i} className="border-b border-line px-2.5 py-1.5 last:border-b-0">
                  <div className="font-medium">{f.rule}</div>
                  <div className="font-mono text-muted">
                    {f.path}
                    {f.line ? `:${f.line}` : ""} {f.excerpt && `— ${f.excerpt}`}
                  </div>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted">
              Use secret environment variables or the auth editor's "Move to secret variable" instead, then unstage and
              restage the files.
            </p>
            <div className="flex justify-end gap-2">
              <Button onClick={() => void submit(true)}>Commit anyway</Button>
              <Button variant="primary" data-autofocus onClick={cancelCommit}>
                Cancel commit
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function History() {
  const log = useGit((s) => s.log);
  const [open, setOpen] = useState(false);
  if (!log.length) return null;
  return (
    <section className="mt-auto border-t border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center px-3 text-left text-xs font-semibold tracking-wide text-muted uppercase hover:bg-hover"
      >
        History <span className="ml-1 font-normal">{log.length}</span>
      </button>
      {open && (
        <ul className="pb-2 text-xs" aria-label="History">
          {log.map((c) => (
            <li key={c.hash} className="flex gap-2 px-3 py-1" title={`${c.hash}\n${c.author}, ${new Date(c.date).toLocaleString()}`}>
              <span className="selectable shrink-0 font-mono text-muted">{c.short}</span>
              <span className="truncate">{c.subject}</span>
              <span className="ml-auto shrink-0 text-muted">{new Date(c.date).toLocaleDateString()}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Unified diff with added/removed lines coloured. */
export function DiffView({ diff }: { diff: string }) {
  if (!diff.trim()) return <p className="p-3 text-muted">No differences (only file mode or whitespace changes).</p>;
  const lines = diff.split("\n").filter((l) => !/^(diff --git|index |new file mode|deleted file mode|similarity index)/.test(l));
  return (
    <pre className="selectable min-w-max py-2 font-mono text-[12px] leading-[1.5]" aria-label="Diff">
      {lines.map((line, i) => (
        <div
          key={i}
          className={cn(
            "px-3",
            line.startsWith("+++") || line.startsWith("---")
              ? "font-semibold text-muted"
              : line.startsWith("@@")
                ? "bg-info/10 text-info"
                : line.startsWith("+")
                  ? "bg-ok/12 text-fg"
                  : line.startsWith("-")
                    ? "bg-danger/12 text-fg"
                    : "text-muted",
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}
