import { create } from "zustand";
import { ipc, newId, toAppError } from "../lib/ipc";
import { emptyRequest, remapPath, sameDoc } from "../lib/http";
import type { AppError, HttpResponse, RequestContext, RequestDoc, RequestInspection, ScriptOutcome } from "../lib/types";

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
  /** Script results from the last send. */
  preScript: ScriptOutcome | null;
  postScript: ScriptOutcome | null;
  /** The last send skipped scripts because the workspace isn't trusted. */
  scriptsSkipped: boolean;
  /** Shown after a cURL command was pasted in: what couldn't be imported. */
  importNotes: string[] | null;
  /** Variables in scope and inherited headers, for display. */
  inspection: RequestInspection | null;
}

/** Where a request is sent from: the workspace and selected environment. */
export interface SendContext {
  workspacePath: string;
  environmentPath: string | null;
}

interface EditorsState {
  editors: Record<string, Editor>;

  openFile: (key: string, workspacePath: string, filePath: string) => Promise<void>;
  openScratch: (key: string) => void;
  update: (key: string, recipe: (draft: RequestDoc) => RequestDoc) => void;
  save: (key: string, workspacePath: string) => Promise<boolean>;
  send: (key: string, ctx: SendContext) => Promise<void>;
  inspect: (key: string, ctx: SendContext) => Promise<void>;
  cancel: (key: string) => void;
  remove: (key: string) => void;
  /** Re-keys editors after a file or folder was renamed or moved. */
  remap: (from: string, to: string) => void;
  /** Replaces the request's method, URL, headers, body, auth and settings (cURL import). */
  applyImported: (key: string, request: Pick<RequestDoc, "method" | "url" | "headers" | "body" | "auth" | "settings">, notes: string[]) => void;
  dismissImportNotes: (key: string) => void;
  /** Applies a rename done elsewhere (the tree) without losing other edits. */
  setName: (key: string, name: string) => void;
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
  preScript: null,
  postScript: null,
  scriptsSkipped: false,
  importNotes: null,
  inspection: null,
});

const contextFor = (editor: Editor, ctx: SendContext): RequestContext => ({
  requestPath: editor.filePath,
  environmentPath: ctx.environmentPath,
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

    send: async (key, ctx) => {
      const editor = get().editors[key];
      if (!editor || editor.status !== "ready" || editor.inflight) return;
      const requestId = newId();
      const { name, method, url, headers, body, settings, variables, auth, scripts } = editor.draft;
      patch(key, { inflight: requestId, responseError: null, importNotes: null });
      try {
        const out = await ipc.sendRequest(ctx.workspacePath, contextFor(editor, ctx), {
          requestId,
          name,
          method,
          url,
          headers,
          body,
          settings,
          variables,
          auth,
          scripts,
        });
        // Ignore results of requests that were cancelled or superseded.
        if (get().editors[key]?.inflight === requestId) {
          patch(key, {
            inflight: null,
            response: out.response,
            responseError: out.error,
            preScript: out.preScript,
            postScript: out.postScript,
            scriptsSkipped: out.scriptsSkipped,
          });
        }
      } catch (err) {
        if (get().editors[key]?.inflight === requestId) {
          patch(key, { inflight: null, response: null, responseError: toAppError(err), preScript: null, postScript: null });
        }
      }
      // Sending can fetch or refresh an OAuth token; show its new state.
      void get().inspect(key, ctx);
    },

    inspect: async (key, ctx) => {
      const editor = get().editors[key];
      if (!editor || editor.status !== "ready") return;
      try {
        const inspection = await ipc.inspectRequest(
          ctx.workspacePath,
          contextFor(editor, ctx),
          editor.draft.variables,
          editor.draft.auth,
        );
        patch(key, { inspection });
      } catch {
        // Display-only: a broken folder file etc. surfaces when sending.
        patch(key, { inspection: null });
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

    remap: (from, to) =>
      set((s) => {
        const editors: Record<string, Editor> = {};
        for (const [key, editor] of Object.entries(s.editors)) {
          const filePath = editor.filePath ? remapPath(editor.filePath, from, to) : null;
          editors[remapPath(key, from, to)] = filePath === editor.filePath ? editor : { ...editor, filePath };
        }
        return { editors };
      }),

    applyImported: (key, r, notes) => {
      const editor = get().editors[key];
      if (editor?.status !== "ready") return;
      patch(key, {
        draft: { ...editor.draft, method: r.method, url: r.url, headers: r.headers, body: r.body, auth: r.auth, settings: r.settings },
        importNotes: notes,
        saveError: null,
      });
    },

    dismissImportNotes: (key) => patch(key, { importNotes: null }),

    setName: (key, name) => {
      const editor = get().editors[key];
      if (editor?.status !== "ready") return;
      const draftName = editor.draft.name === editor.saved.name ? name : editor.draft.name;
      patch(key, { saved: { ...editor.saved, name }, draft: { ...editor.draft, name: draftName } });
    },

    reset: () => {
      for (const key of Object.keys(get().editors)) get().cancel(key);
      set({ editors: {} });
    },
  };
});
