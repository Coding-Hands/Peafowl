import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Cloud,
  CloudUpload,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Square,
  Trash2,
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
import { BranchesDialog } from "./BranchesDialog";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { PublishDialog, RemotesDialog } from "./RemotesDialog";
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
  const stash = useGit((s) => s.stash);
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
        {error?.kind === "gitLocalChanges" && (
          <Button className="mt-2 h-7 text-xs" onClick={stash} title="Set your changes aside, then try again">
            <Archive className="size-3.5" /> Stash my changes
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
  const selectedCommit = useGit((s) => s.selectedCommit);
  const log = useGit((s) => s.log);
  const diff = useGit((s) => s.diff);
  const commit = selectedCommit ? log.find((c) => c.hash === selectedCommit) : undefined;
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
              {selected
                ? `${selected.path}${selected.staged ? " (staged)" : ""}`
                : selectedCommit
                  ? `Commit ${commit?.short ?? selectedCommit.slice(0, 7)}${commit ? ` — ${commit.subject}` : ""}`
                  : "Select a file to see its changes"}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">{diff !== null && <DiffView diff={diff} />}</div>
          </div>
        </Panel>
      </Group>
      <RemotesDialog remotes={repo.remotes} />
      <BranchesDialog branches={repo.branches} remotes={repo.remotes.map((r) => r.name)} />
      <PublishDialog remotes={repo.remotes} branch={repo.branches.current ?? ""} />
    </div>
  );
}

function Toolbar({ repo }: { repo: RepoInfo }) {
  const busy = useGit((s) => s.busy);
  const { fetch, pull, push, refresh, cancel, switchBranch, setUpstream, setRemotesOpen, setPublishOpen, setBranchesOpen } =
    useGit.getState();
  const askName = useApp((s) => s.askName);
  const st = repo.status;
  const network = busy === "fetch" || busy === "pull" || busy === "push" || busy === "sync";
  const current = repo.branches.current ?? "";
  const hasRemote = repo.remotes.length > 0;
  // A branch with the same name on a remote that this branch could track (enables Pull).
  const trackable =
    !st.upstream && current
      ? repo.remotes.map((r) => `${r.name}/${current}`).find((b) => repo.branches.remote.includes(b))
      : undefined;
  const onPush = () => {
    if (!st.upstream && repo.remotes.length > 1) setPublishOpen(true);
    else void push();
  };

  const onBranch = async (value: string) => {
    if (value === "\u0000new") {
      const name = await askName({ title: "New branch", label: "Branch name", initial: "", confirmLabel: "Create and switch" });
      if (name) await switchBranch(name, true);
    } else if (value === "\u0000manage") {
      setBranchesOpen(true);
    } else if (value && value !== current) {
      if (repo.branches.remote.includes(value)) {
        // "origin/x" creates a local branch "x" that tracks it.
        await switchBranch(value.slice(value.indexOf("/") + 1), false, value);
      } else {
        await switchBranch(value, false);
      }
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
          <option value={"\u0000manage"}>Manage branches…</option>
        </select>
      </label>
      {st.upstream ? (
        (st.ahead > 0 || st.behind > 0) && (
          <span className="text-xs text-muted" title={`Compared with ${st.upstream}`}>
            <ArrowUp className="inline size-3" /> {st.ahead} <ArrowDown className="ml-1 inline size-3" /> {st.behind}
          </span>
        )
      ) : hasRemote ? (
        <>
          <span className="text-xs text-muted">Not published yet</span>
          {trackable && (
            <Button
              className="h-7 text-xs"
              disabled={busy !== null}
              onClick={() => void setUpstream(trackable)}
              title={`Compare with ${trackable}, and pull from and push to it`}
            >
              Track {trackable}
            </Button>
          )}
        </>
      ) : (
        <span className="text-xs text-muted">
          No remote ·{" "}
          <button type="button" className="font-medium text-accent hover:underline" onClick={() => setRemotesOpen(true)}>
            Add remote…
          </button>
        </span>
      )}
      {/* Next to the branch they act on, and above the commit box, rather than across the diff pane. */}
      <div className="flex items-center gap-1.5">
        {network ? (
          <>
            <Button disabled>
              <Loader2 className="size-3.5 animate-spin" />
              {busy === "fetch" ? "Fetching…" : busy === "pull" ? "Pulling…" : busy === "sync" ? "Syncing…" : "Pushing…"}
            </Button>
            <Button onClick={cancel}>
              <Square className="size-3.5" /> Cancel
            </Button>
          </>
        ) : (
          <>
            <Button onClick={fetch} disabled={busy !== null || !hasRemote} title="Download remote changes without applying them">
              Fetch
            </Button>
            <Button onClick={pull} disabled={busy !== null || !st.upstream} title="Fast-forward to the remote branch">
              <ArrowDown className="size-3.5" /> Pull
            </Button>
            <Button
              onClick={onPush}
              disabled={busy !== null || !hasRemote || st.merging || (!!st.upstream && st.ahead === 0)}
              title={
                !st.upstream
                  ? "Publish this branch"
                  : st.ahead === 0
                    ? `Nothing to push: this branch is up to date with ${st.upstream}`
                    : `Upload your commits to ${st.upstream}`
              }
            >
              <ArrowUp className="size-3.5" /> Push
            </Button>
          </>
        )}
      </div>
      <div className="ml-auto flex items-center gap-1.5">
        <IconButton label="Remotes" onClick={() => setRemotesOpen(true)}>
          <Cloud className="size-4" />
        </IconButton>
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
          {conflicts
            ? `A merge is in progress with conflicts in ${conflicts} file${conflicts === 1 ? "" : "s"}. For each one, keep your version or theirs, or edit it and mark it resolved. Then commit to finish the merge, or `
            : "All conflicts are resolved. Commit to finish the merge, or "}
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
  const busy = useGit((s) => s.busy);
  const stash = useGit((s) => s.stash);
  const files = repo.status.files;
  const conflicted = files.filter((f) => f.conflicted);
  const staged = files.filter(isStaged);
  const unstaged = files.filter(isUnstaged);
  const hasCommits = repo.branches.local.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <CommitBox
        repo={repo}
        stagedCount={staged.length}
        unstaged={unstaged.map((f) => f.path)}
        hasConflicts={conflicted.length > 0}
      />
      <div className="flex items-center gap-2 px-3 pb-1">
        <label className="flex flex-1 items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" checked={allFiles} onChange={(e) => void setAllFiles(e.target.checked)} className="accent-[var(--accent)]" />
          Whole repository{repo.workspacePrefix ? ` (not just ${repo.workspacePrefix}/)` : ""}
        </label>
        {hasCommits && (
          <Button
            variant="ghost"
            className="h-6 px-1.5 text-xs text-muted"
            disabled={busy !== null || files.length === 0 || conflicted.length > 0 || repo.status.merging}
            onClick={stash}
            title="Set aside all changes in the repository (including new files), so you can switch branches or pull. Restore them from Stashes."
          >
            <Archive className="size-3.5" /> Stash
          </Button>
        )}
      </div>
      {files.length === 0 && <p className="px-3 py-2 text-muted">No changes.</p>}
      {conflicted.length > 0 && <ConflictGroup files={conflicted} repo={repo} />}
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
      <div className="mt-auto">
        <Stashes repo={repo} />
        <History />
      </div>
    </div>
  );
}

function Stashes({ repo }: { repo: RepoInfo }) {
  const busy = useGit((s) => s.busy);
  const { applyStash, dropStash } = useGit.getState();
  const [open, setOpen] = useState(true);
  if (!repo.stashes.length) return null;
  return (
    <section className="border-t border-line" aria-label="Stashes">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center px-3 text-left text-xs font-semibold tracking-wide text-muted uppercase hover:bg-hover"
      >
        Stashes <span className="ml-1 font-normal">{repo.stashes.length}</span>
      </button>
      {open && (
        <ul className="pb-1 text-xs">
          {repo.stashes.map((st) => (
            <li key={st.index} className="group flex items-center gap-2 py-0.5 pr-1.5 pl-3" title={new Date(st.date).toLocaleString()}>
              <span className="min-w-0 flex-1 truncate">{st.message}</span>
              <span className="shrink-0 text-muted group-focus-within:hidden group-hover:hidden">
                {new Date(st.date).toLocaleDateString()}
              </span>
              <div className="hidden gap-0.5 group-focus-within:flex group-hover:flex">
                <IconButton
                  label={`Restore and remove: ${st.message}`}
                  disabled={busy !== null}
                  onClick={() => void applyStash(st.index, true)}
                  className="size-6"
                >
                  <ArchiveRestore className="size-3.5" />
                </IconButton>
                <IconButton
                  label={`Apply and keep: ${st.message}`}
                  disabled={busy !== null}
                  onClick={() => void applyStash(st.index, false)}
                  className="size-6"
                >
                  <Copy className="size-3.5" />
                </IconButton>
                <IconButton label={`Drop: ${st.message}`} disabled={busy !== null} onClick={() => void dropStash(st.index)} className="size-6">
                  <Trash2 className="size-3.5" />
                </IconButton>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** What happened to a conflicted file on each side (porcelain v2 "XY": X is ours, Y is theirs). */
const CONFLICT_LABELS: Record<string, string> = {
  UU: "Changed on both sides",
  AA: "Added on both sides",
  DU: "Deleted by you, changed by them",
  UD: "Changed by you, deleted by them",
  AU: "Added by you",
  UA: "Added by them",
  DD: "Deleted on both sides",
};

function ConflictGroup({ files, repo }: { files: FileChange[]; repo: RepoInfo }) {
  const selected = useGit((s) => s.selected);
  const select = useGit((s) => s.select);
  const busy = useGit((s) => s.busy);
  const { resolveConflict, markResolved, openFile } = useGit.getState();
  const display = (path: string) =>
    repo.workspacePrefix && path.startsWith(`${repo.workspacePrefix}/`) ? path.slice(repo.workspacePrefix.length + 1) : path;
  const small = "h-6 px-2 text-xs";

  return (
    <section className="border-t border-line" aria-label="Conflicts">
      <div className="flex h-8 items-center pr-1.5 pl-3">
        <h3 className="flex-1 text-xs font-semibold tracking-wide text-warn uppercase">
          Conflicts <span className="font-normal">{files.length}</span>
        </h3>
      </div>
      <ul>
        {files.map((f) => {
          const kind = `${f.index}${f.worktree}`;
          const isSel = selected?.path === f.path && !selected.staged;
          const exists = !["DU", "DD"].includes(kind);
          return (
            <li key={f.path} className={cn("border-b border-line/60 pb-1.5 last:border-b-0", isSel && "bg-hover")}>
              <button
                type="button"
                onClick={() => void select({ path: f.path, staged: false, untracked: false })}
                aria-current={isSel}
                title={f.path}
                className="flex h-7 w-full items-center gap-2 px-3 text-left hover:bg-hover"
              >
                <span className="w-4 shrink-0 text-center font-mono text-[11px] font-semibold text-warn">U</span>
                <span className="truncate font-mono text-[12px]">{display(f.path)}</span>
                <span className="ml-auto shrink-0 text-[11px] text-muted">{CONFLICT_LABELS[kind] ?? "Conflict"}</span>
              </button>
              <div className="flex flex-wrap gap-1 pl-9" role="group" aria-label={`Resolve ${f.path}`}>
                <Button
                  className={small}
                  disabled={busy !== null}
                  onClick={() => void resolveConflict(f.path, "ours")}
                  title="Keep your version (the current branch) and drop the other side's changes to this file"
                >
                  Keep mine
                </Button>
                <Button
                  className={small}
                  disabled={busy !== null}
                  onClick={() => void resolveConflict(f.path, "theirs")}
                  title="Keep the incoming version (the branch being merged, or the stash) and drop your changes to this file"
                >
                  Keep theirs
                </Button>
                {exists && (
                  <Button className={small} disabled={busy !== null} onClick={() => void openFile(f.path)} title="Edit the file in your editor">
                    <ExternalLink className="size-3" /> Open
                  </Button>
                )}
                <Button
                  className={small}
                  disabled={busy !== null}
                  onClick={() => void markResolved(f.path)}
                  title="You edited the file and removed the conflict markers: stage it as resolved"
                >
                  <Check className="size-3" /> Mark resolved
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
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

function CommitBox({
  repo,
  stagedCount,
  unstaged,
  hasConflicts,
}: {
  repo: RepoInfo;
  stagedCount: number;
  /** Paths of the unstaged changes listed below (this workspace, or the whole repository). */
  unstaged: string[];
  hasConflicts: boolean;
}) {
  const message = useGit((s) => s.commitDraft);
  const setMessage = useGit((s) => s.setCommitDraft);
  const prepareCommit = useGit((s) => s.prepareCommit);
  const [amend, setAmend] = useState(false);
  const [needMessage, setNeedMessage] = useState(false);
  const [noChanges, setNoChanges] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const ids = useId();
  const errorId = `${ids}-error`;
  const hintId = `${ids}-hint`;
  const noteId = `${ids}-note`;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const commit = useGit((s) => s.commit);
  const sync = useGit((s) => s.sync);
  const push = useGit((s) => s.push);
  const setPublishOpen = useGit((s) => s.setPublishOpen);
  const busy = useGit((s) => s.busy);
  const pending = useGit((s) => s.pendingFindings);
  const cancelCommit = useGit((s) => s.cancelCommit);
  const showError = useApp((s) => s.showError);
  const workspace = useApp((s) => s.workspace?.path);
  const st = repo.status;
  const merging = st.merging;
  const hasCommits = repo.branches.local.length > 0;
  // The last commit is already on the remote: amending would need a force push.
  const pushed = !!st.upstream && st.ahead === 0;
  const canAmend = hasCommits && !merging && !pushed;
  const amending = amend && canAmend;
  // Nothing staged: commit every listed change, like VS Code's smart commit.
  // Not during a merge, where only the resolved (staged) files belong in it.
  const stageAll = stagedCount === 0 && !amending && !merging && !hasConflicts && unstaged.length > 0;
  const commitCount = stageAll ? unstaged.length : stagedCount;
  const hasWork = stagedCount > 0 || amending || stageAll;
  // With nothing to commit, the button moves the branch on instead.
  const mode: "commit" | "sync" | "publish" | "idle" = hasWork
    ? "commit"
    : st.upstream && (st.ahead > 0 || st.behind > 0) && !merging
      ? "sync"
      : !st.upstream && repo.remotes.length > 0 && hasCommits && !st.detached && !merging
        ? "publish"
        : "idle";

  const firstLine = message.split("\n")[0].length;
  const showNoChanges = noChanges && !hasWork;

  const submit = async (confirmed = false, then?: "push") => {
    let stageFirst = confirmed || !stageAll ? [] : unstaged;
    if (!confirmed) {
      if (!message.trim()) {
        setNeedMessage(true);
        textarea.current?.focus();
        return;
      }
      if (!repo.identity.name || !repo.identity.email) {
        useGit.getState().setIdentityOpen(true);
        return;
      }
      if (!hasConflicts) {
        const prepared = await prepareCommit(stageAll ? unstaged : null);
        if (!prepared) return;
        stageFirst = prepared;
      }
    }
    const text = confirmed ? (pending?.message ?? message) : message;
    const after = confirmed ? pending?.then : then;
    if (await commit(text, confirmed, confirmed ? (pending?.amend ?? amending) : amending, stageFirst, after)) {
      setAmend(false);
    }
  };

  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
  const syncTitle = [st.behind ? `pull ${commits(st.behind)}` : "", st.ahead ? `push ${commits(st.ahead)}` : ""]
    .filter(Boolean)
    .join(" and ");

  const primary =
    mode === "sync" ? (
      <Button
        variant="primary"
        disabled={busy !== null}
        onClick={() => void sync()}
        title={`${syncTitle.charAt(0).toUpperCase()}${syncTitle.slice(1)} (${st.upstream})`}
      >
        {busy === "sync" ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
        Sync changes
        <span className="ml-1 inline-flex items-center gap-1.5 text-xs opacity-80" aria-hidden>
          {st.behind > 0 && (
            <span className="inline-flex items-center">
              {st.behind}
              <ArrowDown className="size-3" />
            </span>
          )}
          {st.ahead > 0 && (
            <span className="inline-flex items-center">
              {st.ahead}
              <ArrowUp className="size-3" />
            </span>
          )}
        </span>
      </Button>
    ) : mode === "publish" ? (
      <Button
        variant="primary"
        disabled={busy !== null}
        onClick={() => (repo.remotes.length > 1 ? setPublishOpen(true) : void push())}
        title={`Push ${repo.branches.current ?? "this branch"} to ${repo.remotes.length > 1 ? "a remote" : repo.remotes[0].name} and track it`}
      >
        {busy === "push" ? <Loader2 className="size-3.5 animate-spin" /> : <CloudUpload className="size-3.5" />}
        Publish branch
      </Button>
    ) : (
      <div className="flex">
        <Button
          variant="primary"
          className="flex-1 rounded-r-none"
          disabled={!hasWork || busy !== null}
          onClick={() => void submit()}
          title={
            hasWork
              ? `${stageAll ? "Stage all changes and commit" : "Commit"} (${shortcutLabel("Mod+Enter")})`
              : "There are no changes to commit"
          }
        >
          {busy === "commit" || busy === "push" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <GitCommitHorizontal className="size-3.5" />
          )}
          {amending
            ? `Amend last commit${stagedCount ? ` (+${files(stagedCount)})` : ""}`
            : stageAll
              ? `Commit all ${files(commitCount)}`
              : stagedCount
                ? `Commit ${files(commitCount)}`
                : "Commit"}
        </Button>
        <Button
          variant="primary"
          className="w-8 rounded-l-none border-l border-accent-fg/30 px-0"
          aria-label="More commit actions"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          disabled={!hasWork || busy !== null}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right - 208, y: r.bottom + 2 });
          }}
        >
          <ChevronDown className="size-3.5" />
        </Button>
      </div>
    );
  const menuEntries: MenuEntry[] = [
    { label: "Commit", shortcut: shortcutLabel("Mod+Enter"), onSelect: () => void submit() },
    { label: "Commit & Push", onSelect: () => void submit(false, "push") },
  ];

  const toggleAmend = async (on: boolean) => {
    setAmend(on);
    if (on && !message.trim() && workspace) {
      try {
        setMessage(await ipc.git.lastCommitMessage(workspace));
      } catch (err) {
        showError(toAppError(err));
      }
    }
  };

  return (
    <div className="flex flex-col gap-2 p-3">
      <textarea
        ref={textarea}
        value={message}
        rows={3}
        placeholder={
          merging
            ? "Merge commit message"
            : amending
              ? "New message for the last commit"
              : `Commit message (${shortcutLabel("Mod+Enter")} to commit)`
        }
        aria-label="Commit message"
        aria-invalid={needMessage || undefined}
        aria-describedby={
          [needMessage && errorId, firstLine > 72 && hintId, showNoChanges && noteId].filter(Boolean).join(" ") || undefined
        }
        onChange={(e) => {
          setMessage(e.target.value);
          setNeedMessage(false);
          setNoChanges(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            if (busy !== null) return;
            if (hasWork) void submit();
            else setNoChanges(true);
          }
        }}
        className={cn(
          "selectable resize-y rounded-md border bg-surface p-2 outline-none focus:border-accent",
          needMessage ? "border-danger focus:border-danger" : "border-line",
        )}
      />
      {needMessage && (
        <p id={errorId} role="alert" className="text-xs text-danger">
          Enter a commit message.
        </p>
      )}
      {firstLine > 72 && (
        <p id={hintId} className="text-xs text-muted">
          The first line is {firstLine} characters. 72 or fewer reads best in Git history.
        </p>
      )}
      {showNoChanges && (
        <p id={noteId} role="status" className="text-xs text-muted">
          There are no changes to commit.
        </p>
      )}
      {primary}
      {menu && <ContextMenu {...menu} entries={menuEntries} label="Commit actions" onClose={() => setMenu(null)} />}
      {hasCommits && !merging && (
        <label
          className={cn("flex items-center gap-1.5 text-xs text-muted", !canAmend && "opacity-60")}
          title={
            pushed
              ? "The last commit is already pushed. Amending it would rewrite shared history, which needs a force push."
              : "Replace the last commit: change its message and add the staged files to it"
          }
        >
          <input
            type="checkbox"
            checked={amending}
            disabled={!canAmend || busy !== null}
            onChange={(e) => void toggleAmend(e.target.checked)}
            className="accent-[var(--accent)]"
          />
          Amend last commit{pushed ? " (already pushed)" : ""}
        </label>
      )}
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
  const logComplete = useGit((s) => s.logComplete);
  const selectedCommit = useGit((s) => s.selectedCommit);
  const { selectCommit, loadMoreLog } = useGit.getState();
  const [open, setOpen] = useState(false);
  if (!log.length) return null;
  return (
    <section className="border-t border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center px-3 text-left text-xs font-semibold tracking-wide text-muted uppercase hover:bg-hover"
      >
        History <span className="ml-1 font-normal">{log.length}{logComplete ? "" : "+"}</span>
      </button>
      {open && (
        <ul className="pb-2 text-xs" aria-label="History">
          {log.map((c) => (
            <li key={c.hash} className="group relative">
              <button
                type="button"
                aria-current={selectedCommit === c.hash}
                onClick={() => void selectCommit(c.hash)}
                title={`${c.hash}\n${c.author}, ${new Date(c.date).toLocaleString()}`}
                className={cn("flex w-full gap-2 px-3 py-1 pr-9 text-left hover:bg-hover", selectedCommit === c.hash && "bg-hover")}
              >
                <span className="shrink-0 font-mono text-muted">{c.short}</span>
                <span className="truncate">{c.subject}</span>
                <span className="ml-auto shrink-0 text-muted">{new Date(c.date).toLocaleDateString()}</span>
              </button>
              <IconButton
                label={`Copy hash ${c.short}`}
                onClick={() => void navigator.clipboard?.writeText(c.hash)}
                className="absolute top-0 right-1.5 hidden size-6 group-focus-within:inline-flex group-hover:inline-flex"
              >
                <Copy className="size-3.5" />
              </IconButton>
            </li>
          ))}
          {!logComplete && (
            <li className="px-3 pt-1">
              <Button variant="ghost" className="h-7 text-xs" onClick={() => void loadMoreLog()}>
                Load more
              </Button>
            </li>
          )}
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
