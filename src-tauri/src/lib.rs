mod auth;
mod containers;
mod context;
mod crash;
mod env;
mod error;
mod exec;
mod fsutil;
mod git;
mod git_commands;
mod http;
mod interop;
mod items;
mod model;
mod oauth;
mod openapi;
mod paths;
mod rawjson;
mod request_doc;
mod runner;
mod scripting;
mod secret_scan;
mod secrets;
mod sending;
mod settings;
mod updates;
mod vars;
mod workspace;
mod ws;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::auth::Auth;
use crate::containers::{ContainerDoc, WorkspaceDoc};
use crate::context::{InheritedHeader, RequestContext, VariableInfo};
use crate::env::{EnvVariableSave, EnvironmentDoc};
use crate::error::{AppError, AppResult};
use crate::exec::{Exec, RuntimeVars, SendOutcome};
use crate::http::{HttpEngine, SendRequest};
use crate::items::{Direction, NewItem};
use crate::model::Variable;
use crate::oauth::{OAuthManager, TokenStatus};
use crate::request_doc::RequestDoc;
use crate::secrets::{SecretStore, StorageMode};
use crate::sending::AuthInspection;
use crate::settings::{Settings, SettingsPatch, SettingsStore};
use crate::workspace::Workspace;

const SETTINGS_FILE: &str = "settings.json";

type Secrets = Arc<SecretStore>;

/// Returned by commands that open a workspace, since opening also updates the
/// recent-workspaces list.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedWorkspace {
    workspace: Workspace,
    settings: Settings,
}

/// Returned by commands that create or move an item: its (new) path and the
/// reloaded workspace tree.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ItemChange {
    path: String,
    workspace: Workspace,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestInspection {
    variables: Vec<VariableInfo>,
    inherited_headers: Vec<InheritedHeader>,
    auth: AuthInspection,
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

/// A workspace path that must already be initialized.
fn workspace_dir(path: &str) -> AppResult<PathBuf> {
    let dir = workspace_path(path)?;
    if !workspace::is_workspace(&dir) {
        return Err(AppError::NotAWorkspace(dir.display().to_string()));
    }
    Ok(dir)
}

/// Runs blocking filesystem or credential-store work off the async runtime's
/// worker threads.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::InvalidInput(format!("Background task failed: {e}")))?
}

/// Runs `f` against the workspace directory on a blocking thread.
async fn in_workspace<T: Send + 'static>(
    workspace: String,
    f: impl FnOnce(&std::path::Path) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let dir = workspace_dir(&workspace)?;
    blocking(move || f(&dir)).await
}

// --- Settings and workspaces ---------------------------------------------------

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
    // A workspace created here only has scripts the user writes.
    store.set_trusted(&ws.path, true)?;
    let settings = store.record_recent(&dir, &ws.name, now_ms())?;
    Ok(OpenedWorkspace {
        workspace: ws,
        settings,
    })
}

/// Trusts (or stops trusting) a workspace's scripts.
#[tauri::command]
fn set_workspace_trust(
    store: State<'_, SettingsStore>,
    path: String,
    trusted: bool,
) -> AppResult<Settings> {
    store.set_trusted(&path, trusted)
}

/// Re-reads a workspace from disk without touching the recent list.
#[tauri::command]
async fn reload_workspace(path: String) -> AppResult<Workspace> {
    in_workspace(path, workspace::load).await
}

#[tauri::command]
async fn read_workspace_settings(workspace_path: String) -> AppResult<WorkspaceDoc> {
    in_workspace(workspace_path, containers::read_workspace).await
}

#[tauri::command]
async fn save_workspace_settings(
    workspace_path: String,
    doc: WorkspaceDoc,
) -> AppResult<WorkspaceDoc> {
    in_workspace(workspace_path, move |w| containers::save_workspace(w, &doc)).await
}

// --- Collections, folders and requests ---------------------------------------

#[tauri::command]
async fn create_item(
    workspace_path: String,
    item: NewItem,
    parent: Option<String>,
    name: String,
) -> AppResult<ItemChange> {
    in_workspace(workspace_path, move |w| {
        let path = items::create(w, item, parent.as_deref(), &name)?;
        Ok(ItemChange {
            path,
            workspace: workspace::load(w)?,
        })
    })
    .await
}

#[tauri::command]
async fn rename_item(workspace_path: String, path: String, name: String) -> AppResult<ItemChange> {
    in_workspace(workspace_path, move |w| {
        let path = items::rename(w, &path, &name)?;
        Ok(ItemChange {
            path,
            workspace: workspace::load(w)?,
        })
    })
    .await
}

#[tauri::command]
async fn duplicate_item(workspace_path: String, path: String) -> AppResult<ItemChange> {
    in_workspace(workspace_path, move |w| {
        let path = items::duplicate(w, &path)?;
        Ok(ItemChange {
            path,
            workspace: workspace::load(w)?,
        })
    })
    .await
}

#[tauri::command]
async fn move_item(workspace_path: String, path: String, parent: String) -> AppResult<ItemChange> {
    in_workspace(workspace_path, move |w| {
        let path = items::move_into(w, &path, &parent)?;
        Ok(ItemChange {
            path,
            workspace: workspace::load(w)?,
        })
    })
    .await
}

#[tauri::command]
async fn reorder_item(
    workspace_path: String,
    path: String,
    direction: Direction,
) -> AppResult<Workspace> {
    in_workspace(workspace_path, move |w| {
        items::reorder(w, &path, direction)?;
        workspace::load(w)
    })
    .await
}

#[tauri::command]
async fn delete_item(workspace_path: String, path: String) -> AppResult<Workspace> {
    in_workspace(workspace_path, move |w| {
        items::delete(w, &path)?;
        workspace::load(w)
    })
    .await
}

#[tauri::command]
async fn read_container(workspace_path: String, path: String) -> AppResult<ContainerDoc> {
    in_workspace(workspace_path, move |w| {
        containers::read_container(w, &path)
    })
    .await
}

#[tauri::command]
async fn save_container(
    workspace_path: String,
    path: String,
    doc: ContainerDoc,
) -> AppResult<ContainerDoc> {
    in_workspace(workspace_path, move |w| {
        containers::save_container(w, &path, &doc)
    })
    .await
}

#[tauri::command]
async fn read_request(workspace_path: String, path: String) -> AppResult<RequestDoc> {
    in_workspace(workspace_path, move |w| request_doc::read(w, &path)).await
}

#[tauri::command]
async fn save_request(
    workspace_path: String,
    path: String,
    doc: RequestDoc,
) -> AppResult<RequestDoc> {
    in_workspace(workspace_path, move |w| request_doc::save(w, &path, &doc)).await
}

// --- Environments -----------------------------------------------------------------

#[tauri::command]
fn secret_storage_mode(secrets: State<'_, Secrets>) -> StorageMode {
    secrets.mode()
}

#[tauri::command]
async fn create_environment(workspace_path: String, name: String) -> AppResult<ItemChange> {
    in_workspace(workspace_path, move |w| {
        let path = env::create(w, &name)?;
        Ok(ItemChange {
            path,
            workspace: workspace::load(w)?,
        })
    })
    .await
}

#[tauri::command]
async fn read_environment(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    path: String,
) -> AppResult<EnvironmentDoc> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| env::read(w, &secrets, &path)).await
}

#[tauri::command]
async fn save_environment(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    path: String,
    name: String,
    variables: Vec<EnvVariableSave>,
) -> AppResult<EnvironmentDoc> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        env::save(w, &secrets, &path, &name, &variables)
    })
    .await
}

#[tauri::command]
async fn delete_environment(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    path: String,
) -> AppResult<Workspace> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        env::delete(w, &secrets, &path)?;
        workspace::load(w)
    })
    .await
}

/// Returns a secret value so the user can see it. Only called when the user
/// explicitly asks to reveal a value.
#[tauri::command]
async fn reveal_secret(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    path: String,
    name: String,
) -> AppResult<Option<String>> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        env::reveal(w, &secrets, &path, &name)
    })
    .await
}

// --- Sending --------------------------------------------------------------------------

/// Variables in scope and inherited headers for a request, for display.
/// Secret values are masked.
#[tauri::command]
async fn inspect_request(
    secrets: State<'_, Secrets>,
    runtime: State<'_, RuntimeVars>,
    workspace_path: String,
    context: RequestContext,
    variables: Vec<Variable>,
    auth: Auth,
) -> AppResult<RequestInspection> {
    let secrets = secrets.inner().clone();
    let runtime_vars = runtime.get(&workspace_path);
    in_workspace(workspace_path, move |w| {
        let mut res = context::resolve(w, &secrets, &context, &variables, &auth)?;
        exec::push_layer(
            &mut res,
            runtime_vars.into_iter().collect(),
            exec::RUNTIME_LABEL,
            context::VarOwner::Runtime,
        );
        let auth = sending::inspect(w, context.environment_path.as_deref(), &secrets, &res);
        Ok(RequestInspection {
            variables: res.variables,
            inherited_headers: res.inherited_headers,
            auth,
        })
    })
    .await
}

/// Resolves variables, inherited headers and effective auth for a request
/// (runtime variables included).
async fn resolve_request(
    secrets: &Secrets,
    runtime: &RuntimeVars,
    workspace_path: &str,
    context: &RequestContext,
    variables: Vec<Variable>,
    auth: Auth,
) -> AppResult<(PathBuf, context::Resolution)> {
    let dir = workspace_dir(workspace_path)?;
    let (secrets, ctx, d) = (secrets.clone(), context.clone(), dir.clone());
    let mut res = blocking(move || context::resolve(&d, &secrets, &ctx, &variables, &auth)).await?;
    exec::push_layer(
        &mut res,
        runtime.get(workspace_path).into_iter().collect(),
        exec::RUNTIME_LABEL,
        context::VarOwner::Runtime,
    );
    Ok((dir, res))
}

/// Runs a request with its scripts. Failures (variables, scripts, network)
/// come back in the outcome so script logs and test results are kept.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn send_request(
    app: AppHandle,
    engine: State<'_, HttpEngine>,
    secrets: State<'_, Secrets>,
    oauth: State<'_, OAuthManager>,
    runtime: State<'_, RuntimeVars>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
    context: RequestContext,
    mut request: SendRequest,
) -> AppResult<SendOutcome> {
    let dir = workspace_dir(&workspace_path)?;
    // Event-stream responses are shown as they arrive.
    let request_id = request.request_id.clone();
    request.stream = Some(http::StreamSink(Arc::new(move |text: String| {
        let _ = app.emit(
            "http-stream",
            serde_json::json!({ "requestId": request_id, "text": text }),
        );
    })));
    let x = Exec {
        workspace: dir,
        trusted: settings.is_trusted(&workspace_path),
        workspace_key: workspace_path,
        context,
        request,
        data: Default::default(),
        iteration: 1,
    };
    Ok(exec::execute(&engine, secrets.inner(), &oauth, &runtime, x).await)
}

// --- WebSocket ---------------------------------------------------------------------

/// Opens a WebSocket connection for a request (URL, headers and auth resolved
/// like HTTP). Events arrive as `ws-event`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ws_connect(
    app: AppHandle,
    secrets: State<'_, Secrets>,
    oauth: State<'_, OAuthManager>,
    runtime: State<'_, RuntimeVars>,
    sockets: State<'_, ws::WsManager>,
    workspace_path: String,
    context: RequestContext,
    request: SendRequest,
) -> AppResult<ws::WsOpened> {
    let dir = workspace_dir(&workspace_path)?;
    let x = Exec {
        workspace: dir.clone(),
        workspace_key: workspace_path,
        context: context.clone(),
        request: request.clone(),
        trusted: false,
        data: Default::default(),
        iteration: 1,
    };
    let res = exec::resolve_full(secrets.inner(), &runtime, &x).await?;
    let headers = context::merge_headers(&res.inherited_headers, &request.headers);
    let auth = sending::auth_output(
        &dir,
        context.environment_path.as_deref(),
        secrets.inner(),
        &oauth,
        &res,
    )
    .await?;
    let target = ws::target(
        &request.url,
        &headers,
        &auth.headers,
        &auth.query,
        &request.settings,
        res.scopes,
    )?;
    let handle = app.clone();
    sockets
        .connect(target, move |event| {
            if event.kind == "closed" {
                handle.state::<ws::WsManager>().forget(&event.connection_id);
            }
            let _ = handle.emit("ws-event", event);
        })
        .await
}

#[tauri::command]
fn ws_send(
    sockets: State<'_, ws::WsManager>,
    connection_id: String,
    text: String,
) -> AppResult<()> {
    sockets.send(&connection_id, &text)
}

#[tauri::command]
fn ws_close(sockets: State<'_, ws::WsManager>, connection_id: String) -> bool {
    sockets.close(&connection_id)
}

/// Clears the runtime variables scripts have set in a workspace.
#[tauri::command]
fn clear_runtime_variables(runtime: State<'_, RuntimeVars>, workspace_path: String) {
    runtime.clear(&workspace_path);
}

// --- Collection runner ----------------------------------------------------------

/// Shows a native file dialog for a CSV or JSON data file and parses it.
/// Returns None if the user cancelled.
#[tauri::command]
async fn runner_open_data_file(app: AppHandle) -> AppResult<Option<runner::DataFile>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a data file")
        .add_filter("Data (CSV or JSON)", &["csv", "json"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported location: {e}")))?;
    blocking(move || {
        if std::fs::metadata(&path)?.len() > runner::MAX_DATA_FILE_BYTES {
            return Err(AppError::InvalidInput(format!(
                "The data file is larger than {} MB.",
                runner::MAX_DATA_FILE_BYTES / 1024 / 1024
            )));
        }
        let text = String::from_utf8(std::fs::read(&path)?)
            .map_err(|_| AppError::InvalidInput("The data file must be UTF-8 text.".into()))?;
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        runner::parse_data(&name, &text).map(Some)
    })
    .await
}

/// Runs a collection or folder. Progress arrives as `runner-progress` events.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn run_collection(
    app: AppHandle,
    engine: State<'_, HttpEngine>,
    secrets: State<'_, Secrets>,
    oauth: State<'_, OAuthManager>,
    runtime: State<'_, RuntimeVars>,
    manager: State<'_, runner::RunnerManager>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
    run_id: String,
    options: runner::RunOptions,
) -> AppResult<runner::RunSummary> {
    let dir = workspace_dir(&workspace_path)?;
    let trusted = settings.is_trusted(&workspace_path);
    let services = runner::Services {
        engine: &engine,
        secrets: secrets.inner(),
        oauth: &oauth,
        runtime: &runtime,
        manager: &manager,
    };
    runner::run(
        services,
        dir,
        workspace_path,
        trusted,
        run_id,
        options,
        |event| {
            let _ = app.emit("runner-progress", event);
        },
    )
    .await
}

#[tauri::command]
fn cancel_run(
    engine: State<'_, HttpEngine>,
    manager: State<'_, runner::RunnerManager>,
    run_id: String,
) -> bool {
    manager.cancel(&run_id, &engine)
}

/// Asks where to save a text file (e.g. a test report), then writes it. The
/// path comes from the native dialog, never from the webview. Returns the
/// saved path, or None if the user cancelled.
#[tauri::command]
async fn save_text_file(
    app: AppHandle,
    title: String,
    file_name: String,
    filter_name: String,
    extension: String,
    contents: String,
) -> AppResult<Option<String>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(title)
        .set_file_name(file_name)
        .add_filter(filter_name, &[extension.as_str()])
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
    blocking(move || Ok(std::fs::write(&path, contents)?)).await?;
    Ok(Some(shown))
}

/// Gets a new OAuth 2.0 token for the request's effective auth. For the
/// authorization-code grant this opens the system browser.
#[tauri::command]
async fn oauth_get_token(
    secrets: State<'_, Secrets>,
    oauth: State<'_, OAuthManager>,
    runtime: State<'_, RuntimeVars>,
    workspace_path: String,
    context: RequestContext,
    variables: Vec<Variable>,
    auth: Auth,
) -> AppResult<TokenStatus> {
    let secrets = secrets.inner().clone();
    let (dir, res) = resolve_request(
        &secrets,
        &runtime,
        &workspace_path,
        &context,
        variables,
        auth,
    )
    .await?;
    let (key, resolved) =
        sending::oauth_target(&dir, context.environment_path.as_deref(), &res)?
            .ok_or_else(|| AppError::InvalidInput("This request doesn't use OAuth 2.0.".into()))?;
    let opener: oauth::Opener = Box::new(|url: &str| {
        // Only ever open web URLs in the browser.
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("not an http(s) URL".into());
        }
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
    });
    oauth.get_new_token(&secrets, &key, &resolved, opener).await
}

#[tauri::command]
fn oauth_cancel(oauth: State<'_, OAuthManager>) -> bool {
    oauth.cancel()
}

#[tauri::command]
async fn oauth_clear_token(
    secrets: State<'_, Secrets>,
    runtime: State<'_, RuntimeVars>,
    workspace_path: String,
    context: RequestContext,
    variables: Vec<Variable>,
    auth: Auth,
) -> AppResult<()> {
    let secrets = secrets.inner().clone();
    let (dir, res) = resolve_request(
        &secrets,
        &runtime,
        &workspace_path,
        &context,
        variables,
        auth,
    )
    .await?;
    if let Some((key, _)) = sending::oauth_target(&dir, context.environment_path.as_deref(), &res)?
    {
        blocking(move || oauth::clear(&secrets, &key)).await?;
    }
    Ok(())
}

/// Saves a value as a secret variable in an environment (used to move a
/// pasted credential out of a committed file).
#[tauri::command]
async fn add_environment_secret(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    path: String,
    name: String,
    value: String,
) -> AppResult<EnvironmentDoc> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        env::add_secret(w, &secrets, &path, &name, &value)
    })
    .await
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

// --- OpenAPI import ----------------------------------------------------------------

/// Shows a native file dialog and opens the chosen spec. The path is never
/// supplied by the webview. Returns None if the user cancelled.
#[tauri::command]
async fn openapi_open_file(
    app: AppHandle,
    sessions: State<'_, openapi::SpecSessions>,
) -> AppResult<Option<openapi::OpenedSpec>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Import an OpenAPI specification")
        .add_filter("OpenAPI (YAML or JSON)", &["yaml", "yml", "json"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported location: {e}")))?;
    sessions.open(&path).map(Some)
}

/// Reads a file referenced by an opened spec (inside the spec's folder only).
#[tauri::command]
fn openapi_read_ref(
    sessions: State<'_, openapi::SpecSessions>,
    token: String,
    path: String,
) -> AppResult<String> {
    sessions.read_ref(&token, &path)
}

/// Fetches a spec or a remote `$ref`. The UI asks the user before calling this.
#[tauri::command]
async fn openapi_fetch(url: String) -> AppResult<String> {
    openapi::fetch(&url).await
}

// --- Import and export ---------------------------------------------------------------

/// Writes an import plan (from OpenAPI, Postman, Bruno or cURL) as a new
/// collection.
#[tauri::command]
async fn import_collection(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    plan: interop::ImportPlan,
) -> AppResult<serde_json::Value> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        let result = interop::import(w, &plan, &secrets)?;
        Ok(serde_json::json!({ "result": result, "workspace": workspace::load(w)? }))
    })
    .await
}

/// Creates environments from an import (e.g. a Postman environment file).
#[tauri::command]
async fn import_environments(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    environments: Vec<interop::PlanEnvironment>,
) -> AppResult<serde_json::Value> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        let paths = interop::import_environments(w, &secrets, &environments)?;
        Ok(serde_json::json!({ "paths": paths, "workspace": workspace::load(w)? }))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedFile {
    file_name: String,
    path: String,
    text: String,
}

/// Shows a native file dialog and reads the chosen text file. The path is
/// never supplied by the webview. Returns None if the user cancelled.
#[tauri::command]
async fn import_open_file(
    app: AppHandle,
    title: String,
    filter_name: String,
    extensions: Vec<String>,
) -> AppResult<Option<OpenedFile>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let exts: Vec<&str> = extensions.iter().map(String::as_str).collect();
    app.dialog()
        .file()
        .set_title(title)
        .add_filter(filter_name, &exts)
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported location: {e}")))?;
    blocking(move || {
        Ok(Some(OpenedFile {
            file_name: path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            text: openapi::read_text(&path)?,
            path: path.display().to_string(),
        }))
    })
    .await
}

/// Shows a native folder dialog and reads the Bruno collection in it.
#[tauri::command]
async fn import_open_bruno_folder(app: AppHandle) -> AppResult<Option<interop::OpenedFolder>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose a Bruno collection folder")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported location: {e}")))?;
    blocking(move || interop::read_bruno_folder(&path).map(Some)).await
}

/// A collection's OpenAPI source, saved spec copy and generated requests.
#[tauri::command]
async fn openapi_sync_info(
    workspace_path: String,
    collection_path: String,
) -> AppResult<openapi::SyncInfo> {
    in_workspace(workspace_path, move |w| {
        openapi::sync_info(w, &collection_path)
    })
    .await
}

/// Applies a reviewed spec update to a collection.
#[tauri::command]
async fn openapi_sync_apply(
    workspace_path: String,
    collection_path: String,
    apply: openapi::SyncApply,
) -> AppResult<Workspace> {
    in_workspace(workspace_path, move |w| {
        openapi::sync_apply(w, &collection_path, &apply)?;
        workspace::load(w)
    })
    .await
}

/// A collection or folder (and optionally the environments) for export.
/// Secret values are never included.
#[tauri::command]
async fn export_data(
    secrets: State<'_, Secrets>,
    workspace_path: String,
    container_path: String,
    include_environments: bool,
) -> AppResult<interop::ExportData> {
    let secrets = secrets.inner().clone();
    in_workspace(workspace_path, move |w| {
        interop::export_data(w, &secrets, &container_path, include_environments)
    })
    .await
}

/// Asks for a parent folder, then writes the files into a new folder named
/// `folder_name` inside it. Returns the created folder, or None if cancelled.
#[tauri::command]
async fn export_folder(
    app: AppHandle,
    title: String,
    folder_name: String,
    files: Vec<interop::TextFile>,
) -> AppResult<Option<String>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(title)
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let parent = path
        .into_path()
        .map_err(|e| AppError::InvalidInput(format!("Unsupported location: {e}")))?;
    blocking(move || {
        interop::write_folder_files(&parent, &folder_name, &files)
            .map(|p| Some(p.display().to_string()))
    })
    .await
}

// --- Updates and crash reports ---------------------------------------------------------

#[tauri::command]
async fn check_for_update(app: AppHandle) -> AppResult<updates::UpdateCheck> {
    updates::check(&app).await
}

/// Downloads and installs the update, then restarts. Progress arrives as
/// `update-progress` events.
#[tauri::command]
async fn install_update(app: AppHandle) -> AppResult<()> {
    updates::install(&app).await
}

fn crash_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(app
        .path()
        .app_log_dir()
        .map_err(|e| AppError::InvalidInput(e.to_string()))?
        .join(crash::DIR))
}

#[tauri::command]
fn crash_reports_info(app: AppHandle) -> AppResult<crash::CrashInfo> {
    let dir = crash_dir(&app)?;
    Ok(crash::CrashInfo {
        count: crash::list(&dir).len(),
        dir: dir.display().to_string(),
    })
}

/// Opens the crash reports folder in the system file manager.
#[tauri::command]
fn open_crash_reports(app: AppHandle) -> AppResult<()> {
    let dir = crash_dir(&app)?;
    std::fs::create_dir_all(&dir)?;
    tauri_plugin_opener::open_path(&dir, None::<&str>)
        .map_err(|e| AppError::InvalidInput(format!("Could not open the folder: {e}")))
}

/// Where "Report an issue" leads: the repository's new-issue page. The URL
/// is fixed here, not passed in, so the interface can't open arbitrary links.
const ISSUES_URL: &str = concat!(env!("CARGO_PKG_REPOSITORY"), "/issues/new/choose");

/// Opens the project's issue tracker in the default browser.
#[tauri::command]
fn open_issue_tracker() -> AppResult<()> {
    tauri_plugin_opener::open_url(ISSUES_URL, None::<&str>)
        .map_err(|e| AppError::InvalidInput(format!("Could not open the browser: {e}")))
}

/// When Git launches this executable as its askpass helper, answers the
/// credential prompt and returns the process exit code.
pub fn askpass_main() -> Option<i32> {
    git_commands::askpass_main()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Restores size, position and maximized state. Not decorations: the
        // frame comes from the config (the app draws its own title bar), and a
        // saved value from an older version would bring the native one back.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_log_dir() {
                crash::install_hook(dir.join(crash::DIR), app.package_info().version.to_string());
            }
            // Only builds with an updater key and endpoint update themselves.
            if updates::configured(app.handle()) {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            let config_dir = app.path().app_config_dir()?;
            app.manage(SettingsStore::load(config_dir.join(SETTINGS_FILE)));
            app.manage(HttpEngine::new());
            app.manage::<Secrets>(Arc::new(SecretStore::detect()));
            app.manage(OAuthManager::new());
            app.manage(git::Git::new());
            app.manage(openapi::SpecSessions::default());
            app.manage(RuntimeVars::default());
            app.manage(runner::RunnerManager::default());
            app.manage(ws::WsManager::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            update_settings,
            remove_recent_workspace,
            set_workspace_trust,
            open_workspace,
            init_workspace,
            reload_workspace,
            read_workspace_settings,
            save_workspace_settings,
            create_item,
            rename_item,
            duplicate_item,
            move_item,
            reorder_item,
            delete_item,
            read_container,
            save_container,
            read_request,
            save_request,
            secret_storage_mode,
            create_environment,
            read_environment,
            save_environment,
            delete_environment,
            reveal_secret,
            inspect_request,
            send_request,
            clear_runtime_variables,
            ws_connect,
            ws_send,
            ws_close,
            runner_open_data_file,
            run_collection,
            cancel_run,
            save_text_file,
            oauth_get_token,
            oauth_cancel,
            oauth_clear_token,
            add_environment_secret,
            openapi_open_file,
            openapi_read_ref,
            openapi_fetch,
            import_collection,
            import_environments,
            import_open_file,
            import_open_bruno_folder,
            export_data,
            openapi_sync_info,
            openapi_sync_apply,
            export_folder,
            git_commands::git_overview,
            git_commands::git_init,
            git_commands::git_diff,
            git_commands::git_stage,
            git_commands::git_unstage,
            git_commands::git_discard,
            git_commands::git_commit,
            git_commands::git_log,
            git_commands::git_switch,
            git_commands::git_fetch,
            git_commands::git_pull,
            git_commands::git_incoming,
            git_commands::git_push,
            git_commands::git_add_remote,
            git_commands::git_update_remote,
            git_commands::git_remove_remote,
            git_commands::git_set_upstream,
            git_commands::git_last_commit_message,
            git_commands::git_show,
            git_commands::git_delete_branch,
            git_commands::git_rename_branch,
            git_commands::git_delete_remote_branch,
            git_commands::git_merge_branch,
            git_commands::git_stash_push,
            git_commands::git_stash_apply,
            git_commands::git_stash_drop,
            git_commands::git_resolve_conflict,
            git_commands::git_mark_resolved,
            git_commands::git_open_file,
            git_commands::git_set_ssh_passphrase,
            git_commands::git_remove_ssh_passphrase,
            git_commands::git_merge_upstream,
            git_commands::git_abort_merge,
            git_commands::git_cancel,
            git_commands::git_clone,
            git_commands::git_set_identity,
            git_commands::git_set_token,
            git_commands::git_remove_token,
            cancel_request,
            save_response_body,
            check_for_update,
            install_update,
            crash_reports_info,
            open_crash_reports,
            open_issue_tracker,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
