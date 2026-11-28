//! Tauri commands for Git. Paths from the UI are repository-relative and
//! validated; pathspecs are always literal (`GIT_LITERAL_PATHSPECS`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::{self, Askpass, Branches, Commit, Git, Identity, Status};
use crate::secret_scan::{self, Finding};
use crate::secrets::{SecretStore, StorageMode};
use crate::settings::{GitHost, Settings, SettingsStore};

type Secrets = Arc<SecretStore>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub root: String,
    /// The workspace folder relative to the repository root ("" if the same).
    pub workspace_prefix: String,
    pub status: Status,
    /// Staged files outside the workspace folder (they'd be committed too).
    pub other_staged: usize,
    pub branches: Branches,
    pub identity: Identity,
    pub remote_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitOverview {
    /// "2.48.1", or None if Git isn't installed.
    pub version: Option<String>,
    pub version_ok: bool,
    pub repo: Option<RepoInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum CommitOutcome {
    Committed {
        short: String,
    },
    /// Nothing was committed; the user must confirm these findings first.
    NeedsConfirmation {
        findings: Vec<Finding>,
    },
}

fn workspace_dir(path: &str) -> AppResult<PathBuf> {
    let dir = PathBuf::from(path.trim());
    if !crate::workspace::is_workspace(&dir) {
        return Err(AppError::NotAWorkspace(dir.display().to_string()));
    }
    Ok(dir)
}

/// The repository root and the workspace's prefix inside it.
async fn repo_of(git: &Git, workspace: &Path) -> AppResult<(PathBuf, String)> {
    let root = git
        .repo_root(workspace)
        .await?
        .ok_or_else(|| AppError::Git("This workspace isn't in a Git repository.".into()))?;
    let canon_root = std::fs::canonicalize(&root)?;
    let canon_ws = std::fs::canonicalize(workspace)?;
    let prefix = canon_ws
        .strip_prefix(&canon_root)
        .map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default();
    Ok((root, prefix))
}

fn validate_paths(paths: &[String]) -> AppResult<()> {
    for p in paths {
        let path = Path::new(p);
        if p.is_empty()
            || path.is_absolute()
            || path
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return Err(AppError::InvalidInput(format!("Invalid path: {p}")));
        }
    }
    Ok(())
}

/// App-held credentials for the remote's host, if the user added a token.
fn askpass_for(settings: &Settings, url: Option<&str>) -> Option<Askpass> {
    let host = git::https_host(url?)?;
    settings
        .git_hosts
        .iter()
        .find(|h| h.host == host)
        .map(|h| Askpass {
            key: token_key(&h.host),
            username: h.username.clone(),
        })
}

fn token_key(host: &str) -> String {
    format!("git/{host}")
}

async fn remote_askpass(
    git: &Git,
    root: &Path,
    settings: &SettingsStore,
) -> AppResult<Option<Askpass>> {
    let url = match git.default_remote(root).await? {
        Some(remote) => git.remote_url(root, &remote).await?,
        None => None,
    };
    Ok(askpass_for(&settings.get(), url.as_deref()))
}

#[tauri::command]
pub async fn git_overview(
    git: State<'_, Git>,
    workspace_path: String,
    all_files: bool,
) -> AppResult<GitOverview> {
    let version = match git.version().await {
        Ok(v) => v,
        Err(AppError::GitMissing) => {
            return Ok(GitOverview {
                version: None,
                version_ok: false,
                repo: None,
            });
        }
        Err(e) => return Err(e),
    };
    let version_ok = (version.0, version.1) >= git::MIN_VERSION;
    let ws = workspace_dir(&workspace_path)?;
    let repo = match git.repo_root(&ws).await? {
        None => None,
        Some(_) => {
            let (root, prefix) = repo_of(&git, &ws).await?;
            let pathspec = (!all_files && !prefix.is_empty()).then_some(prefix.as_str());
            let status = git.status(&root, pathspec).await?;
            let other_staged = if pathspec.is_some() {
                git.status(&root, None)
                    .await?
                    .files
                    .iter()
                    .filter(|f| {
                        f.index != '.' && !f.untracked && !f.path.starts_with(&format!("{prefix}/"))
                    })
                    .count()
            } else {
                0
            };
            let remote_url = match git.default_remote(&root).await? {
                Some(r) => git.remote_url(&root, &r).await?,
                None => None,
            };
            Some(RepoInfo {
                root: root.display().to_string(),
                workspace_prefix: prefix,
                branches: git.branches(&root).await?,
                identity: git.identity(&root).await?,
                status,
                other_staged,
                remote_url,
            })
        }
    };
    Ok(GitOverview {
        version: Some(format!("{}.{}.{}", version.0, version.1, version.2)),
        version_ok,
        repo,
    })
}

#[tauri::command]
pub async fn git_init(git: State<'_, Git>, workspace_path: String) -> AppResult<()> {
    git.init(&workspace_dir(&workspace_path)?).await
}

#[tauri::command]
pub async fn git_diff(
    git: State<'_, Git>,
    workspace_path: String,
    path: String,
    staged: bool,
    untracked: bool,
) -> AppResult<String> {
    validate_paths(std::slice::from_ref(&path))?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.diff(&root, &path, staged, untracked).await
}

#[tauri::command]
pub async fn git_stage(
    git: State<'_, Git>,
    workspace_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    validate_paths(&paths)?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.stage(&root, &paths).await
}

#[tauri::command]
pub async fn git_unstage(
    git: State<'_, Git>,
    workspace_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    validate_paths(&paths)?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.unstage(&root, &paths).await
}

#[tauri::command]
pub async fn git_discard(
    git: State<'_, Git>,
    workspace_path: String,
    tracked: Vec<String>,
    untracked: Vec<String>,
) -> AppResult<()> {
    validate_paths(&tracked)?;
    validate_paths(&untracked)?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.discard(&root, &tracked, &untracked).await
}

/// Commits staged changes after scanning them for likely secrets. With
/// `confirmed` false and findings present, nothing is committed.
#[tauri::command]
pub async fn git_commit(
    git: State<'_, Git>,
    workspace_path: String,
    message: String,
    confirmed: bool,
) -> AppResult<CommitOutcome> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    if !confirmed {
        let mut findings = secret_scan::scan_diff(&git.staged_diff(&root).await?);
        let staged: Vec<String> = git
            .status(&root, None)
            .await?
            .files
            .into_iter()
            .filter(|f| f.index != '.' && f.index != 'D' && !f.untracked)
            .map(|f| f.path)
            .collect();
        for path in staged {
            let content = if path.ends_with(".json") {
                git.staged_content(&root, &path).await.ok()
            } else {
                None
            };
            findings.extend(secret_scan::scan_file(&path, content.as_deref()));
        }
        if !findings.is_empty() {
            return Ok(CommitOutcome::NeedsConfirmation { findings });
        }
    }
    Ok(CommitOutcome::Committed {
        short: git.commit(&root, &message).await?,
    })
}

#[tauri::command]
pub async fn git_log(
    git: State<'_, Git>,
    workspace_path: String,
    all_files: bool,
) -> AppResult<Vec<Commit>> {
    let (root, prefix) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let pathspec = (!all_files && !prefix.is_empty()).then_some(prefix.as_str());
    git.log(&root, pathspec, 50).await
}

#[tauri::command]
pub async fn git_switch(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
    create: bool,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    if create {
        git.create_branch(&root, &name).await
    } else {
        git.switch(&root, &name).await
    }
}

#[tauri::command]
pub async fn git_fetch(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let ask = remote_askpass(&git, &root, &settings).await?;
    git.fetch(&root, ask).await
}

#[tauri::command]
pub async fn git_pull(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let ask = remote_askpass(&git, &root, &settings).await?;
    git.pull(&root, ask).await
}

#[tauri::command]
pub async fn git_push(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let ask = remote_askpass(&git, &root, &settings).await?;
    git.push(&root, ask).await
}

/// Returns true if the merge stopped with conflicts.
#[tauri::command]
pub async fn git_merge_upstream(git: State<'_, Git>, workspace_path: String) -> AppResult<bool> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.merge_upstream(&root).await
}

#[tauri::command]
pub async fn git_abort_merge(git: State<'_, Git>, workspace_path: String) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.abort_merge(&root).await
}

#[tauri::command]
pub fn git_cancel(git: State<'_, Git>) -> bool {
    git.cancel()
}

/// Clones into `parent/name` and returns the new folder's path.
#[tauri::command]
pub async fn git_clone(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    url: String,
    parent: String,
    name: String,
) -> AppResult<String> {
    let url = url.trim();
    if url.is_empty() {
        return Err(AppError::InvalidInput("Enter a repository URL.".into()));
    }
    if url.starts_with('-') {
        return Err(AppError::InvalidInput("Invalid repository URL.".into()));
    }
    let name = crate::fsutil::file_stem_for(name.trim());
    let parent = PathBuf::from(parent.trim());
    if !parent.is_dir() {
        return Err(AppError::NotADirectory(parent.display().to_string()));
    }
    let dest = parent.join(&name);
    let ask = askpass_for(&settings.get(), Some(url));
    git.clone_repo(url, &dest, ask).await?;
    Ok(dest.display().to_string())
}

#[tauri::command]
pub async fn git_set_identity(git: State<'_, Git>, name: String, email: String) -> AppResult<()> {
    git.set_global_identity(&name, &email).await
}

/// Stores an access token for an HTTPS Git host in the OS credential store.
#[tauri::command]
pub async fn git_set_token(
    secrets: State<'_, Secrets>,
    settings: State<'_, SettingsStore>,
    host: String,
    username: String,
    token: String,
) -> AppResult<Settings> {
    if secrets.mode() != StorageMode::Os {
        return Err(AppError::InvalidInput(
            "Storing Git tokens needs an OS credential store, which isn't available. Use Git's own credential helper instead.".into(),
        ));
    }
    let host = host
        .trim()
        .trim_start_matches("https://")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if host.is_empty() || host.contains('/') || host.contains(' ') {
        return Err(AppError::InvalidInput(
            "Enter a host name such as github.com.".into(),
        ));
    }
    if token.trim().is_empty() {
        return Err(AppError::InvalidInput("Enter the access token.".into()));
    }
    let username = if username.trim().is_empty() {
        "x-access-token".to_string()
    } else {
        username.trim().to_string()
    };
    let (s, key, value) = (
        secrets.inner().clone(),
        token_key(&host),
        token.trim().to_string(),
    );
    tauri::async_runtime::spawn_blocking(move || s.set(&key, &value))
        .await
        .map_err(|e| AppError::Git(e.to_string()))??;
    settings.set_git_host(GitHost { host, username })
}

#[tauri::command]
pub async fn git_remove_token(
    secrets: State<'_, Secrets>,
    settings: State<'_, SettingsStore>,
    host: String,
) -> AppResult<Settings> {
    let (s, key) = (secrets.inner().clone(), token_key(&host));
    tauri::async_runtime::spawn_blocking(move || s.delete(&key))
        .await
        .map_err(|e| AppError::Git(e.to_string()))??;
    settings.remove_git_host(&host)
}

/// Askpass mode: when Git runs this executable as `GIT_ASKPASS`, answer the
/// prompt from the OS credential store and exit. Returns the exit code, or
/// None when not in askpass mode.
pub fn askpass_main() -> Option<i32> {
    let key = std::env::var(git::ASKPASS_KEY_ENV).ok()?;
    let prompt = std::env::args().nth(1).unwrap_or_default();
    let username = std::env::var(git::ASKPASS_USER_ENV).unwrap_or_default();
    let store = SecretStore::detect();
    if store.mode() != StorageMode::Os {
        return Some(1);
    }
    match store.get(&key) {
        Ok(Some(token)) => {
            println!("{}", git::askpass_answer(&prompt, &username, &token));
            Some(0)
        }
        _ => Some(1),
    }
}
