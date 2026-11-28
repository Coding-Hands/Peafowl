//! Git integration through the user's installed Git CLI (plan §6.6).
//!
//! Using the real `git` keeps behaviour identical to the user's terminal:
//! the same config, credential helpers, SSH agent and hooks. Every call:
//! - runs with no terminal and `GIT_TERMINAL_PROMPT=0`, so Git never waits on
//!   a prompt the user can't see;
//! - has a timeout, and network operations can be cancelled;
//! - uses machine-readable output (`--porcelain=v2 -z`, `--format`).
//!
//! Safety (plan §6.6): pull is fast-forward only; merging diverged branches
//! is an explicit action; Git's own refusal to overwrite local changes is
//! surfaced as-is; discarded untracked files go to the trash.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;
use tokio::sync::oneshot;

use crate::error::{AppError, AppResult};

const LOCAL_TIMEOUT: Duration = Duration::from_secs(30);
const NETWORK_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
/// `git restore` and `git switch` need 2.23; 2.25 adds the status details we parse.
pub const MIN_VERSION: (u32, u32) = (2, 25);

/// Environment variable that puts this executable in askpass mode.
pub const ASKPASS_KEY_ENV: &str = "PEAFOWL_ASKPASS_KEY";
pub const ASKPASS_USER_ENV: &str = "PEAFOWL_ASKPASS_USER";

fn git_err(message: impl Into<String>) -> AppError {
    AppError::Git(message.into())
}

/// Credentials the app hands to Git through `GIT_ASKPASS` for one operation.
#[derive(Debug, Clone)]
pub struct Askpass {
    /// Credential-store key holding the token.
    pub key: String,
    pub username: String,
}

#[derive(Default)]
pub struct Git {
    /// Program to run (normally "git").
    program: String,
    /// Tests: ignore the user's global/system config.
    isolated_config: Option<PathBuf>,
    pending: Mutex<Option<oneshot::Sender<()>>>,
}

struct Output {
    stdout: Vec<u8>,
    stderr: String,
    code: i32,
}

impl Output {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

#[derive(Default, Clone)]
struct RunOpts {
    network: bool,
    askpass: Option<Askpass>,
    /// Exit codes other than 0 that are not errors.
    ok_codes: &'static [i32],
}

impl Git {
    pub fn new() -> Self {
        Self {
            program: "git".into(),
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub fn isolated(config: PathBuf) -> Self {
        Self {
            program: "git".into(),
            isolated_config: Some(config),
            ..Self::default()
        }
    }

    /// Cancels the running network operation, if any.
    pub fn cancel(&self) -> bool {
        self.pending
            .lock()
            .unwrap()
            .take()
            .is_some_and(|tx| tx.send(()).is_ok())
    }

    async fn run(&self, cwd: &Path, args: &[&str], opts: RunOpts) -> AppResult<Output> {
        let mut cmd = Command::new(&self.program);
        cmd.current_dir(cwd)
            .args(["-c", "core.quotepath=false", "-c", "color.ui=false"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("GIT_TERMINAL_PROMPT", "0")
            // Paths from the UI are file names, never pathspec magic like ":(glob)".
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("LC_ALL", "C")
            .env("LANGUAGE", "C");
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes
        if let Some(cfg) = &self.isolated_config {
            cmd.env("GIT_CONFIG_GLOBAL", cfg)
                .env("GIT_CONFIG_NOSYSTEM", "1");
        }
        if let Some(ask) = &opts.askpass {
            // Replace credential helpers for this call so the app's token is
            // used; Git asks our askpass helper, which reads the token from
            // the OS credential store. The token is never in the environment.
            let exe = std::env::current_exe().map_err(|e| git_err(e.to_string()))?;
            cmd.args(["-c", "credential.helper="])
                .env("GIT_ASKPASS", exe)
                .env(ASKPASS_KEY_ENV, &ask.key)
                .env(ASKPASS_USER_ENV, &ask.username);
        }
        cmd.args(args);

        let child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::GitMissing
            } else {
                git_err(format!("Could not run git: {e}"))
            }
        })?;

        let (tx, rx) = oneshot::channel::<()>();
        if opts.network {
            *self.pending.lock().unwrap() = Some(tx);
        }
        let timeout = if opts.network {
            NETWORK_TIMEOUT
        } else {
            LOCAL_TIMEOUT
        };
        let result = tokio::select! {
            out = child.wait_with_output() => out.map_err(|e| git_err(e.to_string())),
            _ = rx, if opts.network => Err(AppError::Cancelled),
            _ = tokio::time::sleep(timeout) => Err(git_err(format!(
                "git {} took longer than {} s and was stopped.",
                args.first().unwrap_or(&""),
                timeout.as_secs()
            ))),
        };
        if opts.network {
            self.pending.lock().unwrap().take();
        }
        let out = result?;
        let output = Output {
            stdout: out.stdout,
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
            code: out.status.code().unwrap_or(-1),
        };
        if output.code != 0 && !opts.ok_codes.contains(&output.code) {
            return Err(classify(args, &output));
        }
        Ok(output)
    }

    async fn local(&self, cwd: &Path, args: &[&str]) -> AppResult<Output> {
        self.run(cwd, args, RunOpts::default()).await
    }

    pub async fn version(&self) -> AppResult<(u32, u32, u32)> {
        let out = self.local(&std::env::temp_dir(), &["--version"]).await?;
        parse_version(&out.text())
            .ok_or_else(|| git_err(format!("Unexpected git --version output: {}", out.text())))
    }

    /// The repository containing `dir`, or None if it isn't in one.
    pub async fn repo_root(&self, dir: &Path) -> AppResult<Option<PathBuf>> {
        let out = self
            .run(
                dir,
                &["rev-parse", "--show-toplevel"],
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?;
        if out.code != 0 {
            return Ok(None);
        }
        Ok(Some(PathBuf::from(out.text().trim())))
    }

    pub async fn init(&self, dir: &Path) -> AppResult<()> {
        self.local(dir, &["init"]).await.map(|_| ())
    }

    pub async fn status(&self, root: &Path, pathspec: Option<&str>) -> AppResult<Status> {
        let mut args = vec![
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ];
        if let Some(p) = pathspec {
            args.extend(["--", p]);
        }
        let out = self.local(root, &args).await?;
        let mut status = parse_status(&out.stdout);
        status.merging = self.git_path_exists(root, "MERGE_HEAD").await;
        Ok(status)
    }

    async fn git_path_exists(&self, root: &Path, name: &str) -> bool {
        match self.local(root, &["rev-parse", "--git-path", name]).await {
            Ok(out) => {
                let p = PathBuf::from(out.text().trim());
                if p.is_absolute() {
                    p.exists()
                } else {
                    root.join(p).exists()
                }
            }
            Err(_) => false,
        }
    }

    /// Unified diff of one file. `untracked` files are shown as all-added.
    pub async fn diff(
        &self,
        root: &Path,
        path: &str,
        staged: bool,
        untracked: bool,
    ) -> AppResult<String> {
        let text = if untracked {
            let full = root.join(path);
            let bytes = tokio::fs::read(&full).await?;
            if bytes.contains(&0) {
                return Ok(format!("Binary file {path} ({} bytes)", bytes.len()));
            }
            let content = String::from_utf8_lossy(&bytes);
            let lines: Vec<&str> = content.lines().collect();
            let mut out = format!(
                "--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n",
                lines.len()
            );
            for l in lines {
                out.push('+');
                out.push_str(l);
                out.push('\n');
            }
            out
        } else {
            let mut args = vec!["diff", "--no-ext-diff", "--no-color"];
            if staged {
                args.push("--cached");
            }
            args.extend(["--", path]);
            self.local(root, &args).await?.text()
        };
        if text.len() > MAX_DIFF_BYTES {
            return Ok(format!(
                "The diff is larger than {} MB and isn't shown.",
                MAX_DIFF_BYTES / 1024 / 1024
            ));
        }
        Ok(text)
    }

    pub async fn stage(&self, root: &Path, paths: &[String]) -> AppResult<()> {
        let mut args = vec!["add", "-A", "--"];
        args.extend(paths.iter().map(String::as_str));
        self.local(root, &args).await.map(|_| ())
    }

    pub async fn unstage(&self, root: &Path, paths: &[String]) -> AppResult<()> {
        // `restore --staged` needs a HEAD; before the first commit use `rm --cached`.
        let has_head = self
            .run(
                root,
                &["rev-parse", "--verify", "-q", "HEAD"],
                RunOpts {
                    ok_codes: &[1],
                    ..Default::default()
                },
            )
            .await?
            .code
            == 0;
        let mut args: Vec<&str> = if has_head {
            vec!["restore", "--staged", "--"]
        } else {
            vec!["rm", "--cached", "-q", "-r", "--"]
        };
        args.extend(paths.iter().map(String::as_str));
        self.local(root, &args).await.map(|_| ())
    }

    /// Discards unstaged changes. Tracked files are restored from the index;
    /// untracked files are moved to the OS trash (recoverable).
    pub async fn discard(
        &self,
        root: &Path,
        tracked: &[String],
        untracked: &[String],
    ) -> AppResult<()> {
        if !tracked.is_empty() {
            let mut args = vec!["restore", "--worktree", "--"];
            args.extend(tracked.iter().map(String::as_str));
            self.local(root, &args).await?;
        }
        for path in untracked {
            let full = safe_join(root, path)?;
            crate::items::move_to_trash(&full)?;
        }
        Ok(())
    }

    pub async fn identity(&self, root: &Path) -> AppResult<Identity> {
        let get = |key: &'static str| async move {
            self.run(
                root,
                &["config", "--get", key],
                RunOpts {
                    ok_codes: &[1],
                    ..Default::default()
                },
            )
            .await
            .map(|o| o.text().trim().to_string())
        };
        Ok(Identity {
            name: get("user.name").await?,
            email: get("user.email").await?,
        })
    }

    pub async fn set_global_identity(&self, name: &str, email: &str) -> AppResult<()> {
        if name.trim().is_empty() || email.trim().is_empty() {
            return Err(AppError::InvalidInput(
                "Enter both a name and an email.".into(),
            ));
        }
        let home = std::env::temp_dir();
        self.local(&home, &["config", "--global", "user.name", name.trim()])
            .await?;
        self.local(&home, &["config", "--global", "user.email", email.trim()])
            .await?;
        Ok(())
    }

    /// The staged (index) version of a file.
    pub async fn staged_content(&self, root: &Path, path: &str) -> AppResult<String> {
        let spec = format!(":{path}");
        Ok(self.local(root, &["show", &spec]).await?.text())
    }

    /// Staged diff with no context, for the secret scan.
    pub async fn staged_diff(&self, root: &Path) -> AppResult<String> {
        Ok(self
            .local(
                root,
                &["diff", "--cached", "--no-ext-diff", "--no-color", "-U0"],
            )
            .await?
            .text())
    }

    pub async fn commit(&self, root: &Path, message: &str) -> AppResult<String> {
        if message.trim().is_empty() {
            return Err(AppError::InvalidInput("Enter a commit message.".into()));
        }
        let id = self.identity(root).await?;
        if id.name.is_empty() || id.email.is_empty() {
            return Err(AppError::GitIdentityMissing);
        }
        self.local(root, &["commit", "-m", message.trim_end()])
            .await?;
        Ok(self
            .local(root, &["rev-parse", "--short", "HEAD"])
            .await?
            .text()
            .trim()
            .to_string())
    }

    pub async fn log(
        &self,
        root: &Path,
        pathspec: Option<&str>,
        limit: usize,
    ) -> AppResult<Vec<Commit>> {
        let n = format!("-{limit}");
        let mut args = vec!["log", &n, "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e"];
        if let Some(p) = pathspec {
            args.extend(["--", p]);
        }
        let out = self
            .run(
                root,
                &args,
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?;
        if out.code != 0 {
            return Ok(vec![]); // no commits yet
        }
        Ok(out
            .text()
            .split('\x1e')
            .filter_map(|rec| {
                let f: Vec<&str> = rec.trim_matches(['\n', '\r']).split('\x1f').collect();
                (f.len() == 5).then(|| Commit {
                    hash: f[0].into(),
                    short: f[1].into(),
                    author: f[2].into(),
                    date: f[3].into(),
                    subject: f[4].into(),
                })
            })
            .collect())
    }

    pub async fn branches(&self, root: &Path) -> AppResult<Branches> {
        let out = self
            .local(
                root,
                &[
                    "branch",
                    "-a",
                    "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)",
                ],
            )
            .await?;
        let mut b = Branches::default();
        for line in out.text().lines() {
            let f: Vec<&str> = line.split('\x1f').collect();
            if f.len() < 4 {
                continue;
            }
            if f[1].starts_with("refs/heads/") {
                if f[0] == "*" {
                    b.current = Some(f[2].to_string());
                }
                b.local.push(Branch {
                    name: f[2].into(),
                    upstream: (!f[3].is_empty()).then(|| f[3].into()),
                });
            } else if f[1].starts_with("refs/remotes/") && !f[1].ends_with("/HEAD") {
                b.remote.push(f[2].into());
            }
        }
        Ok(b)
    }

    /// Switches to a local branch, or creates a tracking branch for `origin/x`.
    pub async fn switch(&self, root: &Path, name: &str) -> AppResult<()> {
        validate_branch_name(name)?;
        self.local(root, &["switch", name]).await.map(|_| ())
    }

    pub async fn create_branch(&self, root: &Path, name: &str) -> AppResult<()> {
        validate_branch_name(name)?;
        self.local(root, &["switch", "-c", name]).await.map(|_| ())
    }

    pub async fn remote_url(&self, root: &Path, remote: &str) -> AppResult<Option<String>> {
        let out = self
            .run(
                root,
                &["remote", "get-url", remote],
                RunOpts {
                    ok_codes: &[2, 128],
                    ..Default::default()
                },
            )
            .await?;
        Ok((out.code == 0).then(|| out.text().trim().to_string()))
    }

    pub async fn remotes(&self, root: &Path) -> AppResult<Vec<String>> {
        Ok(self
            .local(root, &["remote"])
            .await?
            .text()
            .lines()
            .map(str::to_string)
            .collect())
    }

    /// The remote to talk to: the upstream's remote, else "origin", else the only one.
    pub async fn default_remote(&self, root: &Path) -> AppResult<Option<String>> {
        let up = self
            .run(
                root,
                &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?;
        if up.code == 0
            && let Some((remote, _)) = up.text().trim().split_once('/')
        {
            return Ok(Some(remote.to_string()));
        }
        let remotes = self.remotes(root).await?;
        Ok(remotes
            .iter()
            .find(|r| *r == "origin")
            .or(remotes.first())
            .cloned())
    }

    fn net(askpass: Option<Askpass>) -> RunOpts {
        RunOpts {
            network: true,
            askpass,
            ok_codes: &[],
        }
    }

    pub async fn fetch(&self, root: &Path, askpass: Option<Askpass>) -> AppResult<()> {
        self.run(root, &["fetch", "--prune"], Self::net(askpass))
            .await
            .map(|_| ())
    }

    /// Fast-forward-only pull. Diverged branches return `GitDiverged`.
    pub async fn pull(&self, root: &Path, askpass: Option<Askpass>) -> AppResult<()> {
        self.run(
            root,
            &["pull", "--ff-only", "--no-rebase"],
            Self::net(askpass),
        )
        .await
        .map(|_| ())
    }

    /// Merges the upstream into the current branch. Returns true if the merge
    /// stopped with conflicts (the repository is then mid-merge).
    pub async fn merge_upstream(&self, root: &Path) -> AppResult<bool> {
        let out = self
            .run(
                root,
                &["merge", "--no-edit", "--no-ff", "@{u}"],
                RunOpts {
                    ok_codes: &[1],
                    ..Default::default()
                },
            )
            .await?;
        Ok(out.code == 1)
    }

    pub async fn abort_merge(&self, root: &Path) -> AppResult<()> {
        self.local(root, &["merge", "--abort"]).await.map(|_| ())
    }

    pub async fn push(&self, root: &Path, askpass: Option<Askpass>) -> AppResult<()> {
        let has_upstream = self
            .run(
                root,
                &["rev-parse", "--abbrev-ref", "@{u}"],
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?
            .code
            == 0;
        if has_upstream {
            return self
                .run(root, &["push"], Self::net(askpass))
                .await
                .map(|_| ());
        }
        let remote = self
            .default_remote(root)
            .await?
            .ok_or_else(|| git_err("This repository has no remote to push to."))?;
        self.run(root, &["push", "-u", &remote, "HEAD"], Self::net(askpass))
            .await
            .map(|_| ())
    }

    pub async fn clone_repo(
        &self,
        url: &str,
        dest: &Path,
        askpass: Option<Askpass>,
    ) -> AppResult<()> {
        let parent = dest
            .parent()
            .ok_or_else(|| AppError::InvalidInput("Invalid destination.".into()))?;
        if dest.exists()
            && std::fs::read_dir(dest)
                .map(|mut d| d.next().is_some())
                .unwrap_or(true)
        {
            return Err(AppError::InvalidInput(format!(
                "{} already exists and isn't empty.",
                dest.display()
            )));
        }
        let dest_str = dest.to_string_lossy().into_owned();
        self.run(parent, &["clone", "--", url, &dest_str], Self::net(askpass))
            .await
            .map(|_| ())
    }
}

fn validate_branch_name(name: &str) -> AppResult<()> {
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.contains("..")
        || name.ends_with('/')
        || name.ends_with(".lock")
        || name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c));
    if bad {
        return Err(AppError::InvalidInput(format!(
            "\"{name}\" is not a valid branch name."
        )));
    }
    Ok(())
}

/// Joins a repo-relative path from Git output, refusing escapes.
fn safe_join(root: &Path, rel: &str) -> AppResult<PathBuf> {
    let p = Path::new(rel);
    if p.is_absolute()
        || p.components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(AppError::InvalidInput(format!("Invalid path: {rel}")));
    }
    Ok(root.join(p))
}

/// Turns a failed git call into a readable error.
fn classify(args: &[&str], out: &Output) -> AppError {
    let msg = if out.stderr.is_empty() {
        out.text().trim().to_string()
    } else {
        out.stderr.clone()
    };
    let lower = msg.to_ascii_lowercase();
    if lower.contains("not possible to fast-forward")
        || lower.contains("diverging branches")
        || lower.contains("have diverged")
    {
        return AppError::GitDiverged;
    }
    if lower.contains("please tell me who you are") || lower.contains("author identity unknown") {
        return AppError::GitIdentityMissing;
    }
    let hint = if lower.contains("terminal prompts disabled")
        || lower.contains("could not read username")
    {
        "\nGit needs credentials for this remote. Set up a credential helper (e.g. Git Credential Manager) or add an access token in the app's Git settings."
    } else if lower.contains("permission denied (publickey)")
        || lower.contains("host key verification failed")
    {
        "\nSSH authentication failed. Make sure your key is loaded in ssh-agent and the host is in known_hosts (connect once from a terminal)."
    } else if lower.contains("non-fast-forward") || lower.contains("fetch first") {
        "\nThe remote has commits you don't have. Pull first."
    } else {
        ""
    };
    git_err(format!(
        "git {} failed: {msg}{hint}",
        args.first().copied().unwrap_or("")
    ))
}

pub fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    // "git version 2.48.1.windows.1"
    let v = text.split_whitespace().nth(2)?;
    let mut parts = v.split('.').map(|p| p.parse::<u32>().ok());
    Some((
        parts.next()??,
        parts.next()??,
        parts.next().flatten().unwrap_or(0),
    ))
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    /// Repository-relative, `/`-separated.
    pub path: String,
    pub orig_path: Option<String>,
    /// Index (staged) status: '.', 'M', 'A', 'D', 'R', 'C', 'T', 'U'.
    pub index: char,
    /// Working-tree (unstaged) status.
    pub worktree: char,
    pub untracked: bool,
    pub conflicted: bool,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub merging: bool,
    pub files: Vec<FileChange>,
}

pub fn parse_status(raw: &[u8]) -> Status {
    let text = String::from_utf8_lossy(raw);
    let mut s = Status::default();
    let mut records = text.split('\0').peekable();
    while let Some(rec) = records.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            let (k, v) = h.split_once(' ').unwrap_or((h, ""));
            match k {
                "branch.head" => {
                    if v == "(detached)" {
                        s.detached = true;
                    } else {
                        s.branch = Some(v.to_string());
                    }
                }
                "branch.upstream" => s.upstream = Some(v.to_string()),
                "branch.ab" => {
                    for part in v.split_whitespace() {
                        if let Some(a) = part.strip_prefix('+') {
                            s.ahead = a.parse().unwrap_or(0);
                        } else if let Some(b) = part.strip_prefix('-') {
                            s.behind = b.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        let kind = rec.chars().next().unwrap_or(' ');
        let xy = |r: &str| {
            let mut c = r.split(' ').nth(1).unwrap_or("..").chars();
            (c.next().unwrap_or('.'), c.next().unwrap_or('.'))
        };
        match kind {
            '1' => {
                let (x, y) = xy(rec);
                let path = rec.splitn(9, ' ').nth(8).unwrap_or("").to_string();
                s.files.push(FileChange {
                    path,
                    index: x,
                    worktree: y,
                    ..Default::default()
                });
            }
            '2' => {
                let (x, y) = xy(rec);
                let path = rec.splitn(10, ' ').nth(9).unwrap_or("").to_string();
                let orig = records.next().map(str::to_string);
                s.files.push(FileChange {
                    path,
                    orig_path: orig,
                    index: x,
                    worktree: y,
                    ..Default::default()
                });
            }
            'u' => {
                let (x, y) = xy(rec);
                let path = rec.splitn(11, ' ').nth(10).unwrap_or("").to_string();
                s.files.push(FileChange {
                    path,
                    index: x,
                    worktree: y,
                    conflicted: true,
                    ..Default::default()
                });
            }
            '?' => s.files.push(FileChange {
                path: rec[2..].to_string(),
                index: '.',
                worktree: '?',
                untracked: true,
                ..Default::default()
            }),
            _ => {}
        }
    }
    s
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub author: String,
    /// ISO 8601.
    pub date: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    pub upstream: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Branches {
    pub current: Option<String>,
    pub local: Vec<Branch>,
    pub remote: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub name: String,
    pub email: String,
}

// ---------------------------------------------------------------------------
// Askpass helper
// ---------------------------------------------------------------------------

/// Answers a Git credential prompt ("Username for 'https://host': " or
/// "Password for 'https://user@host': ").
pub fn askpass_answer(prompt: &str, username: &str, token: &str) -> String {
    if prompt
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("username")
    {
        username.to_string()
    } else {
        token.to_string()
    }
}

/// Lower-cased host of an http(s) remote URL; None for SSH and local remotes.
pub fn https_host(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    matches!(parsed.scheme(), "https" | "http")
        .then(|| parsed.host_str().map(|h| h.to_ascii_lowercase()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A Git runner with an isolated config containing a test identity.
    fn git(dir: &Path) -> Git {
        let cfg = dir.join("gitconfig");
        fs::write(&cfg, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n").unwrap();
        Git::isolated(cfg)
    }

    async fn repo() -> (tempfile::TempDir, Git, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let g = git(dir.path());
        let root = dir.path().join("repo");
        fs::create_dir(&root).unwrap();
        g.init(&root).await.unwrap();
        (dir, g, root)
    }

    #[test]
    fn parses_versions_and_hosts() {
        assert_eq!(
            parse_version("git version 2.48.1.windows.1"),
            Some((2, 48, 1))
        );
        assert_eq!(
            parse_version("git version 2.39.3 (Apple Git-146)"),
            Some((2, 39, 3))
        );
        assert_eq!(
            https_host("https://GitHub.com/a/b.git").as_deref(),
            Some("github.com")
        );
        assert_eq!(https_host("git@github.com:a/b.git"), None);
        assert_eq!(
            askpass_answer("Username for 'https://github.com': ", "me", "tok"),
            "me"
        );
        assert_eq!(
            askpass_answer("Password for 'https://me@github.com': ", "me", "tok"),
            "tok"
        );
    }

    #[test]
    fn parses_porcelain_v2() {
        let raw = "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 a a collections/A/r.request.json\0\
1 A. N... 000000 100644 100644 0 a new file.json\0\
2 R. N... 100644 100644 100644 a a R100 collections/B/x.request.json\0collections/A/x.request.json\0\
u UU N... 100644 100644 100644 100644 a b c conflict.json\0\
? untracked é.json\0";
        let s = parse_status(raw.as_bytes());
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert_eq!((s.ahead, s.behind), (2, 1));
        assert_eq!(s.files.len(), 5);
        assert_eq!(
            s.files[0],
            FileChange {
                path: "collections/A/r.request.json".into(),
                index: '.',
                worktree: 'M',
                ..Default::default()
            }
        );
        assert_eq!(s.files[1].path, "new file.json");
        assert_eq!(
            s.files[2].orig_path.as_deref(),
            Some("collections/A/x.request.json")
        );
        assert!(s.files[3].conflicted);
        assert!(s.files[4].untracked && s.files[4].path == "untracked é.json");
    }

    #[tokio::test]
    async fn stage_commit_diff_log_and_discard() {
        let (_d, g, root) = repo().await;
        assert!(g.repo_root(&root).await.unwrap().is_some());
        fs::create_dir_all(root.join("ws/collections")).unwrap();
        fs::write(root.join("ws/a.json"), "{ \"a\": 1 }\n").unwrap();
        fs::write(root.join("outside.txt"), "x").unwrap();

        // Status can be limited to the workspace folder.
        let st = g.status(&root, Some("ws")).await.unwrap();
        assert_eq!(
            st.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            ["ws/a.json"]
        );
        assert!(
            g.diff(&root, "ws/a.json", false, true)
                .await
                .unwrap()
                .contains("+{ \"a\": 1 }")
        );

        g.stage(&root, &["ws/a.json".into()]).await.unwrap();
        g.unstage(&root, &["ws/a.json".into()]).await.unwrap(); // before first commit
        assert!(g.status(&root, Some("ws")).await.unwrap().files[0].untracked);
        g.stage(&root, &["ws/a.json".into()]).await.unwrap();
        assert!(
            g.staged_diff(&root)
                .await
                .unwrap()
                .contains("+{ \"a\": 1 }")
        );
        let short = g.commit(&root, "Add a").await.unwrap();
        assert!(!short.is_empty());
        assert!(matches!(
            g.commit(&root, "  ").await,
            Err(AppError::InvalidInput(_))
        ));

        fs::write(root.join("ws/a.json"), "{ \"a\": 2 }\n").unwrap();
        let st = g.status(&root, Some("ws")).await.unwrap();
        assert_eq!((st.files[0].index, st.files[0].worktree), ('.', 'M'));
        let diff = g.diff(&root, "ws/a.json", false, false).await.unwrap();
        assert!(diff.contains("-{ \"a\": 1 }") && diff.contains("+{ \"a\": 2 }"));
        g.stage(&root, &["ws/a.json".into()]).await.unwrap();
        g.unstage(&root, &["ws/a.json".into()]).await.unwrap(); // after first commit
        g.discard(&root, &["ws/a.json".into()], &[]).await.unwrap();
        assert_eq!(
            fs::read_to_string(root.join("ws/a.json")).unwrap(),
            "{ \"a\": 1 }\n"
        );

        let log = g.log(&root, Some("ws"), 10).await.unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].subject, "Add a");
        assert!(g.discard(&root, &[], &["../escape".into()]).await.is_err());
    }

    #[tokio::test]
    async fn branches_switch_and_create() {
        let (_d, g, root) = repo().await;
        fs::write(root.join("f"), "1").unwrap();
        g.stage(&root, &["f".into()]).await.unwrap();
        g.commit(&root, "first").await.unwrap();
        g.create_branch(&root, "feature/x").await.unwrap();
        let b = g.branches(&root).await.unwrap();
        assert_eq!(b.current.as_deref(), Some("feature/x"));
        assert_eq!(b.local.len(), 2);
        g.switch(&root, "main").await.unwrap();
        assert_eq!(
            g.status(&root, None).await.unwrap().branch.as_deref(),
            Some("main")
        );
        assert!(g.create_branch(&root, "bad name").await.is_err());
        assert!(g.create_branch(&root, "-evil").await.is_err());
    }

    #[tokio::test]
    async fn clone_push_pull_diverge_merge_conflict_abort() {
        let dir = tempfile::tempdir().unwrap();
        let g = git(dir.path());
        let remote = dir.path().join("remote.git");
        fs::create_dir(&remote).unwrap();
        g.local(&remote, &["init", "--bare", "-b", "main"])
            .await
            .unwrap();
        let url = remote.to_string_lossy().into_owned();

        // Alice clones, commits and pushes (sets upstream on first push).
        let alice = dir.path().join("alice");
        g.clone_repo(&url, &alice, None).await.unwrap();
        fs::write(alice.join("x.json"), "base\n").unwrap();
        g.stage(&alice, &["x.json".into()]).await.unwrap();
        g.commit(&alice, "base").await.unwrap();
        g.push(&alice, None).await.unwrap();
        assert!(g.status(&alice, None).await.unwrap().upstream.is_some());

        // Bob clones; both change the same line.
        let bob = dir.path().join("bob");
        g.clone_repo(&url, &bob, None).await.unwrap();
        assert!(
            g.clone_repo(&url, &bob, None).await.is_err(),
            "won't clone into a non-empty folder"
        );
        fs::write(alice.join("x.json"), "alice\n").unwrap();
        g.stage(&alice, &["x.json".into()]).await.unwrap();
        g.commit(&alice, "alice").await.unwrap();
        g.push(&alice, None).await.unwrap();
        fs::write(bob.join("x.json"), "bob\n").unwrap();
        g.stage(&bob, &["x.json".into()]).await.unwrap();
        g.commit(&bob, "bob").await.unwrap();

        // Bob's push is rejected with a hint; pull refuses to merge implicitly.
        match g.push(&bob, None).await {
            Err(AppError::Git(m)) => assert!(m.contains("Pull first"), "{m}"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            g.pull(&bob, None).await,
            Err(AppError::GitDiverged)
        ));
        let st = g.status(&bob, None).await.unwrap();
        assert_eq!((st.ahead, st.behind), (1, 1));

        // Explicit merge stops with a conflict, which can be aborted.
        assert!(g.merge_upstream(&bob).await.unwrap());
        let st = g.status(&bob, None).await.unwrap();
        assert!(st.merging && st.files.iter().any(|f| f.conflicted));
        g.abort_merge(&bob).await.unwrap();
        let st = g.status(&bob, None).await.unwrap();
        assert!(!st.merging && st.files.is_empty());
        assert_eq!(
            fs::read_to_string(bob.join("x.json")).unwrap(),
            "bob\n",
            "local work preserved"
        );

        // A fast-forward pull works when nothing diverged.
        let carol = dir.path().join("carol");
        g.clone_repo(&url, &carol, None).await.unwrap();
        fs::write(alice.join("y.json"), "y\n").unwrap();
        g.stage(&alice, &["y.json".into()]).await.unwrap();
        g.commit(&alice, "y").await.unwrap();
        g.push(&alice, None).await.unwrap();
        g.fetch(&carol, None).await.unwrap();
        assert_eq!(g.status(&carol, None).await.unwrap().behind, 1);
        g.pull(&carol, None).await.unwrap();
        assert!(carol.join("y.json").exists());
    }

    #[tokio::test]
    async fn pull_never_overwrites_uncommitted_changes() {
        let dir = tempfile::tempdir().unwrap();
        let g = git(dir.path());
        let remote = dir.path().join("r.git");
        fs::create_dir(&remote).unwrap();
        g.local(&remote, &["init", "--bare", "-b", "main"])
            .await
            .unwrap();
        let url = remote.to_string_lossy().into_owned();
        let a = dir.path().join("a");
        g.clone_repo(&url, &a, None).await.unwrap();
        fs::write(a.join("f"), "1\n").unwrap();
        g.stage(&a, &["f".into()]).await.unwrap();
        g.commit(&a, "1").await.unwrap();
        g.push(&a, None).await.unwrap();
        let b = dir.path().join("b");
        g.clone_repo(&url, &b, None).await.unwrap();
        fs::write(a.join("f"), "2\n").unwrap();
        g.stage(&a, &["f".into()]).await.unwrap();
        g.commit(&a, "2").await.unwrap();
        g.push(&a, None).await.unwrap();

        fs::write(b.join("f"), "local edit\n").unwrap();
        assert!(g.pull(&b, None).await.is_err());
        assert_eq!(fs::read_to_string(b.join("f")).unwrap(), "local edit\n");
    }

    #[tokio::test]
    async fn commit_requires_identity() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("empty.gitconfig");
        fs::write(&cfg, "[init]\n\tdefaultBranch = main\n").unwrap();
        let g = Git::isolated(cfg);
        let root = dir.path().join("r");
        fs::create_dir(&root).unwrap();
        g.init(&root).await.unwrap();
        // Make sure no identity leaks in from the environment.
        if std::env::var("GIT_AUTHOR_NAME").is_ok() || std::env::var("EMAIL").is_ok() {
            return;
        }
        fs::write(root.join("f"), "1").unwrap();
        g.stage(&root, &["f".into()]).await.unwrap();
        assert!(matches!(
            g.commit(&root, "x").await,
            Err(AppError::GitIdentityMissing)
        ));
    }

    #[tokio::test]
    async fn not_a_repo_and_missing_git() {
        let dir = tempfile::tempdir().unwrap();
        let g = git(dir.path());
        assert!(g.repo_root(dir.path()).await.unwrap().is_none());
        let missing = Git {
            program: "definitely-not-git-xyz".into(),
            ..Git::default()
        };
        assert!(matches!(missing.version().await, Err(AppError::GitMissing)));
    }
}
