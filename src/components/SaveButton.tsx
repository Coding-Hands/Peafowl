import { useRef, useState } from "react";
import { ChevronDown, Loader2, Save } from "lucide-react";
import { cn, shortcutLabel } from "../lib/utils";
import { useGit } from "../store/git";
import { ContextMenu, type MenuEntry } from "./ContextMenu";
import { Button, type ButtonVariant } from "./ui";

/**
 * The Save button of the open tab. In a Git repository it gains a menu with
 * Save and commit (the same as Mod+Shift+S), which also commits files that
 * are already saved but not yet committed, so it stays available when there
 * is nothing left to save.
 */
export function SaveButton({
  dirty,
  saving,
  blocked = false,
  onSave,
  title,
  variant = "secondary",
}: {
  dirty: boolean;
  saving: boolean;
  /** Saving isn't possible right now (e.g. the draft has a problem). */
  blocked?: boolean;
  onSave: () => void;
  title: string;
  variant?: ButtonVariant;
}) {
  const inRepo = useGit((s) => !!s.overview?.repo);
  const gitBusy = useGit((s) => s.busy !== null);
  const saveAndCommit = useGit((s) => s.saveAndCommit);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // The menu closes itself on any outside mousedown, the arrow included; this
  // keeps the click that follows from opening it again.
  const closedByArrow = useRef(false);

  const save = (
    <Button
      variant={variant}
      onClick={onSave}
      disabled={!dirty || saving || blocked}
      title={title}
      className={cn(inRepo && "rounded-r-none")}
    >
      {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
      {dirty ? "Save" : "Saved"}
    </Button>
  );
  if (!inRepo) return save;

  const entries: MenuEntry[] = [
    { label: "Save", shortcut: shortcutLabel("Mod+S"), onSelect: onSave, disabled: !dirty || saving || blocked },
    {
      label: "Save and commit…",
      shortcut: shortcutLabel("Mod+Shift+S"),
      onSelect: () => void saveAndCommit(),
      disabled: saving || blocked || gitBusy,
    },
  ];

  return (
    <div className="flex shrink-0">
      {save}
      <Button
        variant={variant}
        aria-label="More save actions"
        aria-haspopup="menu"
        aria-expanded={!!menu}
        title="Save and commit"
        disabled={saving || blocked}
        onMouseDown={() => {
          closedByArrow.current = menu !== null;
        }}
        onClick={(e) => {
          if (closedByArrow.current) {
            closedByArrow.current = false;
            return;
          }
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.right - 208, y: r.bottom + 2 });
        }}
        className={cn(
          "w-7 rounded-l-none px-0",
          variant === "primary" ? "border-l border-accent-fg/30" : "border-l-0",
        )}
      >
        <ChevronDown className="size-3.5" />
      </Button>
      {menu && <ContextMenu {...menu} entries={entries} label="Save actions" onClose={() => setMenu(null)} />}
    </div>
  );
}
