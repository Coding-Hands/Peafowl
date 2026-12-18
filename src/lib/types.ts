// Mirrors the Rust IPC types in src-tauri/src (serde camelCase).

export type Theme = "system" | "light" | "dark";

export interface RecentWorkspace {
  path: string;
  name: string;
  /** Unix time in milliseconds. */
  openedAt: number;
}

/** Panel sizes (percentages) keyed by panel ID. */
export type PanelLayout = Record<string, number>;

export interface Settings {
  theme: Theme;
  recentWorkspaces: RecentWorkspace[];
  panelLayouts: Record<string, PanelLayout>;
  /** Selected environment path per workspace path (local only). */
  selectedEnvironments: Record<string, string>;
  /** HTTPS Git hosts with an app-stored access token. */
  gitHosts: GitHost[];
  /** SSH key files with an app-stored passphrase. */
  sshKeys: string[];
  /** Workspaces whose scripts may run. */
  trustedWorkspaces: string[];
  /** Don't check for updates at startup. */
  skipUpdateChecks: boolean;
  /** Don't fetch from Git remotes in the background. */
  skipGitAutoFetch: boolean;
  /** After a background fetch, fast-forward when nothing can be lost. */
  gitAutoPull: boolean;
}

export type UpdateCheck =
  | { status: "unavailable"; reason: string }
  | { status: "upToDate"; currentVersion: string }
  | { status: "available"; currentVersion: string; version: string; notes: string | null; date: string | null };

export interface GitHost {
  host: string;
  username: string;
}

// --- Git (src-tauri/src/git.rs, git_commands.rs) -------------------------------------

export interface FileChange {
  /** Repository-relative. */
  path: string;
  origPath: string | null;
  /** Staged status: ".", "M", "A", "D", "R", "C", "T", "U". */
  index: string;
  /** Unstaged status ("?" for untracked). */
  worktree: string;
  untracked: boolean;
  conflicted: boolean;
}

export interface GitStatus {
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  merging: boolean;
  files: FileChange[];
}

export interface GitBranches {
  current: string | null;
  local: GitBranch[];
  remote: string[];
}

export interface GitBranch {
  name: string;
  upstream: string | null;
  /** Commits not yet on the upstream / on the upstream but not here. */
  ahead: number;
  behind: number;
  /** The upstream branch was deleted on the remote. */
  gone: boolean;
}

export interface GitStash {
  /** N in stash@{N}. */
  index: number;
  message: string;
  date: string;
}

export interface RepoInfo {
  root: string;
  workspacePrefix: string;
  status: GitStatus;
  otherStaged: number;
  branches: GitBranches;
  identity: { name: string; email: string };
  /** URL of the default remote (the upstream's, else origin, else the first). */
  remoteUrl: string | null;
  remotes: GitRemote[];
  stashes: GitStash[];
}

export interface GitRemote {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitOverview {
  version: string | null;
  versionOk: boolean;
  repo: RepoInfo | null;
}

export interface GitCommit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
}

/** What a pull would bring in (from the last fetch). */
export interface GitIncoming {
  /** Newest first, at most 50. */
  commits: GitCommit[];
  /** Repository-relative paths the commits change. */
  files: string[];
}

export interface SecretFinding {
  path: string;
  line: number | null;
  rule: string;
  excerpt: string;
}

export type CommitOutcome =
  | { outcome: "committed"; short: string }
  | { outcome: "needsConfirmation"; findings: SecretFinding[] };

export interface SettingsPatch {
  theme?: Theme;
  panelLayout?: { groupId: string; layout: PanelLayout };
  selectedEnvironment?: { workspacePath: string; environmentPath: string | null };
  skipUpdateChecks?: boolean;
  skipGitAutoFetch?: boolean;
  gitAutoPull?: boolean;
}

export type NodeKind = "collection" | "folder" | "request";

export interface TreeNode {
  kind: NodeKind;
  id: string | null;
  name: string;
  /** Workspace-relative path with `/` separators; unique within a workspace. */
  path: string;
  order: number | null;
  method: string | null;
  url: string | null;
  children: TreeNode[];
  /** A request's saved examples, in file order (empty for containers). */
  examples: ExampleSummary[];
}

/** What the tree shows for a request's example. */
export interface ExampleSummary {
  name: string;
  /** The saved response's status, if it has one. */
  status: number | null;
}

export interface WorkspaceWarning {
  path: string;
  message: string;
}

export interface Workspace {
  id: string | null;
  name: string;
  description: string | null;
  path: string;
  collections: TreeNode[];
  environments: EnvSummary[];
  warnings: WorkspaceWarning[];
}

export interface EnvSummary {
  id: string | null;
  name: string;
  /** Workspace-relative path, e.g. "environments/Dev.json". */
  path: string;
}

/** Result of creating, renaming or moving an item. */
export interface ItemChange {
  path: string;
  workspace: Workspace;
}

export type NewItemKind = "collection" | "folder" | "request";

// --- Variables, collections and folders ------------------------------------------

export interface Variable {
  name: string;
  value: string;
  /** Omitted means enabled. */
  enabled?: boolean;
}

export interface ContainerDoc {
  id: string | null;
  name: string;
  description: string;
  headers: KeyValue[];
  auth: Auth;
  variables: Variable[];
}

// --- Authentication (src-tauri/src/auth.rs, oauth.rs) ---------------------------------

export interface OAuth2Config {
  grantType: "authorizationCode" | "clientCredentials";
  authUrl?: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  audience?: string;
  usePkce: boolean;
  /** Empty: a loopback address with a free port is chosen automatically. */
  redirectUri?: string;
  clientAuth?: "body" | "basic";
  /** Empty means "Bearer"; "-" sends the raw token. */
  tokenPrefix?: string;
}

export type Auth =
  | { type: "inherit" }
  | { type: "none" }
  | { type: "basic"; username: string; password: string }
  | { type: "bearer"; token: string; prefix?: string }
  | { type: "apiKey"; key: string; value: string; in: "header" | "query" }
  | ({ type: "oauth2" } & OAuth2Config);

export type AuthType = Auth["type"];

export interface EffectiveAuth {
  auth: Auth;
  /** "Request", "Collection: Orders", "Folder: Admin" or "Default". */
  source: string;
}

export interface TokenStatus {
  hasToken: boolean;
  /** Unix seconds. */
  expiresAt: number | null;
  expired: boolean;
  refreshable: boolean;
  scope: string | null;
}

export interface AuthInspection {
  effective: EffectiveAuth;
  token: TokenStatus | null;
  problem: string | null;
}

export interface WorkspaceDoc {
  id: string | null;
  name: string;
  description: string;
  variables: Variable[];
}

// --- Environments (src-tauri/src/env.rs) -----------------------------------------

export type StorageMode = "os" | "session";

export interface EnvVariableView {
  name: string;
  value: string;
  localValue: string | null;
  secret: boolean;
  enabled: boolean;
  hasSecretValue: boolean;
  secretInFile: boolean;
}

export interface EnvironmentDoc {
  id: string | null;
  name: string;
  path: string;
  variables: EnvVariableView[];
  storage: StorageMode;
}

export type SecretUpdate = { action: "keep" } | { action: "set"; value: string } | { action: "clear" };

export interface EnvVariableSave {
  name: string;
  originalName: string | null;
  value: string;
  localValue: string | null;
  secret: boolean;
  enabled: boolean;
  secretValue: SecretUpdate;
}

// --- Request context (src-tauri/src/context.rs) ------------------------------------

export interface RequestContext {
  requestPath: string | null;
  environmentPath: string | null;
}

/** The scope a variable's effective value comes from (paths are workspace-relative). */
export type VarOwner =
  | { kind: "workspace" }
  | { kind: "collection"; path: string }
  | { kind: "folder"; path: string }
  | { kind: "environment"; path: string }
  | { kind: "request" }
  | { kind: "data" }
  | { kind: "runtime" };

export interface VariableInfo {
  name: string;
  /** Masked for secrets. */
  value: string;
  source: string;
  secret: boolean;
  owner: VarOwner;
}

export interface InheritedHeader {
  key: string;
  value: string;
  source: string;
}

export interface RequestInspection {
  variables: VariableInfo[];
  inheritedHeaders: InheritedHeader[];
  auth: AuthInspection;
}

export interface OpenedWorkspace {
  workspace: Workspace;
  settings: Settings;
}

// --- Requests (src-tauri/src/request_doc.rs) ---------------------------------

export interface KeyValue {
  key: string;
  value: string;
  /** Omitted means enabled. */
  enabled?: boolean;
}

/** A query parameter that is switched off: kept with the request, never sent. */
export interface DisabledParam {
  key: string;
  value: string;
  /** Position among all of the request's parameters, enabled ones included. */
  index: number;
}

export interface MultipartField extends KeyValue {
  /** Omitted means "text". For files, `value` is a local path. */
  type?: "text" | "file";
}

export type Body =
  | { type: "none" }
  | { type: "json"; text: string }
  | { type: "text"; text: string }
  | { type: "xml"; text: string }
  /** Sent as JSON { query, variables }; `variables` is JSON text (may be empty). */
  | { type: "graphql"; query: string; variables: string }
  | { type: "formUrlEncoded"; fields: KeyValue[] }
  | { type: "multipart"; fields: MultipartField[] }
  | { type: "binary"; file: string | null };

export type BodyType = Body["type"];

export interface RequestSettings {
  /** 0 disables the timeout; omitted uses the default (30 s). */
  timeoutMs?: number;
  followRedirects?: boolean;
  verifyTls?: boolean;
}

/** What a request opens. */
export type Protocol = "http" | "websocket";

export interface RequestDoc {
  id: string | null;
  name: string;
  description: string;
  protocol: Protocol;
  method: string;
  /** Has only the query parameters that are sent. */
  url: string;
  disabledParams: DisabledParam[];
  headers: KeyValue[];
  body: Body;
  /** Saved examples: a request snapshot and optionally its response. */
  examples: RequestExample[];
  auth: Auth;
  variables: Variable[];
  scripts: Scripts;
  settings: RequestSettings;
}

/** Pre-request and post-response scripts (JavaScript). */
export interface Scripts {
  preRequest: string;
  postResponse: string;
}

/**
 * A saved example of a request: what was sent and, optionally, the response
 * that came back. Examples imported from OpenAPI may hold only a body; a
 * missing method, URL or headers means the request's own.
 */
export interface RequestExample {
  name: string;
  summary: string;
  method?: string | null;
  url?: string | null;
  headers?: KeyValue[] | null;
  body: Body;
  response?: ExampleResponse | null;
}

export interface ExampleResponse {
  status: number;
  statusText: string;
  headers: KeyValue[];
  body: Body;
}

// --- OpenAPI import (src-tauri/src/openapi.rs) ---------------------------------------

export interface OpenedSpec {
  token: string;
  fileName: string;
  path: string;
  text: string;
}

export interface ImportResult {
  collectionPath: string;
  environmentPaths: string[];
  specPath: string | null;
  requests: number;
}

// --- HTTP (src-tauri/src/http.rs) --------------------------------------------

export interface SendRequest {
  requestId: string;
  method: string;
  url: string;
  headers: KeyValue[];
  body: Body;
  settings: RequestSettings;
  variables: Variable[];
  auth: Auth;
  scripts: Scripts;
  /** For scripts (`req.name`). */
  name: string;
}

export interface ResponseHeader {
  name: string;
  value: string;
}

export type ResponseBody =
  | { kind: "empty" }
  | { kind: "text"; text: string }
  | { kind: "binary" }
  | { kind: "tooLarge" };

export interface HttpResponse {
  responseId: string;
  status: number;
  statusText: string;
  httpVersion: string;
  headers: ResponseHeader[];
  contentType: string | null;
  body: ResponseBody;
  size: number;
  timing: { ttfbMs: number; totalMs: number };
  url: string;
  redirected: boolean;
  requestUrl: string;
  /** An event stream received incrementally (possibly stopped). */
  streamed: boolean;
}

// --- WebSocket (src-tauri/src/ws.rs) ------------------------------------------------

export interface WsEvent {
  connectionId: string;
  kind: "message" | "sent" | "closed" | "error";
  text: string | null;
  /** Size of a binary message. */
  binary: number | null;
  truncated: boolean;
  code: number | null;
  reason: string | null;
  /** Unix time in ms. */
  at: number;
}

export interface WsOpened {
  connectionId: string;
  url: string;
  protocol: string | null;
  headers: ResponseHeader[];
}

// --- Scripts and the runner (src-tauri/src/scripting, exec.rs, runner.rs) -----------

export interface TestResult {
  name: string;
  passed: boolean;
  error: string | null;
}

export interface LogLine {
  level: "log" | "info" | "warn" | "error" | "debug";
  text: string;
}

export interface ScriptOutcome {
  tests: TestResult[];
  logs: LogLine[];
  /** Runtime variable changes; null means unset. */
  vars: Record<string, string | null>;
  error: string | null;
  durationMs: number;
}

/** Result of Send: a response, or the error that prevented one, plus script results. */
export interface SendOutcome {
  response: HttpResponse | null;
  error: AppError | null;
  preScript: ScriptOutcome | null;
  postScript: ScriptOutcome | null;
  /** The request has scripts but the workspace isn't trusted. */
  scriptsSkipped: boolean;
}

export type DataRow = Record<string, string>;

export interface DataFile {
  fileName: string;
  columns: string[];
  rows: DataRow[];
}

export interface RunOptions {
  containerPath: string;
  environmentPath: string | null;
  iterations: number;
  delayMs: number;
  stopOnFailure: boolean;
  data: DataRow[];
}

export interface RunItemResult {
  iteration: number;
  index: number;
  path: string;
  name: string;
  method: string;
  url: string;
  status: number | null;
  statusText: string | null;
  timeMs: number | null;
  size: number | null;
  error: string | null;
  preScript: ScriptOutcome | null;
  postScript: ScriptOutcome | null;
  scriptsSkipped: boolean;
  passed: boolean;
}

export interface RunSummary {
  runId: string;
  containerPath: string;
  iterations: number;
  requests: string[];
  results: RunItemResult[];
  cancelled: boolean;
  stoppedOnFailure: boolean;
  startedAt: number;
  durationMs: number;
  scriptsTrusted: boolean;
}

export type RunEvent =
  | { type: "started"; runId: string; iterations: number; requests: string[] }
  | { type: "result"; runId: string; result: RunItemResult };

export type AppErrorKind =
  | "io"
  | "invalidJson"
  | "notADirectory"
  | "notAWorkspace"
  | "alreadyAWorkspace"
  | "unsupportedFormatVersion"
  | "invalidInput"
  | "script"
  | "unresolvedVariables"
  | "timeout"
  | "connection"
  | "tls"
  | "cancelled"
  | "responseTooLarge"
  | "http"
  | "notFound"
  | "auth"
  | "git"
  | "gitMissing"
  | "gitDiverged"
  | "gitIdentityMissing"
  | "gitNotMerged"
  | "gitLocalChanges"
  | "unknown";

export interface AppError {
  kind: AppErrorKind;
  message: string;
}
