import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  CloudOff,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";
import type { RepoInfo } from "../lib/types";
import { AUTO_FETCH_INTERVAL_MS, runGitFromAnywhere, useGit } from "../store/git";
import { selectRecent, selectedEnvironment, selectEnvironments, useApp } from "../store/app";
import { cn, isMac, shortcutLabel } from "../lib/utils";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { IconButton, Kbd, StageBadge } from "./ui";
import markUrl from "../../assets/brand/peafowl-mark.svg";

/**
 * The window's title bar. The native frame is turned off (tauri.conf.json),
 * so this bar is the drag area and, on Windows and Linux, draws the window
 * controls. On macOS the system traffic lights sit over its left edge.
 */
export function TopBar() {
  const workspace = useApp((s) => s.workspace);
  const busy = useApp((s) => s.busy);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const reloadWorkspace = useApp((s) => s.reloadWorkspace);
  const openWorkspaceWithPicker = useApp((s) => s.openWorkspaceWithPicker);
  const mac = isMac();
  const native = inTauri();

  // Only elements carrying the attribute start a drag (not their children),
  // so every empty container is marked. The two sides share the leftover
  // width equally, which keeps the search box centred while it fits; the
  // right side never shrinks below its buttons.
  return (
    <header
      data-tauri-drag-region
      className="flex h-11 shrink-0 select-none items-center gap-3 border-b border-line bg-surface"
    >
      <div data-tauri-drag-region className={cn("flex h-full min-w-0 flex-1 basis-0 items-center gap-1", mac && native ? "pl-20" : "pl-3")}>
        {!(mac && native) && <AppMark />}
        <StageBadge className="mr-1" />
        {workspace ? (
          <>
            <WorkspaceMenu />
            {/* Beside the workspace it re-reads, away from Git's sync counts. */}
            <IconButton
              label={`Reload workspace from disk (${shortcutLabel("Mod+R")})`}
              onClick={reloadWorkspace}
              disabled={busy}
              className="size-7 shrink-0"
            >
              <RefreshCw className={busy ? "size-3.5 animate-spin" : "size-3.5"} />
            </IconButton>
          </>
        ) : (
          <button
            type="button"
            onClick={openWorkspaceWithPicker}
            title="Open a workspace"
            className="flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 hover:bg-hover"
          >
            <FolderOpen className="size-4 shrink-0 text-muted" />
            <span className="truncate font-medium">No workspace</span>
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="flex h-8 min-w-40 flex-[0_1_30rem] items-center gap-2 rounded-lg border border-line bg-app px-3 text-muted transition-colors hover:border-muted/40 hover:bg-hover"
      >
        <Search className="size-3.5 shrink-0" />
        <span className="flex-1 truncate text-left">Search requests and commands</span>
        <Kbd>{shortcutLabel("Mod+K")}</Kbd>
      </button>

      <div data-tauri-drag-region className="flex h-full min-w-max flex-1 basis-0 items-center justify-end gap-1">
        {workspace && <GitButton />}
        {workspace && <IdentityBadge />}
        {workspace && <EnvironmentSelect />}
        <IconButton
          label={`Settings (${shortcutLabel("Mod+,")})`}
          onClick={() => setSettingsOpen(true)}
          className={cn("size-8", (mac || !native) && "mr-2")}
        >
          <Settings className="size-4" />
        </IconButton>
        {native && !mac && <WindowControls />}
      </div>
    </header>
  );
}

/**
 * The open workspace's name. Opens a menu to switch to a recent workspace,
 * open, create or clone one, reload it from disk, or close it and go back to
 * the start screen.
 */
function WorkspaceMenu() {
  const workspace = useApp((s) => s.workspace);
  const recent = useApp(selectRecent);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  if (!workspace) return null;

  const a = useApp.getState();
  const others = recent.filter((r) => r.path !== workspace.path).slice(0, 5);
  const entries: MenuEntry[] = [
    ...others.map((r) => ({ label: r.name, onSelect: () => void a.openWorkspaceAt(r.path) })),
    ...(others.length ? [{ separator: true as const }] : []),
    { label: "Open workspace…", onSelect: () => void a.openWorkspaceWithPicker() },
    { label: "New workspace…", onSelect: () => void a.createWorkspaceWithPicker() },
    { label: "Clone repository…", onSelect: () => a.setCloneOpen(true) },
    { separator: true },
    { label: "Reload from disk", shortcut: shortcutLabel("Mod+R"), onSelect: () => void a.reloadWorkspace() },
    { label: "Close workspace", onSelect: () => void a.closeWorkspace() },
  ];

  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.left, y: r.bottom + 2 });
        }}
        title={workspace.path}
        className="flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 hover:bg-hover"
      >
        <FolderOpen className="size-4 shrink-0 text-muted" />
        <span className="truncate font-medium">{workspace.name}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted" />
      </button>
      {menu && <ContextMenu {...menu} entries={entries} label="Workspace" onClose={() => setMenu(null)} />}
    </>
  );
}

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** The product mark (the simplified logo, made for small sizes). */
function AppMark() {
  return <img data-tauri-drag-region src={markUrl} alt="" draggable={false} className="mr-1 size-5 shrink-0" />;
}

/** Minimize, maximize/restore and close, drawn like the Windows caption buttons. */
function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let disposed = false;
    const sync = () => {
      void win.isMaximized().then((value) => {
        if (!disposed) setMaximized(value);
      });
    };
    sync();
    void win.onResized(sync).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const base = "inline-flex h-full w-[46px] items-center justify-center text-fg/80 transition-colors";
  return (
    <div className="ml-1 flex h-full items-stretch">
      <button type="button" aria-label="Minimize" title="Minimize" tabIndex={-1} className={cn(base, "hover:bg-hover")} onClick={() => void getCurrentWindow().minimize()}>
        <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden>
          <path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button
        type="button"
        aria-label={maximized ? "Restore" : "Maximize"}
        title={maximized ? "Restore" : "Maximize"}
        tabIndex={-1}
        className={cn(base, "hover:bg-hover")}
        onClick={() => void getCurrentWindow().toggleMaximize()}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden fill="none" stroke="currentColor" strokeWidth="1">
            <rect x="0.5" y="2.5" width="7" height="7" rx="1" />
            <path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden fill="none" stroke="currentColor" strokeWidth="1">
            <rect x="0.5" y="0.5" width="9" height="9" rx="1" />
          </svg>
        )}
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        tabIndex={-1}
        className={cn(base, "hover:bg-[#c42b1c] hover:text-white")}
        // Goes through the unsaved-changes check (useCloseGuard).
        onClick={() => void getCurrentWindow().close()}
      >
        <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden>
          <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
    </div>
  );
}

/**
 * Branch and change count; opens the Source control tab. Keeps Git status
 * fresh: on workspace open, after saves, and when the window regains focus.
 */
function GitButton() {
  const workspacePath = useApp((s) => s.workspace?.path);
  const contextVersion = useApp((s) => s.contextVersion);
  const openGit = useApp((s) => s.openGit);
  const overview = useGit((s) => s.overview);
  const flash = useGit((s) => s.flash);
  const fetchError = useGit((s) => s.fetchError);

  useEffect(() => {
    useGit.getState().reset();
  }, [workspacePath]);
  useEffect(() => {
    // Read the local state first, then check the remote for new commits.
    const timer = setTimeout(() => void useGit.getState().refresh().then(() => useGit.getState().autoFetch()), 300);
    return () => clearTimeout(timer);
  }, [workspacePath, contextVersion]);
  useEffect(() => {
    const onFocus = () => void useGit.getState().refresh().then(() => useGit.getState().autoFetch());
    window.addEventListener("focus", onFocus);
    const interval = setInterval(() => void useGit.getState().autoFetch(true), AUTO_FETCH_INTERVAL_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(interval);
    };
  }, []);

  const repo = overview?.repo;
  const changes = repo?.status.files.length ?? 0;
  let label = "Git";
  if (overview && !overview.version) label = "Git not installed";
  else if (overview && !repo) label = "No repository";
  else if (repo) label = repo.status.detached ? "detached" : (repo.branches.current ?? repo.status.branch ?? "");

  if (flash) {
    return (
      <button
        type="button"
        onClick={openGit}
        title="Source control"
        className="flex h-8 max-w-64 items-center gap-1.5 rounded-md px-2 text-ok hover:bg-hover"
      >
        <Check className="size-3.5 shrink-0" />
        <span role="status" className="truncate">
          {flash}
        </span>
      </button>
    );
  }

  return (
    <div className="flex items-center">
      <button
        type="button"
        onClick={openGit}
        title={fetchError ? `Source control\nCouldn't check the remote for changes: ${fetchError}` : "Source control"}
        className="flex h-8 max-w-56 items-center gap-1.5 rounded-md px-2 text-muted hover:bg-hover hover:text-fg"
      >
        <GitBranch className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
        {fetchError && <CloudOff className="size-3.5 shrink-0 text-warn" aria-label="Couldn't check the remote" />}
        {changes > 0 && (
          <span className="shrink-0 rounded bg-accent px-1 text-[10px] font-semibold text-accent-fg" aria-label={`${changes} changed files`}>
            {changes}
          </span>
        )}
      </button>
      {repo && <SyncCounts repo={repo} />}
    </div>
  );
}

/**
 * The branch's commits to pull (↓) and push (↑), as one button that syncs
 * them. Arrows, not a circular icon: Reload workspace already has that.
 */
function SyncCounts({ repo }: { repo: RepoInfo }) {
  const busy = useGit((s) => s.busy);
  const st = repo.status;
  if (!st.upstream || (st.ahead === 0 && st.behind === 0)) return null;
  const working = busy === "sync" || busy === "pull" || busy === "push";
  const commits = (n: number) => `${n} commit${n === 1 ? "" : "s"}`;
  const what = [st.behind ? `pull ${commits(st.behind)}` : "", st.ahead ? `push ${commits(st.ahead)}` : ""].filter(Boolean).join(" and ");
  const label = `${what.charAt(0).toUpperCase()}${what.slice(1)} (${st.upstream})`;
  return (
    <button
      type="button"
      onClick={() => void runGitFromAnywhere(() => useGit.getState().sync())}
      disabled={busy !== null}
      aria-label={label}
      title={`${label} · ${shortcutLabel("Mod+Shift+Y")}`}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-hover hover:text-fg disabled:opacity-60",
        st.behind > 0 ? "text-info" : "text-muted",
      )}
    >
      {working ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <>
          {st.behind > 0 && (
            <span className="inline-flex items-center">
              <ArrowDown className="size-3" />
              {st.behind}
            </span>
          )}
          {st.ahead > 0 && (
            <span className="inline-flex items-center">
              <ArrowUp className="size-3" />
              {st.ahead}
            </span>
          )}
        </>
      )}
    </button>
  );
}

/** "Ann Lee" → "AL", "ann" → "A"; falls back to the email's first letter. */
export function initials(name: string, email: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (s: string | undefined) => (s ? Array.from(s)[0] : "");
  const letters = words.length > 1 ? first(words[0]) + first(words[words.length - 1]) : first(words[0] ?? email.trim());
  return letters.toUpperCase();
}

/**
 * Who Git records as the author of commits, as initials. Hovering shows the
 * name and email; clicking offers to change them. Warns when Git has no
 * identity, before a commit fails on it.
 */
function IdentityBadge() {
  const identity = useGit((s) => s.overview?.repo?.identity ?? null);
  const openGit = useApp((s) => s.openGit);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  if (!identity) return null;

  const missing = !identity.name || !identity.email;
  const who = [identity.name, identity.email && `<${identity.email}>`].filter(Boolean).join(" ");
  const label = missing ? "Git identity not set: commits will fail" : `Committing as ${who}`;
  const entries: MenuEntry[] = [
    ...(missing ? [] : [{ label: who, onSelect: () => {}, disabled: true }, { separator: true as const }]),
    { label: missing ? "Set name and email…" : "Change name and email…", onSelect: () => useGit.getState().setIdentityOpen(true) },
    { label: "Open Source control", onSelect: openGit },
  ];

  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-label={label}
        title={label}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.left, y: r.bottom + 2 });
        }}
        className="flex size-8 items-center justify-center rounded-md hover:bg-hover"
      >
        <span
          className={cn(
            "flex size-6 items-center justify-center rounded-full text-[10px] font-semibold",
            missing ? "border border-dashed border-warn text-warn" : "bg-accent/15 text-accent",
          )}
        >
          {missing ? <UserRound className="size-3.5" /> : initials(identity.name, identity.email)}
        </span>
      </button>
      {menu && <ContextMenu {...menu} entries={entries} label="Git identity" onClose={() => setMenu(null)} />}
    </>
  );
}

/** Which environment's variables requests use. The choice is stored locally. */
function EnvironmentSelect() {
  const environments = useApp(selectEnvironments);
  const selected = useApp((s) => selectedEnvironment(s)?.path ?? "");
  const selectEnvironment = useApp((s) => s.selectEnvironment);
  const createEnvironment = useApp((s) => s.createEnvironment);

  return (
    <label className="flex items-center gap-1.5 text-muted">
      <SlidersHorizontal className="size-3.5" aria-hidden />
      <span className="sr-only">Environment</span>
      <select
        value={selected}
        onChange={(e) => {
          if (e.target.value === NEW_ENVIRONMENT) void createEnvironment();
          else void selectEnvironment(e.target.value || null);
        }}
        className={cn(
          "h-8 max-w-44 rounded-md border border-line bg-app px-1.5 text-[13px] outline-none focus:border-accent",
          selected ? "text-fg" : "text-muted",
        )}
      >
        <option value="">No environment</option>
        {environments.map((env) => (
          <option key={env.path} value={env.path}>
            {env.name}
          </option>
        ))}
        <option value={NEW_ENVIRONMENT}>New environment…</option>
      </select>
    </label>
  );
}

const NEW_ENVIRONMENT = "\u0000new";
