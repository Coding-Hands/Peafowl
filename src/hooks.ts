import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirmDiscardAll, useApp } from "./store/app";
import { runGitFromAnywhere, useGit } from "./store/git";
import { resolveTheme } from "./lib/utils";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Applies the effective theme to <html>, following the OS when set to "system". */
export function useThemeClass() {
  const theme = useApp((s) => s.settings?.theme ?? "system");
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(DARK_QUERY).matches);

  useEffect(() => {
    const mq = window.matchMedia(DARK_QUERY);
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolveTheme(theme, systemDark) === "dark");
  }, [theme, systemDark]);
}

/** True when a modal (settings, initialize) is open and should own the keyboard. */
function modalOpen(): boolean {
  return document.querySelector("dialog[open]") !== null;
}

/**
 * Global shortcuts. "Mod" is Ctrl on Windows/Linux and Cmd on macOS.
 *   Mod+K      command palette     Mod+,  settings
 *   Mod+O      open workspace      Mod+R  reload workspace
 *   Mod+N      new request         Mod+W  close tab
 *   Mod+Enter  send request        Mod+S  save request
 *   Mod+Shift+S  save and commit
 *   Mod+Shift+Y  sync with the remote (pull, then push)
 */
export function useGlobalShortcuts() {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const s = useApp.getState();
      const key = e.key.toLowerCase();

      if (e.shiftKey) {
        if (key !== "s" && key !== "y") return;
        e.preventDefault();
        if (s.paletteOpen || modalOpen() || !s.workspace) return;
        if (key === "s") void useGit.getState().saveAndCommit();
        else void runGitFromAnywhere(() => useGit.getState().sync());
        return;
      }

      if (key === "k") {
        e.preventDefault();
        if (!modalOpen()) s.setPaletteOpen(!s.paletteOpen);
        return;
      }
      // Always stop the webview's own Ctrl+N (new window) and Ctrl+R (reload).
      if (key === "n" || key === "r") e.preventDefault();
      if (s.paletteOpen || modalOpen()) return;

      switch (key) {
        case ",":
          e.preventDefault();
          s.setSettingsOpen(true);
          break;
        case "o":
          e.preventDefault();
          void s.openWorkspaceWithPicker();
          break;
        case "r":
          void s.reloadWorkspace();
          break;
        case "w":
          e.preventDefault();
          if (s.activeTab) s.closeTab(s.activeTab);
          break;
        case "n":
          if (s.workspace) s.newScratchRequest();
          break;
        case "s":
          e.preventDefault();
          void s.saveActive();
          break;
        case "enter":
          e.preventDefault();
          s.sendActive();
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

/** Asks before the window closes if any request has unsaved changes. */
export function useCloseGuard() {
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return; // tests and plain browsers
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (!(await confirmDiscardAll("Quit"))) event.preventDefault();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
