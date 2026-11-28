mod error;
mod fsutil;
mod settings;
mod workspace;

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{Manager, State};

use crate::error::{AppError, AppResult};
use crate::settings::{Settings, SettingsPatch, SettingsStore};
use crate::workspace::Workspace;

const SETTINGS_FILE: &str = "settings.json";

/// Returned by commands that open a workspace, since opening also updates the
/// recent-workspaces list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedWorkspace {
    workspace: Workspace,
    settings: Settings,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn workspace_path(path: &str) -> AppResult<PathBuf> {
    let path = path.trim();
    if path.is_empty() {
        return Err(AppError::InvalidInput("No folder was selected.".into()));
    }
    Ok(PathBuf::from(path))
}

/// Runs blocking filesystem work off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::InvalidInput(format!("Background task failed: {e}")))?
}

#[tauri::command]
fn get_settings(store: State<'_, SettingsStore>) -> Settings {
    store.get()
}

#[tauri::command]
fn update_settings(store: State<'_, SettingsStore>, patch: SettingsPatch) -> AppResult<Settings> {
    store.apply_patch(patch)
}

#[tauri::command]
fn remove_recent_workspace(store: State<'_, SettingsStore>, path: String) -> AppResult<Settings> {
    store.remove_recent(&path)
}

#[tauri::command]
async fn open_workspace(
    store: State<'_, SettingsStore>,
    path: String,
) -> AppResult<OpenedWorkspace> {
    let dir = workspace_path(&path)?;
    let ws = blocking({
        let dir = dir.clone();
        move || workspace::load(&dir)
    })
    .await?;
    let settings = store.record_recent(&dir, &ws.name, now_ms())?;
    Ok(OpenedWorkspace {
        workspace: ws,
        settings,
    })
}

#[tauri::command]
async fn init_workspace(
    store: State<'_, SettingsStore>,
    path: String,
    name: String,
) -> AppResult<OpenedWorkspace> {
    let dir = workspace_path(&path)?;
    let ws = blocking({
        let dir = dir.clone();
        move || workspace::init(&dir, &name)
    })
    .await?;
    let settings = store.record_recent(&dir, &ws.name, now_ms())?;
    Ok(OpenedWorkspace {
        workspace: ws,
        settings,
    })
}

/// Re-reads a workspace from disk without touching the recent list.
#[tauri::command]
async fn reload_workspace(path: String) -> AppResult<Workspace> {
    let dir = workspace_path(&path)?;
    blocking(move || workspace::load(&dir)).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            app.manage(SettingsStore::load(config_dir.join(SETTINGS_FILE)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            update_settings,
            remove_recent_workspace,
            open_workspace,
            init_workspace,
            reload_workspace,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
