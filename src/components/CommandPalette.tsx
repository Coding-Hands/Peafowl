import { Command } from "cmdk";
import { useMemo, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Cloud,
  CloudDownload,
  Code2,
  FileDown,
  FileUp,
  FileText,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Monitor,
  Eraser,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Save,
  Send,
  Settings,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import { selectEnvironments, selectRecent, selectTrusted, selectedEnvironment, useApp } from "../store/app";
import { runGitFromAnywhere, useGit } from "../store/git";
import type { TreeNode } from "../lib/types";
import { methodClass, methodLabel, shortcutLabel } from "../lib/utils";

function flattenRequests(nodes: TreeNode[], trail: string[] = []): { node: TreeNode; trail: string }[] {
  return nodes.flatMap((n) =>
    n.kind === "request"
      ? [{ node: n, trail: trail.join(" / ") }]
      : flattenRequests(n.children, [...trail, n.name]),
  );
}

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const workspace = useApp((s) => s.workspace);
  const recent = useApp(selectRecent);
  const activeKind = useApp((s) => s.tabs.find((t) => t.key === s.activeTab)?.kind ?? null);
  const environments = useApp(selectEnvironments);
  const currentEnv = useApp((s) => selectedEnvironment(s)?.path ?? null);
  const trusted = useApp(selectTrusted);
  const actions = useApp.getState();

  const requests = useMemo(
    () => (workspace ? flattenRequests(workspace.collections) : []),
    [workspace],
  );

  /** Closes the palette, then runs the action. */
  const run = (action: () => unknown) => () => {
    setOpen(false);
    void action();
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Command palette"
      overlayClassName="fixed inset-0 bg-black/40"
      contentClassName="fixed top-[15%] left-1/2 w-[560px] max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-lg border border-line bg-raised text-fg shadow-2xl"
    >
      <Command.Input
        placeholder="Type a command or search requests…"
        className="h-11 w-full border-b border-line bg-transparent px-4 outline-none placeholder:text-muted"
      />
      <Command.List className="max-h-[360px] overflow-auto p-1.5">
        <Command.Empty className="px-3 py-6 text-center text-muted">No results.</Command.Empty>

        {requests.length > 0 && (
          <Command.Group heading="Requests" className={groupClass}>
            {requests.map(({ node, trail }) => (
              <Item
                key={node.path}
                value={`request ${trail} ${node.name} ${node.method ?? ""} ${node.path}`}
                onSelect={run(() => actions.openRequest(node.path))}
                icon={
                  <span className={`w-8 font-mono text-[10px] font-semibold ${methodClass(node.method)}`}>
                    {methodLabel(node.method)}
                  </span>
                }
                hint={trail}
              >
                {node.name}
              </Item>
            ))}
          </Command.Group>
        )}

        {workspace && (
          <Command.Group heading="Request" className={groupClass}>
            <Item icon={<Plus className="size-4" />} onSelect={run(actions.newScratchRequest)} hint={shortcutLabel("Mod+N")}>
              New request
            </Item>
            {activeKind === "request" && (
              <>
                <Item icon={<Send className="size-4" />} onSelect={run(actions.sendActive)} hint={shortcutLabel("Mod+Enter")}>
                  Send request
                </Item>
                <Item icon={<Save className="size-4" />} onSelect={run(actions.saveActive)} hint={shortcutLabel("Mod+S")}>
                  Save request
                </Item>
                <Item
                  icon={<GitCommitHorizontal className="size-4" />}
                  onSelect={run(() => useGit.getState().saveAndCommit())}
                  hint={shortcutLabel("Mod+Shift+S")}
                >
                  Save and commit…
                </Item>
                <Item icon={<Code2 className="size-4" />} onSelect={run(() => actions.setSnippetOpen(true))}>
                  Generate code (cURL, fetch, Python)…
                </Item>
              </>
            )}
          </Command.Group>
        )}

        {workspace && (
          <Command.Group heading="Environment" className={groupClass}>
            {environments.map((env) => (
              <Item
                key={env.path}
                value={`environment use ${env.name}`}
                icon={<SlidersHorizontal className="size-4" />}
                onSelect={run(() => actions.selectEnvironment(env.path))}
                hint={currentEnv === env.path ? "in use" : undefined}
              >
                Use environment: {env.name}
              </Item>
            ))}
            {currentEnv && (
              <>
                <Item icon={<SlidersHorizontal className="size-4" />} onSelect={run(() => actions.openDoc("environment", currentEnv))}>
                  Edit current environment
                </Item>
                <Item icon={<X className="size-4" />} onSelect={run(() => actions.selectEnvironment(null))}>
                  Stop using an environment
                </Item>
              </>
            )}
            <Item icon={<Plus className="size-4" />} onSelect={run(actions.createEnvironment)}>
              New environment…
            </Item>
          </Command.Group>
        )}

        {workspace && (
          <Command.Group heading="Scripts and runner" className={groupClass}>
            {workspace.collections.map((c) => (
              <Item
                key={c.path}
                value={`run collection ${c.name}`}
                icon={<Play className="size-4" />}
                onSelect={run(() => actions.openRunner(c.path))}
              >
                Run collection: {c.name}
              </Item>
            ))}
            <Item icon={<Eraser className="size-4" />} onSelect={run(actions.clearRuntimeVariables)}>
              Clear runtime variables
            </Item>
            {trusted ? (
              <Item icon={<ShieldAlert className="size-4" />} onSelect={run(() => actions.setTrust(false))}>
                Stop trusting this workspace's scripts
              </Item>
            ) : (
              <Item icon={<ShieldCheck className="size-4" />} onSelect={run(() => actions.setTrust(true))}>
                Trust this workspace's scripts…
              </Item>
            )}
          </Command.Group>
        )}

        <Command.Group heading="Workspace" className={groupClass}>
          {workspace && (
            <>
              <Item icon={<Plus className="size-4" />} onSelect={run(() => actions.createItem("collection", null))}>
                New collection…
              </Item>
              <Item icon={<FileDown className="size-4" />} onSelect={run(() => actions.setImportOpen(true))}>
                Import OpenAPI / Swagger…
              </Item>
              <Item icon={<FileDown className="size-4" />} onSelect={run(() => actions.setInteropImport("postman"))}>
                Import Postman collection or environment…
              </Item>
              <Item icon={<FileDown className="size-4" />} onSelect={run(() => actions.setInteropImport("bruno"))}>
                Import Bruno collection…
              </Item>
              <Item icon={<FileDown className="size-4" />} onSelect={run(() => actions.setInteropImport("curl"))}>
                Import cURL command…
              </Item>
              {workspace.collections.map((c) => (
                <Item
                  key={`export ${c.path}`}
                  value={`export collection ${c.name}`}
                  icon={<FileUp className="size-4" />}
                  onSelect={run(() => actions.setExportTarget(c.path))}
                >
                  Export collection: {c.name}
                </Item>
              ))}
              {workspace.collections.map((c) => (
                <Item
                  key={`sync ${c.path}`}
                  value={`check openapi spec changes sync ${c.name}`}
                  icon={<RefreshCw className="size-4" />}
                  onSelect={run(() => actions.setSpecSync(c.path))}
                >
                  Check OpenAPI spec for changes: {c.name}
                </Item>
              ))}
              <Item icon={<Settings2 className="size-4" />} onSelect={run(() => actions.openDoc("workspace", null))}>
                Workspace settings and variables
              </Item>
            </>
          )}
          {workspace && (
            <>
              <Item icon={<GitBranch className="size-4" />} onSelect={run(actions.openGit)}>
                Source control (Git)
              </Item>
              <Item
                icon={<Cloud className="size-4" />}
                value="git manage remotes add remote origin url"
                onSelect={run(() => {
                  actions.openGit();
                  useGit.getState().setRemotesOpen(true);
                })}
              >
                Git: Manage remotes…
              </Item>
              <Item
                icon={<ArrowDownUp className="size-4" />}
                value="git sync pull push remote changes"
                hint={shortcutLabel("Mod+Shift+Y")}
                onSelect={run(() => runGitFromAnywhere(() => useGit.getState().sync()))}
              >
                Git: Sync (pull, then push)
              </Item>
              <Item icon={<ArrowDown className="size-4" />} onSelect={run(() => runGitFromAnywhere(() => useGit.getState().pull()))}>
                Git: Pull
              </Item>
              <Item
                icon={<ArrowUp className="size-4" />}
                value="git push publish branch"
                onSelect={run(() => {
                  const repo = useGit.getState().overview?.repo;
                  if (repo && !repo.status.upstream && repo.remotes.length > 1) {
                    // Which remote to publish to is asked in Source control.
                    actions.openGit();
                    useGit.getState().setPublishOpen(true);
                    return;
                  }
                  return runGitFromAnywhere(() => useGit.getState().push());
                })}
              >
                Git: Push
              </Item>
              <Item
                icon={<CloudDownload className="size-4" />}
                value="git fetch check remote for changes"
                onSelect={run(() => runGitFromAnywhere(() => useGit.getState().fetch()))}
              >
                Git: Fetch
              </Item>
            </>
          )}
          <Item icon={<GitBranch className="size-4" />} onSelect={run(() => actions.setCloneOpen(true))}>
            Clone repository…
          </Item>
          <Item icon={<FolderOpen className="size-4" />} onSelect={run(actions.openWorkspaceWithPicker)}>
            Open workspace…
          </Item>
          <Item icon={<FolderPlus className="size-4" />} onSelect={run(actions.createWorkspaceWithPicker)}>
            New workspace…
          </Item>
          {workspace && (
            <>
              <Item icon={<RefreshCw className="size-4" />} onSelect={run(actions.reloadWorkspace)} hint={shortcutLabel("Mod+R")}>
                Reload workspace from disk
              </Item>
              <Item icon={<X className="size-4" />} onSelect={run(actions.closeWorkspace)}>
                Close workspace
              </Item>
            </>
          )}
        </Command.Group>

        {recent.length > 0 && (
          <Command.Group heading="Recent workspaces" className={groupClass}>
            {recent.map((r) => (
              <Item
                key={r.path}
                value={`recent ${r.name} ${r.path}`}
                icon={<FileText className="size-4" />}
                onSelect={run(() => actions.openWorkspaceAt(r.path))}
                hint={r.path}
              >
                {r.name}
              </Item>
            ))}
          </Command.Group>
        )}

        <Command.Group heading="Preferences" className={groupClass}>
          <Item icon={<Settings className="size-4" />} onSelect={run(() => actions.setSettingsOpen(true))} hint={shortcutLabel("Mod+,")}>
            Open settings
          </Item>
          <Item icon={<Monitor className="size-4" />} onSelect={run(() => actions.setTheme("system"))}>
            Theme: System
          </Item>
          <Item icon={<Sun className="size-4" />} onSelect={run(() => actions.setTheme("light"))}>
            Theme: Light
          </Item>
          <Item icon={<Moon className="size-4" />} onSelect={run(() => actions.setTheme("dark"))}>
            Theme: Dark
          </Item>
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  );
}

const groupClass =
  "[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-muted";

function Item({
  children,
  icon,
  hint,
  value,
  onSelect,
}: {
  children: ReactNode;
  icon: ReactNode;
  hint?: string;
  value?: string;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex h-9 cursor-default items-center gap-2.5 rounded-md px-2.5 text-fg data-[selected=true]:bg-hover"
    >
      <span className="flex shrink-0 items-center text-muted">{icon}</span>
      {/* The label keeps its width; a long hint (such as a path) truncates instead. */}
      <span className="max-w-[60%] shrink-0 truncate">{children}</span>
      {hint && <span className="ml-auto min-w-0 truncate pl-4 text-xs text-muted">{hint}</span>}
    </Command.Item>
  );
}
