import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";
import type {
  AppError,
  CommitOutcome,
  ImportResult,
  OpenedSpec,
  GitCommit,
  GitIncoming,
  GitOverview,
  Auth,
  TokenStatus,
  ContainerDoc,
  EnvironmentDoc,
  EnvVariableSave,
  DataFile,
  RunOptions,
  RunSummary,
  SendOutcome,
  WsOpened,
  UpdateCheck,
  ItemChange,
  NewItemKind,
  OpenedWorkspace,
  RequestContext,
  RequestDoc,
  RequestInspection,
  SendRequest,
  Settings,
  SettingsPatch,
  StorageMode,
  Variable,
  Workspace,
  WorkspaceDoc,
} from "./types";
import type { CollectionPlan, ExportData, PlanEnvironment, TextFile } from "../interop/plan";

/** Normalizes anything thrown by `invoke` into an {@link AppError}. */
export function toAppError(err: unknown): AppError {
  if (err && typeof err === "object" && "kind" in err && "message" in err) {
    return err as AppError;
  }
  return { kind: "unknown", message: err instanceof Error ? err.message : String(err) };
}

export const ipc = {
  getSettings: () => invoke<Settings>("get_settings"),
  updateSettings: (patch: SettingsPatch) => invoke<Settings>("update_settings", { patch }),
  removeRecentWorkspace: (path: string) => invoke<Settings>("remove_recent_workspace", { path }),
  setWorkspaceTrust: (path: string, trusted: boolean) => invoke<Settings>("set_workspace_trust", { path, trusted }),
  openWorkspace: (path: string) => invoke<OpenedWorkspace>("open_workspace", { path }),
  initWorkspace: (path: string, name: string) =>
    invoke<OpenedWorkspace>("init_workspace", { path, name }),
  reloadWorkspace: (path: string) => invoke<Workspace>("reload_workspace", { path }),
  readWorkspaceSettings: (workspacePath: string) =>
    invoke<WorkspaceDoc>("read_workspace_settings", { workspacePath }),
  saveWorkspaceSettings: (workspacePath: string, doc: WorkspaceDoc) =>
    invoke<WorkspaceDoc>("save_workspace_settings", { workspacePath, doc }),

  createItem: (workspacePath: string, item: NewItemKind, parent: string | null, name: string) =>
    invoke<ItemChange>("create_item", { workspacePath, item, parent, name }),
  renameItem: (workspacePath: string, path: string, name: string) =>
    invoke<ItemChange>("rename_item", { workspacePath, path, name }),
  duplicateItem: (workspacePath: string, path: string) =>
    invoke<ItemChange>("duplicate_item", { workspacePath, path }),
  moveItem: (workspacePath: string, path: string, parent: string) =>
    invoke<ItemChange>("move_item", { workspacePath, path, parent }),
  reorderItem: (workspacePath: string, path: string, direction: "up" | "down") =>
    invoke<Workspace>("reorder_item", { workspacePath, path, direction }),
  deleteItem: (workspacePath: string, path: string) => invoke<Workspace>("delete_item", { workspacePath, path }),
  readContainer: (workspacePath: string, path: string) =>
    invoke<ContainerDoc>("read_container", { workspacePath, path }),
  saveContainer: (workspacePath: string, path: string, doc: ContainerDoc) =>
    invoke<ContainerDoc>("save_container", { workspacePath, path, doc }),

  readRequest: (workspacePath: string, path: string) =>
    invoke<RequestDoc>("read_request", { workspacePath, path }),
  saveRequest: (workspacePath: string, path: string, doc: RequestDoc) =>
    invoke<RequestDoc>("save_request", { workspacePath, path, doc }),

  secretStorageMode: () => invoke<StorageMode>("secret_storage_mode"),
  createEnvironment: (workspacePath: string, name: string) =>
    invoke<ItemChange>("create_environment", { workspacePath, name }),
  readEnvironment: (workspacePath: string, path: string) =>
    invoke<EnvironmentDoc>("read_environment", { workspacePath, path }),
  saveEnvironment: (workspacePath: string, path: string, name: string, variables: EnvVariableSave[]) =>
    invoke<EnvironmentDoc>("save_environment", { workspacePath, path, name, variables }),
  deleteEnvironment: (workspacePath: string, path: string) =>
    invoke<Workspace>("delete_environment", { workspacePath, path }),
  revealSecret: (workspacePath: string, path: string, name: string) =>
    invoke<string | null>("reveal_secret", { workspacePath, path, name }),

  inspectRequest: (workspacePath: string, context: RequestContext, variables: Variable[], auth: Auth) =>
    invoke<RequestInspection>("inspect_request", { workspacePath, context, variables, auth }),
  /** Gets a new OAuth token; for the authorization-code grant this opens the browser. */
  oauthGetToken: (workspacePath: string, context: RequestContext, variables: Variable[], auth: Auth) =>
    invoke<TokenStatus>("oauth_get_token", { workspacePath, context, variables, auth }),
  oauthCancel: () => invoke<boolean>("oauth_cancel"),
  oauthClearToken: (workspacePath: string, context: RequestContext, variables: Variable[], auth: Auth) =>
    invoke<void>("oauth_clear_token", { workspacePath, context, variables, auth }),
  addEnvironmentSecret: (workspacePath: string, path: string, name: string, value: string) =>
    invoke<EnvironmentDoc>("add_environment_secret", { workspacePath, path, name, value }),
  sendRequest: (workspacePath: string, context: RequestContext, request: SendRequest) =>
    invoke<SendOutcome>("send_request", { workspacePath, context, request }),
  clearRuntimeVariables: (workspacePath: string) => invoke<void>("clear_runtime_variables", { workspacePath }),
  ws: {
    connect: (workspacePath: string, context: RequestContext, request: SendRequest) =>
      invoke<WsOpened>("ws_connect", { workspacePath, context, request }),
    send: (connectionId: string, text: string) => invoke<void>("ws_send", { connectionId, text }),
    close: (connectionId: string) => invoke<boolean>("ws_close", { connectionId }),
  },
  runner: {
    /** Shows a native file dialog in Rust; null if cancelled. */
    openDataFile: () => invoke<DataFile | null>("runner_open_data_file"),
    run: (workspacePath: string, runId: string, options: RunOptions) =>
      invoke<RunSummary>("run_collection", { workspacePath, runId, options }),
    cancel: (runId: string) => invoke<boolean>("cancel_run", { runId }),
  },
  /** Shows a native save dialog; resolves to the saved path or null if cancelled. */
  saveTextFile: (title: string, fileName: string, filterName: string, extension: string, contents: string) =>
    invoke<string | null>("save_text_file", { title, fileName, filterName, extension, contents }),
  cancelRequest: (requestId: string) => invoke<boolean>("cancel_request", { requestId }),
  openapi: {
    /** Shows a native file dialog in Rust; null if cancelled. */
    openFile: () => invoke<OpenedSpec | null>("openapi_open_file"),
    readRef: (token: string, path: string) => invoke<string>("openapi_read_ref", { token, path }),
    fetch: (url: string) => invoke<string>("openapi_fetch", { url }),
    syncInfo: (workspacePath: string, collectionPath: string) =>
      invoke<{
        name: string;
        openapi: Record<string, unknown> | null;
        specCopy: string | null;
        requests: { path: string; name: string; folder: string | null; openapi: Record<string, unknown> | null }[];
      }>("openapi_sync_info", { workspacePath, collectionPath }),
    syncApply: (workspacePath: string, collectionPath: string, apply: unknown) =>
      invoke<Workspace>("openapi_sync_apply", { workspacePath, collectionPath, apply }),
    import: (workspacePath: string, plan: unknown) =>
      invoke<{ result: ImportResult; workspace: Workspace }>("import_collection", { workspacePath, plan }),
  },
  interop: {
    importCollection: (workspacePath: string, plan: CollectionPlan) =>
      invoke<{ result: ImportResult; workspace: Workspace }>("import_collection", { workspacePath, plan }),
    importEnvironments: (workspacePath: string, environments: PlanEnvironment[]) =>
      invoke<{ paths: string[]; workspace: Workspace }>("import_environments", { workspacePath, environments }),
    /** Native file dialog in Rust; null if cancelled. */
    openFile: (title: string, filterName: string, extensions: string[]) =>
      invoke<{ fileName: string; path: string; text: string } | null>("import_open_file", { title, filterName, extensions }),
    /** Native folder dialog in Rust; null if cancelled. */
    openBrunoFolder: () => invoke<{ folderName: string; path: string; files: TextFile[] } | null>("import_open_bruno_folder"),
    exportData: (workspacePath: string, containerPath: string, includeEnvironments: boolean) =>
      invoke<ExportData>("export_data", { workspacePath, containerPath, includeEnvironments }),
    /** Asks for a parent folder and writes the files into a new folder; null if cancelled. */
    exportFolder: (title: string, folderName: string, files: TextFile[]) =>
      invoke<string | null>("export_folder", { title, folderName, files }),
  },
  git: {
    overview: (workspacePath: string, allFiles: boolean) => invoke<GitOverview>("git_overview", { workspacePath, allFiles }),
    init: (workspacePath: string) => invoke<void>("git_init", { workspacePath }),
    diff: (workspacePath: string, path: string, staged: boolean, untracked: boolean) =>
      invoke<string>("git_diff", { workspacePath, path, staged, untracked }),
    stage: (workspacePath: string, paths: string[]) => invoke<void>("git_stage", { workspacePath, paths }),
    unstage: (workspacePath: string, paths: string[]) => invoke<void>("git_unstage", { workspacePath, paths }),
    discard: (workspacePath: string, tracked: string[], untracked: string[]) =>
      invoke<void>("git_discard", { workspacePath, tracked, untracked }),
    /** With `amend`, replaces the last commit (its changes plus anything staged). */
    commit: (workspacePath: string, message: string, confirmed: boolean, amend = false) =>
      invoke<CommitOutcome>("git_commit", { workspacePath, message, confirmed, amend }),
    log: (workspacePath: string, allFiles: boolean, skip = 0, limit = 50) =>
      invoke<GitCommit[]>("git_log", { workspacePath, allFiles, skip, limit }),
    lastCommitMessage: (workspacePath: string) => invoke<string>("git_last_commit_message", { workspacePath }),
    /** One commit's details, file summary and patch. */
    show: (workspacePath: string, hash: string) => invoke<string>("git_show", { workspacePath, hash }),
    /** With `track` ("origin/x"), creates local branch `name` tracking it. */
    switchBranch: (workspacePath: string, name: string, create: boolean, track: string | null = null) =>
      invoke<void>("git_switch", { workspacePath, name, create, track }),
    deleteBranch: (workspacePath: string, name: string, force: boolean) =>
      invoke<void>("git_delete_branch", { workspacePath, name, force }),
    renameBranch: (workspacePath: string, oldName: string, newName: string) =>
      invoke<void>("git_rename_branch", { workspacePath, old: oldName, new: newName }),
    deleteRemoteBranch: (workspacePath: string, remote: string, name: string) =>
      invoke<void>("git_delete_remote_branch", { workspacePath, remote, name }),
    /** Returns true if the merge stopped with conflicts. */
    mergeBranch: (workspacePath: string, name: string) => invoke<boolean>("git_merge_branch", { workspacePath, name }),
    /** Returns false if there was nothing to stash. */
    stashPush: (workspacePath: string, message: string) => invoke<boolean>("git_stash_push", { workspacePath, message }),
    /** Returns true if applying stopped with conflicts (the stash is then kept). */
    stashApply: (workspacePath: string, index: number, pop: boolean) =>
      invoke<boolean>("git_stash_apply", { workspacePath, index, pop }),
    stashDrop: (workspacePath: string, index: number) => invoke<void>("git_stash_drop", { workspacePath, index }),
    /** Resolves a conflicted file by keeping one side whole ("ours" is the current branch). */
    resolveConflict: (workspacePath: string, path: string, side: "ours" | "theirs") =>
      invoke<void>("git_resolve_conflict", { workspacePath, path, side }),
    /** Stages a conflicted file; refused while it has conflict markers or invalid JSON. */
    markResolved: (workspacePath: string, path: string) => invoke<void>("git_mark_resolved", { workspacePath, path }),
    /** Opens a repository file in the system's default app for its type. */
    openFile: (workspacePath: string, path: string) => invoke<void>("git_open_file", { workspacePath, path }),
    setSshPassphrase: (keyPath: string, passphrase: string) =>
      invoke<Settings>("git_set_ssh_passphrase", { keyPath, passphrase }),
    removeSshPassphrase: (keyPath: string) => invoke<Settings>("git_remove_ssh_passphrase", { keyPath }),
    /** A `background` fetch never opens a credential sign-in window. */
    fetch: (workspacePath: string, background = false) => invoke<void>("git_fetch", { workspacePath, background }),
    /** What a pull would bring in, from the last fetch (nothing is downloaded). */
    incoming: (workspacePath: string) => invoke<GitIncoming>("git_incoming", { workspacePath }),
    pull: (workspacePath: string) => invoke<void>("git_pull", { workspacePath }),
    /** Pushes to the upstream; a branch without one is published to `remote` (or the default remote). */
    push: (workspacePath: string, remote: string | null = null) => invoke<void>("git_push", { workspacePath, remote }),
    addRemote: (workspacePath: string, name: string, url: string) =>
      invoke<void>("git_add_remote", { workspacePath, name, url }),
    updateRemote: (workspacePath: string, name: string, newName: string | null, url: string | null) =>
      invoke<void>("git_update_remote", { workspacePath, name, newName, url }),
    removeRemote: (workspacePath: string, name: string) => invoke<void>("git_remove_remote", { workspacePath, name }),
    setUpstream: (workspacePath: string, upstream: string) => invoke<void>("git_set_upstream", { workspacePath, upstream }),
    mergeUpstream: (workspacePath: string) => invoke<boolean>("git_merge_upstream", { workspacePath }),
    abortMerge: (workspacePath: string) => invoke<void>("git_abort_merge", { workspacePath }),
    cancel: () => invoke<boolean>("git_cancel"),
    clone: (url: string, parent: string, name: string) => invoke<string>("git_clone", { url, parent, name }),
    setIdentity: (name: string, email: string) => invoke<void>("git_set_identity", { name, email }),
    setToken: (host: string, username: string, token: string) =>
      invoke<Settings>("git_set_token", { host, username, token }),
    removeToken: (host: string) => invoke<Settings>("git_remove_token", { host }),
  },
  updates: {
    check: () => invoke<UpdateCheck>("check_for_update"),
    /** Downloads, installs and restarts; progress arrives as `update-progress` events. */
    install: () => invoke<void>("install_update"),
  },
  crashReports: {
    info: () => invoke<{ count: number; dir: string }>("crash_reports_info"),
    open: () => invoke<void>("open_crash_reports"),
  },
  /** Opens the project's new-issue page in the default browser. */
  openIssueTracker: () => invoke<void>("open_issue_tracker"),
  /** Shows a native save dialog; resolves to the saved path or null if cancelled. */
  saveResponseBody: (responseId: string) =>
    invoke<string | null>("save_response_body", { responseId }),
};

/** Shows the native folder picker. Resolves to `null` if cancelled. */
export async function pickFolder(title: string): Promise<string | null> {
  const selected = await open({ directory: true, multiple: false, title });
  return typeof selected === "string" ? selected : null;
}

/** Shows the native file picker. Resolves to `null` if cancelled. */
export async function pickFile(title: string): Promise<string | null> {
  const selected = await open({ directory: false, multiple: false, title });
  return typeof selected === "string" ? selected : null;
}

/** Native yes/no confirmation. */
export function confirmDialog(message: string, title: string, okLabel: string): Promise<boolean> {
  return ask(message, { title, kind: "warning", okLabel, cancelLabel: "Cancel" });
}

export function newId(): string {
  return crypto.randomUUID();
}
