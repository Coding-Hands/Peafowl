import { Monitor, Moon, Sun } from "lucide-react";
import { useApp } from "../store/app";
import type { Theme } from "../lib/types";
import { cn } from "../lib/utils";
import { Modal } from "./ui";

const THEMES: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen);
  const setOpen = useApp((s) => s.setSettingsOpen);
  const theme = useApp((s) => s.settings?.theme ?? "system");
  const setTheme = useApp((s) => s.setTheme);

  return (
    <Modal open={open} onClose={() => setOpen(false)} title="Settings">
      <fieldset>
        <legend className="mb-2 font-medium">Theme</legend>
        <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-2">
          {THEMES.map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={theme === value}
              onClick={() => setTheme(value)}
              className={cn(
                "flex flex-col items-center gap-1.5 rounded-md border px-3 py-3 hover:bg-hover",
                theme === value ? "border-accent text-fg" : "border-line text-muted",
              )}
            >
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <p className="mt-4 text-xs text-muted">
        Settings are stored on this computer only and are never written to a workspace.
      </p>
    </Modal>
  );
}
