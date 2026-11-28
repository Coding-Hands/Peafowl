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
}

export interface SettingsPatch {
  theme?: Theme;
  panelLayout?: { groupId: string; layout: PanelLayout };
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
  warnings: WorkspaceWarning[];
}

export interface OpenedWorkspace {
  workspace: Workspace;
  settings: Settings;
}

export type AppErrorKind =
  | "io"
  | "invalidJson"
  | "notADirectory"
  | "notAWorkspace"
  | "alreadyAWorkspace"
  | "unsupportedFormatVersion"
  | "invalidInput"
  | "unknown";

export interface AppError {
  kind: AppErrorKind;
  message: string;
}
