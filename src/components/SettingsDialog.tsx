import { getVersion } from "@tauri-apps/api/app";
import { useEffect, useState, type FormEvent } from "react";
import { FolderOpen, Monitor, Moon, Sun, Trash2 } from "lucide-react";
import { selectGitHosts, selectSshKeys, useApp } from "../store/app";
import { ipc, pickFile, toAppError } from "../lib/ipc";
import { releaseStageLabel } from "../lib/release";
import type { SettingsPatch, Theme } from "../lib/types";
import { useGit } from "../store/git";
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
      <GitSync />
      <GitTokens />
      <SshKeys />
      <Updates />
      <CrashReports />
      <p className="mt-4 text-xs text-muted">
        Settings are stored on this computer only and are never written to a workspace.
      </p>
      <AppVersion />
    </Modal>
  );
}

/** The installed version, for bug reports. */
function AppVersion() {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return; // tests and plain browsers
    getVersion().then(setVersion, () => setVersion(null));
  }, []);
  if (!version) return null;
  const stage = releaseStageLabel();
  return (
    <p className="mt-1 text-xs text-muted">
      Peafowl {version}
      {stage && ` (${stage})`}
    </p>
  );
}

/** Update checks (plan §14.1): on by default, never installs without asking. */
function Updates() {
  const update = useApp((s) => s.update);
  const skip = useApp((s) => s.settings?.skipUpdateChecks ?? false);
  const setSkip = useApp((s) => s.setSkipUpdateChecks);
  const check = useApp((s) => s.checkForUpdates);
  const status =
    update.status === "checking"
      ? "Checking…"
      : update.status === "upToDate"
        ? `You have the latest version (${update.currentVersion}).`
        : update.status === "available"
          ? `Version ${update.version} is available (see the banner at the top).`
          : update.status === "unavailable"
            ? update.reason
            : update.status === "error"
              ? update.message
              : update.status === "installing"
                ? `Installing ${update.version}…`
                : "";
  return (
    <section aria-label="Updates" className="mt-5">
      <h3 className="mb-1 font-medium">Updates</h3>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={!skip} onChange={(e) => void setSkip(!e.target.checked)} className="accent-[var(--accent)]" />
        Check for updates when the app starts
      </label>
      <p className="mt-1 text-xs text-muted">Updates are signed and only installed when you choose to.</p>
      <div className="mt-2 flex items-center gap-2">
        <Button className="h-7 text-xs" onClick={() => void check(true)} disabled={update.status === "checking" || update.status === "installing"}>
          Check now
        </Button>
        <span role="status" className={update.status === "error" ? "text-xs text-danger" : "text-xs text-muted"}>
          {status}
        </span>
      </div>
    </section>
  );
}

/** Crash reports stay on this computer (plan §14.2). */
function CrashReports() {
  const [info, setInfo] = useState<{ count: number; dir: string } | null>(null);
  const showError = useApp((s) => s.showError);
  useEffect(() => {
    ipc.crashReports.info().then(setInfo, () => setInfo(null));
  }, []);
  return (
    <section aria-label="Crash reports" className="mt-5">
      <h3 className="mb-1 font-medium">Crash reports</h3>
      <p className="text-xs text-muted">
        If the app crashes, a report is saved on this computer ({info ? `${info.count} saved` : "none yet"}). Nothing is sent anywhere; you can
        attach a report to an issue if you choose. Reports contain no request data.
      </p>
      <div className="mt-2 flex gap-2">
        <Button
          className="h-7 text-xs"
          onClick={async () => {
            try {
              await ipc.crashReports.open();
            } catch (err) {
              showError(toAppError(err));
            }
          }}
        >
          Open crash reports folder
        </Button>
        <Button
          className="h-7 text-xs"
          onClick={async () => {
            try {
              await ipc.openIssueTracker();
            } catch (err) {
              showError(toAppError(err));
            }
          }}
        >
          Report an issue
        </Button>
      </div>
    </section>
  );
}

/** Background fetch and auto-pull. */
function GitSync() {
  const autoFetch = useApp((s) => !(s.settings?.skipGitAutoFetch ?? false));
  const autoPull = useApp((s) => s.settings?.gitAutoPull ?? false);
  const showError = useApp((s) => s.showError);
  const save = async (patch: SettingsPatch) => {
    try {
      useApp.setState({ settings: await ipc.updateSettings(patch) });
      if (patch.skipGitAutoFetch === false) void useGit.getState().autoFetch(true);
    } catch (err) {
      showError(toAppError(err));
    }
  };
  return (
    <section aria-label="Git sync" className="mt-5">
      <h3 className="mb-1 font-medium">Git sync</h3>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={autoFetch}
          onChange={(e) => void save({ skipGitAutoFetch: !e.target.checked })}
          className="accent-[var(--accent)]"
        />
        Check remotes for new commits in the background
      </label>
      <label className={cn("mt-1 flex items-center gap-2", !autoFetch && "opacity-60")}>
        <input
          type="checkbox"
          checked={autoPull && autoFetch}
          disabled={!autoFetch}
          onChange={(e) => void save({ gitAutoPull: e.target.checked })}
          className="accent-[var(--accent)]"
        />
        Pull new commits automatically when nothing can be lost
      </label>
      <p className="mt-1 text-xs text-muted">
        Checks when a workspace opens, when the window regains focus and every 5 minutes. Pulling automatically only
        happens when you have no uncommitted or unpushed changes and no unsaved tabs.
      </p>
    </section>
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

/** Passphrases for SSH keys, kept in the OS credential store. */
function SshKeys() {
  const keys = useApp(selectSshKeys);
  const showError = useApp((s) => s.showError);
  const [path, setPath] = useState("");
  const [passphrase, setPassphrase] = useState("");

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      useApp.setState({ settings: await ipc.git.setSshPassphrase(path, passphrase) });
      setPath("");
      setPassphrase("");
    } catch (err) {
      showError(toAppError(err));
    }
  };

  return (
    <fieldset className="mt-5">
      <legend className="mb-1 font-medium">SSH key passphrases</legend>
      <p className="mb-2 text-xs text-muted">
        Optional. Keys loaded in ssh-agent already work. For a key with a passphrase that isn't in an agent, save the
        passphrase here so fetch, pull and push over SSH can unlock it. Passphrases are stored in your OS credential store.
      </p>
      {keys.length > 0 && (
        <ul className="mb-2 divide-y divide-line rounded-md border border-line" aria-label="Stored SSH keys">
          {keys.map((k) => (
            <li key={k} className="flex items-center gap-2 px-2.5 py-1.5">
              <span className="truncate font-mono text-xs" title={k}>
                {k}
              </span>
              <IconButton
                label={`Remove passphrase for ${k}`}
                className="ml-auto size-6 shrink-0"
                onClick={async () => {
                  try {
                    useApp.setState({ settings: await ipc.git.removeSshPassphrase(k) });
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
      <form onSubmit={save} className="grid grid-cols-[1fr_auto] gap-2 text-xs">
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="Private key file, e.g. ~/.ssh/id_ed25519"
          aria-label="SSH key file"
          spellCheck={false}
          className="h-7 rounded border border-line bg-surface px-1.5 font-mono"
        />
        <Button
          className="h-7 text-xs"
          onClick={async () => {
            const file = await pickFile("Choose your SSH private key");
            if (file) setPath(file);
          }}
        >
          <FolderOpen className="size-3.5" /> Browse
        </Button>
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          placeholder="Passphrase"
          aria-label="SSH key passphrase"
          autoComplete="off"
          className="h-7 rounded border border-line bg-surface px-1.5"
        />
        <Button type="submit" className="h-7 text-xs" disabled={!path.trim() || !passphrase}>
          Save passphrase
        </Button>
      </form>
    </fieldset>
  );
}
