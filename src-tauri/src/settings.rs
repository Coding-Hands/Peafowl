//! Application preferences, stored as local JSON in the app config directory.
//!
//! Plan §5.1: preferences, window layout and recent workspaces are local-only
//! and never tracked in Git.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::fsutil::{read_json, to_pretty_json, write_atomic};

const MAX_RECENT: usize = 10;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspace {
    pub path: String,
    pub name: String,
    /// Unix time in milliseconds.
    pub opened_at: u64,
}

/// Panel sizes keyed by layout group ID, then panel ID (percentages).
pub type PanelLayouts = BTreeMap<String, BTreeMap<String, f64>>;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: Theme,
    pub recent_workspaces: Vec<RecentWorkspace>,
    pub panel_layouts: PanelLayouts,
    /// Selected environment (workspace-relative path) per workspace path.
    /// Local only: which environment you use is not shared through Git.
    pub selected_environments: BTreeMap<String, String>,
    /// HTTPS Git hosts with an app-stored access token (the token itself is
    /// in the OS credential store).
    pub git_hosts: Vec<GitHost>,
    /// SSH key files with an app-stored passphrase (the passphrase itself is
    /// in the OS credential store).
    pub ssh_keys: Vec<String>,
    /// Workspaces whose scripts may run (plan §6.5). Scripts in other
    /// workspaces (cloned, pulled or opened from elsewhere) are skipped until
    /// the user reviews and trusts them.
    pub trusted_workspaces: Vec<String>,
    /// Don't check for updates when the app starts (plan §14.1).
    pub skip_update_checks: bool,
    /// Don't fetch from Git remotes in the background.
    pub skip_git_auto_fetch: bool,
    /// After a background fetch, fast-forward the branch when that can't
    /// lose anything (no local changes, nothing unpushed, no unsaved tabs).
    pub git_auto_pull: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHost {
    pub host: String,
    pub username: String,
}

/// Fields the frontend may change directly. Recent workspaces are managed by
/// the workspace commands, not set wholesale from the UI.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub theme: Option<Theme>,
    pub panel_layout: Option<PanelLayoutPatch>,
    pub selected_environment: Option<EnvironmentSelection>,
    pub skip_update_checks: Option<bool>,
    pub skip_git_auto_fetch: Option<bool>,
    pub git_auto_pull: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentSelection {
    pub workspace_path: String,
    /// None selects "No environment".
    pub environment_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelLayoutPatch {
    pub group_id: String,
    pub layout: BTreeMap<String, f64>,
}

pub struct SettingsStore {
    path: PathBuf,
    settings: Mutex<Settings>,
}

impl SettingsStore {
    /// Loads settings from `path`. A missing or unreadable file falls back to
    /// defaults so a corrupted config never prevents the app from starting.
    pub fn load(path: PathBuf) -> Self {
        let settings = if path.exists() {
            read_json::<Settings>(&path).unwrap_or_else(|err| {
                eprintln!("Ignoring unreadable settings at {}: {err}", path.display());
                Settings::default()
            })
        } else {
            Settings::default()
        };
        Self {
            path,
            settings: Mutex::new(settings),
        }
    }

    pub fn get(&self) -> Settings {
        self.lock().clone()
    }

    pub fn apply_patch(&self, patch: SettingsPatch) -> AppResult<Settings> {
        self.update(|s| {
            if let Some(theme) = patch.theme {
                s.theme = theme;
            }
            if let Some(PanelLayoutPatch { group_id, layout }) = patch.panel_layout {
                s.panel_layouts.insert(group_id, layout);
            }
            if let Some(skip) = patch.skip_update_checks {
                s.skip_update_checks = skip;
            }
            if let Some(skip) = patch.skip_git_auto_fetch {
                s.skip_git_auto_fetch = skip;
            }
            if let Some(on) = patch.git_auto_pull {
                s.git_auto_pull = on;
            }
            if let Some(sel) = patch.selected_environment {
                match sel.environment_path {
                    Some(env) => {
                        s.selected_environments.insert(sel.workspace_path, env);
                    }
                    None => {
                        s.selected_environments.remove(&sel.workspace_path);
                    }
                }
            }
        })
    }

    pub fn record_recent(&self, path: &Path, name: &str, now_ms: u64) -> AppResult<Settings> {
        let path = path.display().to_string();
        let name = name.to_string();
        self.update(move |s| {
            s.recent_workspaces.retain(|r| !same_path(&r.path, &path));
            s.recent_workspaces.insert(
                0,
                RecentWorkspace {
                    path,
                    name,
                    opened_at: now_ms,
                },
            );
            s.recent_workspaces.truncate(MAX_RECENT);
        })
    }

    pub fn set_git_host(&self, host: GitHost) -> AppResult<Settings> {
        self.update(move |s| {
            s.git_hosts.retain(|h| h.host != host.host);
            s.git_hosts.push(host);
            s.git_hosts.sort_by(|a, b| a.host.cmp(&b.host));
        })
    }

    pub fn remove_git_host(&self, host: &str) -> AppResult<Settings> {
        self.update(|s| s.git_hosts.retain(|h| h.host != host))
    }

    pub fn add_ssh_key(&self, path: String) -> AppResult<Settings> {
        self.update(move |s| {
            let key = crate::git::normalize_key_path(&path);
            s.ssh_keys
                .retain(|k| crate::git::normalize_key_path(k) != key);
            s.ssh_keys.push(path);
            s.ssh_keys.sort();
        })
    }

    pub fn remove_ssh_key(&self, path: &str) -> AppResult<Settings> {
        let key = crate::git::normalize_key_path(path);
        self.update(move |s| {
            s.ssh_keys
                .retain(|k| crate::git::normalize_key_path(k) != key)
        })
    }

    pub fn is_trusted(&self, path: &str) -> bool {
        self.lock()
            .trusted_workspaces
            .iter()
            .any(|p| same_path(p, path))
    }

    pub fn set_trusted(&self, path: &str, trusted: bool) -> AppResult<Settings> {
        let path = path.to_string();
        self.update(move |s| {
            s.trusted_workspaces.retain(|p| !same_path(p, &path));
            if trusted {
                s.trusted_workspaces.push(path);
                s.trusted_workspaces.sort();
            }
        })
    }

    pub fn remove_recent(&self, path: &str) -> AppResult<Settings> {
        self.update(|s| s.recent_workspaces.retain(|r| !same_path(&r.path, path)))
    }

    fn update(&self, f: impl FnOnce(&mut Settings)) -> AppResult<Settings> {
        let mut guard = self.lock();
        let mut next = guard.clone();
        f(&mut next);
        write_atomic(&self.path, &to_pretty_json(&next)?)?;
        *guard = next.clone();
        Ok(next)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Settings> {
        // A panic while holding the lock leaves valid data behind, so recover.
        self.settings.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Windows paths are case-insensitive; elsewhere compare exactly.
fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, SettingsStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path().join("settings.json"));
        (dir, store)
    }

    #[test]
    fn defaults_when_missing() {
        let (_dir, store) = store();
        assert_eq!(store.get(), Settings::default());
    }

    #[test]
    fn corrupt_file_falls_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{ not json").unwrap();
        assert_eq!(SettingsStore::load(path).get(), Settings::default());
    }

    #[test]
    fn patch_persists_and_reloads() {
        let (dir, store) = store();
        store
            .apply_patch(SettingsPatch {
                theme: Some(Theme::Dark),
                panel_layout: Some(PanelLayoutPatch {
                    group_id: "main".into(),
                    layout: BTreeMap::from([("sidebar".into(), 25.0), ("content".into(), 75.0)]),
                }),
                selected_environment: Some(EnvironmentSelection {
                    workspace_path: "/ws".into(),
                    environment_path: Some("environments/Dev.json".into()),
                }),
                skip_update_checks: Some(true),
                skip_git_auto_fetch: Some(true),
                git_auto_pull: Some(true),
            })
            .unwrap();
        let reloaded = SettingsStore::load(dir.path().join("settings.json")).get();
        assert_eq!(reloaded.theme, Theme::Dark);
        assert!(reloaded.skip_update_checks);
        assert!(reloaded.skip_git_auto_fetch);
        assert!(reloaded.git_auto_pull);
        assert_eq!(reloaded.panel_layouts["main"]["sidebar"], 25.0);
        assert_eq!(
            reloaded.selected_environments["/ws"],
            "environments/Dev.json"
        );
    }

    #[test]
    fn recent_workspaces_dedupe_and_cap() {
        let (_dir, store) = store();
        for i in 0..12 {
            store
                .record_recent(Path::new(&format!("/ws/{i}")), &format!("ws{i}"), i)
                .unwrap();
        }
        let s = store.record_recent(Path::new("/ws/5"), "ws5", 100).unwrap();
        assert_eq!(s.recent_workspaces.len(), MAX_RECENT);
        assert_eq!(s.recent_workspaces[0].path, "/ws/5");
        assert_eq!(
            s.recent_workspaces
                .iter()
                .filter(|r| r.path == "/ws/5")
                .count(),
            1
        );

        let s = store.remove_recent("/ws/5").unwrap();
        assert!(s.recent_workspaces.iter().all(|r| r.path != "/ws/5"));
    }

    #[test]
    fn workspace_trust() {
        let (_dir, store) = store();
        assert!(!store.is_trusted("/ws/a"));
        store.set_trusted("/ws/a", true).unwrap();
        store.set_trusted("/ws/a", true).unwrap();
        assert!(store.is_trusted("/ws/a"));
        assert_eq!(store.get().trusted_workspaces, ["/ws/a"]);
        store.set_trusted("/ws/a", false).unwrap();
        assert!(!store.is_trusted("/ws/a"));
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{ "theme": "light", "futureField": 1 }"#).unwrap();
        assert_eq!(SettingsStore::load(path).get().theme, Theme::Light);
    }
}
