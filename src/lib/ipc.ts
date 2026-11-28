import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";
import type {
  AppError,
  HttpResponse,
  OpenedWorkspace,
  RequestDoc,
  SendRequest,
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

  readRequest: (workspacePath: string, path: string) =>
    invoke<RequestDoc>("read_request", { workspacePath, path }),
  saveRequest: (workspacePath: string, path: string, doc: RequestDoc) =>
    invoke<RequestDoc>("save_request", { workspacePath, path, doc }),
  sendRequest: (request: SendRequest) => invoke<HttpResponse>("send_request", { request }),
  cancelRequest: (requestId: string) => invoke<boolean>("cancel_request", { requestId }),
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
