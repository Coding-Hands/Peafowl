//! Tauri commands for Git. Paths from the UI are repository-relative and
//! validated; pathspecs are always literal (`GIT_LITERAL_PATHSPECS`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::{self, Askpass, Branches, Commit, Git, Identity, Incoming, Remote, Stash, Status};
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
    /// URL of the default remote (the upstream's, else origin, else the first).
    pub remote_url: Option<String>,
    pub remotes: Vec<Remote>,
    pub stashes: Vec<Stash>,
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

/// App-held credentials for a remote URL: the access token for its HTTPS
/// host, or SSH key passphrases for an SSH remote.
fn askpass_for(settings: &Settings, url: Option<&str>) -> Option<Askpass> {
    let url = url?;
    if git::is_ssh_url(url) {
        return (!settings.ssh_keys.is_empty()).then_some(Askpass::Ssh);
    }
    let host = git::https_host(url)?;
    settings
        .git_hosts
        .iter()
        .find(|h| h.host == host)
        .map(|h| Askpass::Token {
            key: token_key(&h.host),
            username: h.username.clone(),
        })
}

fn token_key(host: &str) -> String {
    format!("git/{host}")
}

/// App-held credentials for `remote`, or for the default remote when None.
async fn remote_askpass(
    git: &Git,
    root: &Path,
    settings: &SettingsStore,
    remote: Option<&str>,
) -> AppResult<Option<Askpass>> {
    let remote = match remote {
        Some(r) => Some(r.to_string()),
        None => git.default_remote(root).await?,
    };
    let url = match remote {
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
                remotes: git.remotes_detailed(&root).await?,
                stashes: git.stash_list(&root).await?,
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
    amend: bool,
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
            // One Git process per file, so only for files whose content is checked.
            let content = if secret_scan::reads_content(&path) {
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
        short: git.commit_opts(&root, &message, amend).await?,
    })
}

#[tauri::command]
pub async fn git_log(
    git: State<'_, Git>,
    workspace_path: String,
    all_files: bool,
    skip: Option<usize>,
    limit: Option<usize>,
) -> AppResult<Vec<Commit>> {
    let (root, prefix) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let pathspec = (!all_files && !prefix.is_empty()).then_some(prefix.as_str());
    let limit = limit.unwrap_or(50).clamp(1, 1000);
    git.log(&root, pathspec, limit, skip.unwrap_or(0)).await
}

#[tauri::command]
pub async fn git_last_commit_message(
    git: State<'_, Git>,
    workspace_path: String,
) -> AppResult<String> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.last_commit_message(&root).await
}

#[tauri::command]
pub async fn git_show(
    git: State<'_, Git>,
    workspace_path: String,
    hash: String,
) -> AppResult<String> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.show(&root, hash.trim()).await
}

#[tauri::command]
pub async fn git_switch(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
    create: bool,
    track: Option<String>,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    if let Some(remote_branch) = track {
        git.switch_tracking(&root, &name, &remote_branch).await
    } else if create {
        git.create_branch(&root, &name).await
    } else {
        git.switch(&root, &name).await
    }
}

#[tauri::command]
pub async fn git_delete_branch(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
    force: bool,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.delete_branch(&root, &name, force).await
}

#[tauri::command]
pub async fn git_rename_branch(
    git: State<'_, Git>,
    workspace_path: String,
    old: String,
    new: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.rename_branch(&root, &old, new.trim()).await
}

#[tauri::command]
pub async fn git_delete_remote_branch(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
    remote: String,
    name: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let ask = remote_askpass(&git, &root, &settings, Some(&remote)).await?;
    git.delete_remote_branch(&root, &remote, &name, ask).await
}

/// Merges another branch into the current one. Returns true if the merge
/// stopped with conflicts. Refuses while tracked files have changes, so an
/// aborted merge can always return to a clean state.
#[tauri::command]
pub async fn git_merge_branch(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
) -> AppResult<bool> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    if git
        .status(&root, None)
        .await?
        .files
        .iter()
        .any(|f| !f.untracked)
    {
        return Err(AppError::GitLocalChanges(
            "You have uncommitted changes. Commit or stash them before merging, so the merge can be cleanly aborted if needed.".into(),
        ));
    }
    git.merge(&root, &name).await
}

/// Stashes all changes in the repository. Returns false if there was nothing to stash.
#[tauri::command]
pub async fn git_stash_push(
    git: State<'_, Git>,
    workspace_path: String,
    message: String,
) -> AppResult<bool> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.stash_push(&root, &message).await
}

/// Applies a stash (and with `pop` drops it). Returns true if it stopped with conflicts.
#[tauri::command]
pub async fn git_stash_apply(
    git: State<'_, Git>,
    workspace_path: String,
    index: u32,
    pop: bool,
) -> AppResult<bool> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.stash_apply(&root, index, pop).await
}

#[tauri::command]
pub async fn git_stash_drop(
    git: State<'_, Git>,
    workspace_path: String,
    index: u32,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.stash_drop(&root, index).await
}

/// Fetches every remote, each with its own credentials. Keeps going when one
/// remote fails and reports the first failure.
#[tauri::command]
pub async fn git_fetch(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
    background: Option<bool>,
) -> AppResult<()> {
    let background = background.unwrap_or(false);
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let remotes = git.remotes(&root).await?;
    if remotes.len() <= 1 {
        let ask = remote_askpass(&git, &root, &settings, None).await?;
        return git.fetch(&root, ask, None, background).await;
    }
    let mut first_err = None;
    for remote in &remotes {
        let ask = remote_askpass(&git, &root, &settings, Some(remote)).await?;
        match git.fetch(&root, ask, Some(remote), background).await {
            Ok(()) => {}
            Err(AppError::Cancelled) => return Err(AppError::Cancelled),
            Err(e) => {
                first_err.get_or_insert(match e {
                    AppError::Git(m) => AppError::Git(format!("Fetching \"{remote}\": {m}")),
                    other => other,
                });
            }
        }
    }
    first_err.map_or(Ok(()), Err)
}

/// The upstream commits a pull would bring in, and the files they change
/// (repository-relative). Read from the last fetch; nothing is downloaded.
#[tauri::command]
pub async fn git_incoming(git: State<'_, Git>, workspace_path: String) -> AppResult<Incoming> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.incoming(&root, 50).await
}

#[tauri::command]
pub async fn git_pull(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let ask = remote_askpass(&git, &root, &settings, None).await?;
    git.pull(&root, ask).await
}

/// Pushes to the upstream; a branch without one is published to `remote`
/// (or the default remote) and starts tracking it.
#[tauri::command]
pub async fn git_push(
    git: State<'_, Git>,
    settings: State<'_, SettingsStore>,
    workspace_path: String,
    remote: Option<String>,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let remote = remote.as_deref().map(str::trim).filter(|r| !r.is_empty());
    let ask = remote_askpass(&git, &root, &settings, remote).await?;
    git.push(&root, ask, remote).await
}

#[tauri::command]
pub async fn git_add_remote(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
    url: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.add_remote(&root, name.trim(), &url).await
}

/// Renames a remote and/or changes its URL.
#[tauri::command]
pub async fn git_update_remote(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
    new_name: Option<String>,
    url: Option<String>,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let mut name = name.trim().to_string();
    if let Some(new) = new_name.as_deref().map(str::trim).filter(|n| *n != name) {
        git.rename_remote(&root, &name, new).await?;
        name = new.to_string();
    }
    if let Some(url) = url {
        git.set_remote_url(&root, &name, &url).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn git_remove_remote(
    git: State<'_, Git>,
    workspace_path: String,
    name: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.remove_remote(&root, name.trim()).await
}

/// Makes the current branch track `upstream` (for example "origin/main").
#[tauri::command]
pub async fn git_set_upstream(
    git: State<'_, Git>,
    workspace_path: String,
    upstream: String,
) -> AppResult<()> {
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.set_upstream(&root, upstream.trim()).await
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

/// Takes one side of a conflicted file ("ours" or "theirs").
#[tauri::command]
pub async fn git_resolve_conflict(
    git: State<'_, Git>,
    workspace_path: String,
    path: String,
    side: String,
) -> AppResult<()> {
    validate_paths(std::slice::from_ref(&path))?;
    let ours = match side.as_str() {
        "ours" => true,
        "theirs" => false,
        _ => return Err(AppError::InvalidInput(format!("Unknown side: {side}"))),
    };
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.resolve_conflict(&root, &path, ours).await
}

/// Stages a conflicted file once it has no conflict markers (and parses, for JSON).
#[tauri::command]
pub async fn git_mark_resolved(
    git: State<'_, Git>,
    workspace_path: String,
    path: String,
) -> AppResult<()> {
    validate_paths(std::slice::from_ref(&path))?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    git.mark_resolved(&root, &path).await
}

/// Opens a repository file in the system's default editor for its type.
#[tauri::command]
pub async fn git_open_file(
    git: State<'_, Git>,
    workspace_path: String,
    path: String,
) -> AppResult<()> {
    validate_paths(std::slice::from_ref(&path))?;
    let (root, _) = repo_of(&git, &workspace_dir(&workspace_path)?).await?;
    let full = root.join(&path);
    if !full.is_file() {
        return Err(AppError::NotFound(format!(
            "{path} doesn't exist in the working folder."
        )));
    }
    tauri_plugin_opener::open_path(&full, None::<&str>)
        .map_err(|e| AppError::InvalidInput(format!("Could not open {path}: {e}")))
}

/// Stores the passphrase of an SSH key file in the OS credential store, so
/// Git operations over SSH can unlock the key without a terminal.
#[tauri::command]
pub async fn git_set_ssh_passphrase(
    secrets: State<'_, Secrets>,
    settings: State<'_, SettingsStore>,
    key_path: String,
    passphrase: String,
) -> AppResult<Settings> {
    if secrets.mode() != StorageMode::Os {
        return Err(AppError::InvalidInput(
            "Storing SSH passphrases needs an OS credential store, which isn't available. Use ssh-agent instead.".into(),
        ));
    }
    let key_path = key_path.trim().to_string();
    if key_path.is_empty() || !Path::new(&key_path).is_file() {
        return Err(AppError::InvalidInput(
            "Choose your private key file (for example ~/.ssh/id_ed25519).".into(),
        ));
    }
    if passphrase.is_empty() {
        return Err(AppError::InvalidInput("Enter the key's passphrase.".into()));
    }
    let (s, key) = (secrets.inner().clone(), git::ssh_secret_key(&key_path));
    tauri::async_runtime::spawn_blocking(move || s.set(&key, &passphrase))
        .await
        .map_err(|e| AppError::Git(e.to_string()))??;
    settings.add_ssh_key(key_path)
}

#[tauri::command]
pub async fn git_remove_ssh_passphrase(
    secrets: State<'_, Secrets>,
    settings: State<'_, SettingsStore>,
    key_path: String,
) -> AppResult<Settings> {
    let (s, key) = (secrets.inner().clone(), git::ssh_secret_key(&key_path));
    tauri::async_runtime::spawn_blocking(move || s.delete(&key))
        .await
        .map_err(|e| AppError::Git(e.to_string()))??;
    settings.remove_ssh_key(&key_path)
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
    if key == git::ASKPASS_SSH_MODE {
        // Only key passphrases: anything else (like "continue connecting
        // to an unknown host?") is refused, so the user decides in a terminal.
        let Some(path) = git::ssh_prompt_key_path(&prompt) else {
            return Some(1);
        };
        return match store.get(&git::ssh_secret_key(path)) {
            Ok(Some(passphrase)) => {
                println!("{passphrase}");
                Some(0)
            }
            _ => Some(1),
        };
    }
    match store.get(&key) {
        Ok(Some(token)) => {
            println!("{}", git::askpass_answer(&prompt, &username, &token));
            Some(0)
        }
        _ => Some(1),
    }
}
