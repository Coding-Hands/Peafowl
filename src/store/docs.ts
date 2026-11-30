import { create } from "zustand";
import { ipc, toAppError } from "../lib/ipc";
import { remapPath } from "../lib/http";
import type {
  AppError,
  ContainerDoc,
  EnvironmentDoc,
  EnvVariableSave,
  StorageMode,
  Workspace,
  WorkspaceDoc,
} from "../lib/types";

/** Editors for things that aren't requests, each shown in its own tab. */
export type DocKind = "container" | "environment" | "workspace";

/** An environment variable row in the editor. Secret values are never loaded. */
export interface EnvRow {
  name: string;
  /** Name when loaded, so renaming a secret keeps its stored value. */
  originalName: string | null;
  value: string;
  /** Per-user override; null means none. */
  localValue: string | null;
  secret: boolean;
  enabled: boolean;
  hasSecretValue: boolean;
  secretInFile: boolean;
  /** A new secret value typed by the user; null keeps the stored one. */
  secretInput: string | null;
  clearSecret: boolean;
}

export interface EnvDraft {
  name: string;
  variables: EnvRow[];
  storage: StorageMode;
}

export type DocValue = ContainerDoc | EnvDraft | WorkspaceDoc;

export interface DocEditor {
  kind: DocKind;
  /** Container or environment path; null for workspace settings. */
  path: string | null;
  status: "loading" | "ready" | "error";
  loadError: AppError | null;
  saved: DocValue | null;
  draft: DocValue | null;
  saving: boolean;
  saveError: AppError | null;
}

export interface DocSaveResult {
  ok: boolean;
  /** New path if the save renamed the item (container or environment). */
  newPath?: string;
  /** Updated tree, if the save changed it. */
  workspace?: Workspace;
}

export const docKey = (kind: DocKind, path: string | null) =>
  kind === "workspace" ? "workspace" : `${kind}:${path}`;

export function envDraftFrom(doc: EnvironmentDoc): EnvDraft {
  return {
    name: doc.name,
    storage: doc.storage,
    variables: doc.variables.map((v) => ({
      ...v,
      originalName: v.name,
      secretInput: null,
      clearSecret: false,
    })),
  };
}

export function envSavePayload(draft: EnvDraft): EnvVariableSave[] {
  return draft.variables
    .filter((v) => v.name.trim() !== "")
    .map((v) => ({
      name: v.name.trim(),
      originalName: v.originalName,
      value: v.secret ? "" : v.value,
      localValue: v.secret ? null : v.localValue,
      secret: v.secret,
      enabled: v.enabled,
      secretValue:
        v.secretInput !== null
          ? { action: "set", value: v.secretInput }
          : v.clearSecret
            ? { action: "clear" }
            : { action: "keep" },
    }));
}

/** A change to one environment variable made outside the environment editor. */
export interface EnvVariableChange {
  value?: string;
  /** null removes the local override. */
  localValue?: string | null;
  /** A new secret value (only for secret variables). */
  secretValue?: string;
}

/**
 * Applies a change to the variable called `name`, enabling it, or adds it as
 * a new plain variable when there is none.
 */
export function withVariableChange(draft: EnvDraft, name: string, change: EnvVariableChange): EnvDraft {
  const index = draft.variables.findIndex((v) => v.name.trim() === name);
  const row: EnvRow =
    index >= 0
      ? { ...draft.variables[index] }
      : {
          name,
          originalName: null,
          value: "",
          localValue: null,
          secret: false,
          enabled: true,
          hasSecretValue: false,
          secretInFile: false,
          secretInput: null,
          clearSecret: false,
        };
  row.enabled = true;
  if (row.secret) {
    if (change.secretValue !== undefined) row.secretInput = change.secretValue;
  } else {
    if (change.value !== undefined) row.value = change.value;
    if (change.localValue !== undefined) row.localValue = change.localValue;
  }
  const variables = [...draft.variables];
  if (index >= 0) variables[index] = row;
  else variables.push(row);
  return { ...draft, variables };
}

export function isDocDirty(doc: DocEditor | undefined): boolean {
  return !!doc && doc.status === "ready" && JSON.stringify(doc.saved) !== JSON.stringify(doc.draft);
}

interface DocsState {
  docs: Record<string, DocEditor>;
  open: (kind: DocKind, workspacePath: string, path: string | null) => Promise<void>;
  update: <T extends DocValue>(key: string, recipe: (draft: T) => T) => void;
  save: (key: string, workspacePath: string) => Promise<DocSaveResult>;
  remove: (key: string) => void;
  remap: (from: string, to: string) => void;
  /** Reloads a doc from disk (used when something else changed the file). */
  reload: (key: string, workspacePath: string) => Promise<void>;
  /** Applies a rename done elsewhere (the tree) to a container's settings. */
  setName: (key: string, name: string) => void;
  reset: () => void;
}

export const useDocs = create<DocsState>((set, get) => {
  const patch = (key: string, change: Partial<DocEditor>) =>
    set((s) => (s.docs[key] ? { docs: { ...s.docs, [key]: { ...s.docs[key], ...change } } } : {}));

  async function load(kind: DocKind, workspacePath: string, path: string | null): Promise<DocValue> {
    switch (kind) {
      case "container":
        return ipc.readContainer(workspacePath, path!);
      case "environment":
        return envDraftFrom(await ipc.readEnvironment(workspacePath, path!));
      case "workspace":
        return ipc.readWorkspaceSettings(workspacePath);
    }
  }

  return {
    docs: {},

    open: async (kind, workspacePath, path) => {
      const key = docKey(kind, path);
      const existing = get().docs[key];
      if (existing && existing.status !== "error") return;
      set((s) => ({
        docs: {
          ...s.docs,
          [key]: { kind, path, status: "loading", loadError: null, saved: null, draft: null, saving: false, saveError: null },
        },
      }));
      try {
        const doc = await load(kind, workspacePath, path);
        patch(key, { status: "ready", saved: doc, draft: doc });
      } catch (err) {
        patch(key, { status: "error", loadError: toAppError(err) });
      }
    },

    update: (key, recipe) => {
      const doc = get().docs[key];
      if (doc?.status === "ready" && doc.draft) {
        patch(key, { draft: recipe(doc.draft as never), saveError: null });
      }
    },

    save: async (key, workspacePath) => {
      const doc = get().docs[key];
      if (!doc || doc.status !== "ready" || !doc.draft || doc.saving) return { ok: false };
      const submitted = doc.draft;
      patch(key, { saving: true, saveError: null });
      try {
        let saved: DocValue;
        let newPath: string | undefined;
        let workspace: Workspace | undefined;
        if (doc.kind === "container") {
          const draft = submitted as ContainerDoc;
          let path = doc.path!;
          if (draft.name.trim() !== (doc.saved as ContainerDoc).name) {
            const change = await ipc.renameItem(workspacePath, path, draft.name);
            path = change.path;
            workspace = change.workspace;
          }
          saved = await ipc.saveContainer(workspacePath, path, draft);
          if (path !== doc.path) newPath = path;
        } else if (doc.kind === "environment") {
          const draft = submitted as EnvDraft;
          const env = await ipc.saveEnvironment(workspacePath, doc.path!, draft.name, envSavePayload(draft));
          saved = envDraftFrom(env);
          if (env.path !== doc.path) newPath = env.path;
        } else {
          saved = await ipc.saveWorkspaceSettings(workspacePath, submitted as WorkspaceDoc);
        }
        const current = get().docs[key];
        if (current) {
          const unchanged = JSON.stringify(current.draft) === JSON.stringify(submitted);
          patch(key, { saving: false, saved, draft: unchanged ? saved : current.draft });
        }
        return { ok: true, newPath, workspace };
      } catch (err) {
        patch(key, { saving: false, saveError: toAppError(err) });
        return { ok: false };
      }
    },

    remove: (key) =>
      set((s) => {
        const { [key]: _removed, ...rest } = s.docs;
        return { docs: rest };
      }),

    remap: (from, to) =>
      set((s) => {
        const docs: Record<string, DocEditor> = {};
        for (const doc of Object.values(s.docs)) {
          const path = doc.path ? remapPath(doc.path, from, to) : null;
          docs[docKey(doc.kind, path)] = path === doc.path ? doc : { ...doc, path };
        }
        return { docs };
      }),

    reload: async (key, workspacePath) => {
      const doc = get().docs[key];
      if (!doc) return;
      get().remove(key);
      await get().open(doc.kind, workspacePath, doc.path);
    },

    setName: (key, name) => {
      const doc = get().docs[key];
      if (doc?.status !== "ready" || doc.kind !== "container") return;
      const saved = doc.saved as ContainerDoc;
      const draft = doc.draft as ContainerDoc;
      patch(key, {
        saved: { ...saved, name },
        draft: { ...draft, name: draft.name === saved.name ? name : draft.name },
      });
    },

    reset: () => set({ docs: {} }),
  };
});
