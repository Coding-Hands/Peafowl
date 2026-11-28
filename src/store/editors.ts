import { create } from "zustand";
import { ipc, newId, toAppError } from "../lib/ipc";
import { emptyRequest, sameDoc } from "../lib/http";
import type { AppError, HttpResponse, RequestDoc } from "../lib/types";

/** Editing state for one request tab. */
export interface Editor {
  /** Workspace-relative file path, or null for an unsaved scratch request. */
  filePath: string | null;
  status: "loading" | "ready" | "error";
  loadError: AppError | null;
  /** Last loaded or saved version; the baseline for "unsaved changes". */
  saved: RequestDoc;
  draft: RequestDoc;
  saving: boolean;
  saveError: AppError | null;
  /** ID of the request currently in flight. */
  inflight: string | null;
  response: HttpResponse | null;
  responseError: AppError | null;
}

interface EditorsState {
  editors: Record<string, Editor>;

  openFile: (key: string, workspacePath: string, filePath: string) => Promise<void>;
  openScratch: (key: string) => void;
  update: (key: string, recipe: (draft: RequestDoc) => RequestDoc) => void;
  save: (key: string, workspacePath: string) => Promise<boolean>;
  send: (key: string) => Promise<void>;
  cancel: (key: string) => void;
  remove: (key: string) => void;
  reset: () => void;
}

export function isDirty(editor: Editor | undefined): boolean {
  return !!editor && editor.status === "ready" && !sameDoc(editor.saved, editor.draft);
}

export function dirtyKeys(editors: Record<string, Editor>): string[] {
  return Object.keys(editors).filter((k) => isDirty(editors[k]));
}

const blankEditor = (filePath: string | null): Editor => ({
  filePath,
  status: "loading",
  loadError: null,
  saved: emptyRequest(),
  draft: emptyRequest(),
  saving: false,
  saveError: null,
  inflight: null,
  response: null,
  responseError: null,
});

export const useEditors = create<EditorsState>((set, get) => {
  const patch = (key: string, change: Partial<Editor>) =>
    set((s) => (s.editors[key] ? { editors: { ...s.editors, [key]: { ...s.editors[key], ...change } } } : {}));

  return {
    editors: {},

    openFile: async (key, workspacePath, filePath) => {
      const existing = get().editors[key];
      if (existing && existing.status !== "error") return;
      set((s) => ({ editors: { ...s.editors, [key]: blankEditor(filePath) } }));
      try {
        const doc = await ipc.readRequest(workspacePath, filePath);
        patch(key, { status: "ready", saved: doc, draft: doc });
      } catch (err) {
        patch(key, { status: "error", loadError: toAppError(err) });
      }
    },

    openScratch: (key) =>
      set((s) => ({ editors: { ...s.editors, [key]: { ...blankEditor(null), status: "ready" } } })),

    update: (key, recipe) => {
      const editor = get().editors[key];
      if (editor?.status === "ready") patch(key, { draft: recipe(editor.draft), saveError: null });
    },

    save: async (key, workspacePath) => {
      const editor = get().editors[key];
      if (!editor || editor.status !== "ready" || !editor.filePath || editor.saving) return false;
      const submitted = editor.draft;
      patch(key, { saving: true, saveError: null });
      try {
        const saved = await ipc.saveRequest(workspacePath, editor.filePath, submitted);
        const current = get().editors[key];
        if (!current) return true;
        // If the user kept typing during the save, keep their newer draft.
        patch(key, { saving: false, saved, draft: sameDoc(current.draft, submitted) ? saved : current.draft });
        return true;
      } catch (err) {
        patch(key, { saving: false, saveError: toAppError(err) });
        return false;
      }
    },

    send: async (key) => {
      const editor = get().editors[key];
      if (!editor || editor.status !== "ready" || editor.inflight) return;
      const requestId = newId();
      const { method, url, headers, body, settings } = editor.draft;
      patch(key, { inflight: requestId, responseError: null });
      try {
        const response = await ipc.sendRequest({ requestId, method, url, headers, body, settings });
        if (get().editors[key]?.inflight === requestId) patch(key, { inflight: null, response });
      } catch (err) {
        // Ignore results of requests that were cancelled or superseded.
        if (get().editors[key]?.inflight === requestId) {
          patch(key, { inflight: null, response: null, responseError: toAppError(err) });
        }
      }
    },

    cancel: (key) => {
      const requestId = get().editors[key]?.inflight;
      if (!requestId) return;
      patch(key, { inflight: null, responseError: { kind: "cancelled", message: "Request cancelled." } });
      void ipc.cancelRequest(requestId).catch(() => {});
    },

    remove: (key) => {
      get().cancel(key);
      set((s) => {
        const { [key]: _removed, ...rest } = s.editors;
        return { editors: rest };
      });
    },

    reset: () => {
      for (const key of Object.keys(get().editors)) get().cancel(key);
      set({ editors: {} });
    },
  };
});
