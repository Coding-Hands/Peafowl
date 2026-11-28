import { useApp } from "../store/app";
import { useEditors } from "../store/editors";
import { Button, Modal } from "./ui";

/** Asks whether to save or discard unsaved changes before a tab closes. */
export function CloseTabDialog() {
  const key = useApp((s) => s.pendingClose);
  const resolve = useApp((s) => s.resolvePendingClose);
  const editor = useEditors((s) => (key ? s.editors[key] : undefined));
  const name = editor?.draft.name ?? "this request";
  const canSave = !!editor?.filePath;

  return (
    <Modal open={!!key} onClose={() => resolve("cancel")} title="Unsaved changes">
      <p>
        {canSave ? (
          <>
            Save changes to <strong>{name}</strong> before closing?
          </>
        ) : (
          <>
            <strong>{name}</strong> is a scratch request and isn't saved to the workspace. Close it and discard it?
          </>
        )}
      </p>
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={() => resolve("cancel")}>Cancel</Button>
        <Button onClick={() => resolve("discard")}>Discard</Button>
        {canSave && (
          <Button variant="primary" data-autofocus onClick={() => resolve("save")}>
            Save
          </Button>
        )}
      </div>
    </Modal>
  );
}
