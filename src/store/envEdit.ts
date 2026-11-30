import { ipc } from "../lib/ipc";
import { useApp } from "./app";
import { docKey, envDraftFrom, envSavePayload, isDocDirty, useDocs, withVariableChange, type EnvVariableChange } from "./docs";

/**
 * Changes one variable of an environment straight on disk (used by the
 * variable popover in request editors), then refreshes the environment's tab
 * if it is open and every editor's view of the variables.
 *
 * Refuses when the environment's tab has unsaved edits, so they are not lost
 * or silently overwritten.
 */
export async function editEnvironmentVariable(envPath: string, name: string, change: EnvVariableChange): Promise<void> {
  const app = useApp.getState();
  const workspace = app.workspace;
  if (!workspace) throw new Error("No workspace is open.");
  const key = docKey("environment", envPath);
  const open = useDocs.getState().docs[key];
  if (isDocDirty(open)) {
    const envName = workspace.environments.find((e) => e.path === envPath)?.name ?? envPath;
    throw new Error(`Save or discard your changes to the "${envName}" environment first.`);
  }
  const draft = withVariableChange(envDraftFrom(await ipc.readEnvironment(workspace.path, envPath)), name, change);
  await ipc.saveEnvironment(workspace.path, envPath, draft.name, envSavePayload(draft));
  if (open) await useDocs.getState().reload(key, workspace.path);
  app.bumpContext();
}
