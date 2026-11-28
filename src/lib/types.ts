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
}

export interface SettingsPatch {
  theme?: Theme;
  panelLayout?: { groupId: string; layout: PanelLayout };
  selectedEnvironment?: { workspacePath: string; environmentPath: string | null };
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
  variables: Variable[];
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

export interface VariableInfo {
  name: string;
  /** Masked for secrets. */
  value: string;
  source: string;
  secret: boolean;
}

export interface InheritedHeader {
  key: string;
  value: string;
  source: string;
}

export interface RequestInspection {
  variables: VariableInfo[];
  inheritedHeaders: InheritedHeader[];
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

export interface MultipartField extends KeyValue {
  /** Omitted means "text". For files, `value` is a local path. */
  type?: "text" | "file";
}

export type Body =
  | { type: "none" }
  | { type: "json"; text: string }
  | { type: "text"; text: string }
  | { type: "xml"; text: string }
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

export interface RequestDoc {
  id: string | null;
  name: string;
  description: string;
  method: string;
  url: string;
  headers: KeyValue[];
  body: Body;
  variables: Variable[];
  settings: RequestSettings;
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
}

export type AppErrorKind =
  | "io"
  | "invalidJson"
  | "notADirectory"
  | "notAWorkspace"
  | "alreadyAWorkspace"
  | "unsupportedFormatVersion"
  | "invalidInput"
  | "unresolvedVariables"
  | "timeout"
  | "connection"
  | "tls"
  | "cancelled"
  | "responseTooLarge"
  | "http"
  | "notFound"
  | "unknown";

export interface AppError {
  kind: AppErrorKind;
  message: string;
}
