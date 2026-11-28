import { useEffect, useState, type FormEvent } from "react";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

/** Asks for a name (new collection, folder, request, environment; rename). */
export function NamePromptDialog() {
  const prompt = useApp((s) => s.namePrompt);
  const [value, setValue] = useState("");

  useEffect(() => {
    if (prompt) setValue(prompt.initial);
  }, [prompt]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) prompt?.resolve(value);
  };

  return (
    <Modal open={!!prompt} onClose={() => prompt?.resolve(null)} title={prompt?.title ?? ""}>
      {prompt && (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="font-medium">{prompt.label}</span>
            <input
              data-autofocus
              value={value}
              maxLength={200}
              onChange={(e) => setValue(e.target.value)}
              onFocus={(e) => e.target.select()}
              className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button onClick={() => prompt.resolve(null)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={!value.trim()}>
              {prompt.confirmLabel}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
