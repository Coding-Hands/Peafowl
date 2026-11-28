import { useState, type FormEvent } from "react";
import { Monitor, Moon, Sun, Trash2 } from "lucide-react";
import { selectGitHosts, useApp } from "../store/app";
import { ipc, toAppError } from "../lib/ipc";
import type { Theme } from "../lib/types";
import { cn } from "../lib/utils";
import { Button, IconButton, Modal } from "./ui";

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
    <Modal open={open} onClose={() => setOpen(false)} title="Settings" className="w-[520px]">
      <fieldset>
        <legend className="mb-2 font-medium">Theme</legend>
        <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-2">
          {THEMES.map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={theme === value}
              data-autofocus={theme === value ? "" : undefined}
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
      <GitTokens />
      <p className="mt-4 text-xs text-muted">
        Settings are stored on this computer only and are never written to a workspace.
      </p>
    </Modal>
  );
}

/** Access tokens for HTTPS Git hosts, kept in the OS credential store. */
function GitTokens() {
  const hosts = useApp(selectGitHosts);
  const showError = useApp((s) => s.showError);
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [token, setToken] = useState("");

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const settings = await ipc.git.setToken(host, username, token);
      useApp.setState({ settings });
      setHost("");
      setUsername("");
      setToken("");
    } catch (err) {
      showError(toAppError(err));
    }
  };

  return (
    <fieldset className="mt-5">
      <legend className="mb-1 font-medium">Git access tokens</legend>
      <p className="mb-2 text-xs text-muted">
        Optional. By default the app uses your normal Git credentials (for example Git Credential Manager or an SSH
        key). Add a token here to use it for one HTTPS host instead. Tokens are stored in your OS credential store.
      </p>
      {hosts.length > 0 && (
        <ul className="mb-2 divide-y divide-line rounded-md border border-line" aria-label="Stored Git tokens">
          {hosts.map((h) => (
            <li key={h.host} className="flex items-center gap-2 px-2.5 py-1.5">
              <span className="font-mono text-xs">{h.host}</span>
              <span className="text-xs text-muted">as {h.username}</span>
              <IconButton
                label={`Remove token for ${h.host}`}
                className="ml-auto size-6"
                onClick={async () => {
                  try {
                    useApp.setState({ settings: await ipc.git.removeToken(h.host) });
                  } catch (err) {
                    showError(toAppError(err));
                  }
                }}
              >
                <Trash2 className="size-3.5" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={save} className="grid grid-cols-[1fr_1fr] gap-2 text-xs">
        <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="Host, e.g. github.com" aria-label="Git host" className="h-7 rounded border border-line bg-surface px-1.5" />
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username (optional)" aria-label="Git username" className="h-7 rounded border border-line bg-surface px-1.5" />
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Access token"
          aria-label="Git access token"
          autoComplete="off"
          className="h-7 rounded border border-line bg-surface px-1.5"
        />
        <Button type="submit" className="h-7 text-xs" disabled={!host.trim() || !token.trim()}>
          Save token
        </Button>
      </form>
    </fieldset>
  );
}
