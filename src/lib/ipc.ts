import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  AppError,
  OpenedWorkspace,
  Settings,
  SettingsPatch,
  Workspace,
} from "./types";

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
  openWorkspace: (path: string) => invoke<OpenedWorkspace>("open_workspace", { path }),
  initWorkspace: (path: string, name: string) =>
    invoke<OpenedWorkspace>("init_workspace", { path, name }),
  reloadWorkspace: (path: string) => invoke<Workspace>("reload_workspace", { path }),
};

/** Shows the native folder picker. Resolves to `null` if cancelled. */
export async function pickFolder(title: string): Promise<string | null> {
  const selected = await open({ directory: true, multiple: false, title });
  return typeof selected === "string" ? selected : null;
}
