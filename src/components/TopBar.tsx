import { FolderOpen, RefreshCw, Search, Settings, SlidersHorizontal } from "lucide-react";
import { selectedEnvironment, selectEnvironments, useApp } from "../store/app";
import { cn, shortcutLabel } from "../lib/utils";
import { IconButton, Kbd } from "./ui";

export function TopBar() {
  const workspace = useApp((s) => s.workspace);
  const busy = useApp((s) => s.busy);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const setSettingsOpen = useApp((s) => s.setSettingsOpen);
  const reloadWorkspace = useApp((s) => s.reloadWorkspace);
  const openWorkspaceWithPicker = useApp((s) => s.openWorkspaceWithPicker);

  return (
    <header className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-surface px-2">
      <button
        type="button"
        onClick={openWorkspaceWithPicker}
        title={workspace?.path ?? "Open a workspace"}
        className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-hover"
      >
        <FolderOpen className="size-4 shrink-0 text-muted" />
        <span className="truncate font-medium">{workspace?.name ?? "No workspace"}</span>
      </button>

      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="mx-auto flex h-7 w-full max-w-md items-center gap-2 rounded-md border border-line bg-app px-2.5 text-muted hover:bg-hover"
      >
        <Search className="size-3.5" />
        <span className="flex-1 text-left">Search requests and commands</span>
        <Kbd>{shortcutLabel("Mod+K")}</Kbd>
      </button>

      {workspace && <EnvironmentSelect />}
      {workspace && (
        <IconButton label={`Reload workspace (${shortcutLabel("Mod+R")})`} onClick={reloadWorkspace} disabled={busy}>
          <RefreshCw className={busy ? "size-4 animate-spin" : "size-4"} />
        </IconButton>
      )}
      <IconButton label={`Settings (${shortcutLabel("Mod+,")})`} onClick={() => setSettingsOpen(true)}>
        <Settings className="size-4" />
      </IconButton>
    </header>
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
          "h-7 max-w-44 rounded-md border border-line bg-app px-1.5 text-[13px] outline-none focus:border-accent",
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
