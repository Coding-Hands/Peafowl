mod error;
mod fsutil;
mod http;
mod request_doc;
mod settings;
mod vars;
mod workspace;

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, AppResult};
use crate::http::{HttpEngine, HttpResponse, SendRequest};
use crate::request_doc::RequestDoc;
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

#[tauri::command]
async fn read_request(workspace_path: String, path: String) -> AppResult<RequestDoc> {
    let dir = workspace_path_buf(&workspace_path)?;
    blocking(move || request_doc::read(&dir, &path)).await
}

#[tauri::command]
async fn save_request(
    workspace_path: String,
    path: String,
    doc: RequestDoc,
) -> AppResult<RequestDoc> {
    let dir = workspace_path_buf(&workspace_path)?;
    blocking(move || request_doc::save(&dir, &path, &doc)).await
}

#[tauri::command]
async fn send_request(
    engine: State<'_, HttpEngine>,
    request: SendRequest,
) -> AppResult<HttpResponse> {
    // Variable scopes (environments, collection variables) arrive in M3.
    engine.send(request, &[]).await
}

#[tauri::command]
fn cancel_request(engine: State<'_, HttpEngine>, request_id: String) -> bool {
    engine.cancel(&request_id)
}

/// Asks where to save a stored response body, then writes it. The path comes
/// from the native dialog, never from the webview. Returns the saved path, or
/// `None` if the user cancelled.
#[tauri::command]
async fn save_response_body(
    app: AppHandle,
    engine: State<'_, HttpEngine>,
    response_id: String,
) -> AppResult<Option<String>> {
    let (bytes, content_type, url) = engine.stored_body(&response_id).ok_or_else(|| {
        AppError::NotFound(
            "This response is no longer in memory. Send the request again to save it.".into(),
        )
    })?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Save response body")
        .set_file_name(http::suggested_file_name(&url, content_type.as_deref()))
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported save location: {e}")))?;
    let shown = path.display().to_string();
    blocking(move || Ok(std::fs::write(&path, bytes)?)).await?;
    Ok(Some(shown))
}

fn workspace_path_buf(path: &str) -> AppResult<PathBuf> {
    let dir = workspace_path(path)?;
    if !workspace::is_workspace(&dir) {
        return Err(AppError::NotAWorkspace(dir.display().to_string()));
    }
    Ok(dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            app.manage(SettingsStore::load(config_dir.join(SETTINGS_FILE)));
            app.manage(HttpEngine::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            update_settings,
            remove_recent_workspace,
            open_workspace,
            init_workspace,
            reload_workspace,
            read_request,
            save_request,
            send_request,
            cancel_request,
            save_response_body,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
