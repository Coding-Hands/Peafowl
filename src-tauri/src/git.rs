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
use tokio::io::AsyncWriteExt;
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
/// `ASKPASS_KEY_ENV` value for answering SSH key passphrase prompts.
pub const ASKPASS_SSH_MODE: &str = "ssh";

fn git_err(message: impl Into<String>) -> AppError {
    AppError::Git(message.into())
}

/// Credentials the app hands to Git for one operation, through an askpass
/// helper (this executable) that reads them from the OS credential store.
#[derive(Debug, Clone)]
pub enum Askpass {
    /// An HTTPS access token, through `GIT_ASKPASS`.
    Token {
        /// Credential-store key holding the token.
        key: String,
        username: String,
    },
    /// SSH key passphrases, through `SSH_ASKPASS`.
    Ssh,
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
    /// Nobody asked for this run: never open a credential manager's sign-in window.
    background: bool,
    /// Written to Git's standard input (closed right away when None).
    stdin: Option<Vec<u8>>,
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
            .stdin(if opts.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .env("LANGUAGE", "C");
        // Paths from the UI are file names, never pathspec magic like ":(glob)".
        // `stash` takes no paths from us, and with literal pathspecs
        // `stash push -u` saves untracked files but leaves them in place.
        if args.first() != Some(&"stash") {
            cmd.env("GIT_LITERAL_PATHSPECS", "1");
        }
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes
        if let Some(cfg) = &self.isolated_config {
            cmd.env("GIT_CONFIG_GLOBAL", cfg)
                .env("GIT_CONFIG_NOSYSTEM", "1");
        }
        match &opts.askpass {
            Some(Askpass::Token { key, username }) => {
                // Replace credential helpers for this call so the app's token is
                // used; Git asks our askpass helper, which reads the token from
                // the OS credential store. The token is never in the environment.
                let exe = std::env::current_exe().map_err(|e| git_err(e.to_string()))?;
                cmd.args(["-c", "credential.helper="])
                    .env("GIT_ASKPASS", exe)
                    .env(ASKPASS_KEY_ENV, key)
                    .env(ASKPASS_USER_ENV, username);
            }
            Some(Askpass::Ssh) => {
                // OpenSSH 8.4+ asks SSH_ASKPASS even without a terminal or
                // display when forced. Our helper answers passphrase prompts
                // for keys saved in Settings and refuses everything else
                // (such as accepting an unknown host key).
                let exe = std::env::current_exe().map_err(|e| git_err(e.to_string()))?;
                cmd.env("SSH_ASKPASS", exe)
                    .env("SSH_ASKPASS_REQUIRE", "force")
                    .env(ASKPASS_KEY_ENV, ASKPASS_SSH_MODE);
                #[cfg(unix)]
                if std::env::var_os("DISPLAY").is_none() {
                    cmd.env("DISPLAY", ":0");
                }
            }
            None => {}
        }
        if opts.background {
            // Git Credential Manager would otherwise open a sign-in window.
            cmd.args(["-c", "credential.interactive=false"])
                .env("GCM_INTERACTIVE", "never");
        }
        cmd.args(args);

        let mut child = cmd.spawn().map_err(|e| {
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
        // Written while the output is read, so neither side blocks on a full pipe.
        let stdin = child.stdin.take().zip(opts.stdin);
        let feed = async move {
            if let Some((mut pipe, data)) = stdin {
                // If Git stops reading early, its exit code and stderr say why.
                let _ = pipe.write_all(&data).await;
                let _ = pipe.shutdown().await;
            }
        };
        let finish = async { tokio::join!(feed, child.wait_with_output()).1 };
        let result = tokio::select! {
            out = finish => out.map_err(|e| git_err(e.to_string())),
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

    /// Runs a command on `paths`, passed through standard input: Windows limits
    /// a command line to 32,767 characters, which a few hundred paths exceed.
    /// With no paths nothing runs (`add -A` would otherwise stage everything).
    async fn local_on_paths(&self, cwd: &Path, args: &[&str], paths: &[String]) -> AppResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args = args.to_vec();
        args.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
        let opts = RunOpts {
            stdin: Some(paths.join("\0").into_bytes()),
            ..Default::default()
        };
        self.run(cwd, &args, opts).await.map(|_| ())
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
        self.local_on_paths(root, &["add", "-A"], paths).await
    }

    pub async fn unstage(&self, root: &Path, paths: &[String]) -> AppResult<()> {
        // `restore --staged` needs a HEAD; before the first commit use `reset`
        // (`rm --cached` can't read paths from stdin before Git 2.26).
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
        let args: &[&str] = if has_head {
            &["restore", "--staged"]
        } else {
            &["reset", "-q"]
        };
        self.local_on_paths(root, args, paths).await
    }

    /// Discards unstaged changes. Tracked files are restored from the index;
    /// untracked files are moved to the OS trash (recoverable).
    pub async fn discard(
        &self,
        root: &Path,
        tracked: &[String],
        untracked: &[String],
    ) -> AppResult<()> {
        self.local_on_paths(root, &["restore", "--worktree"], tracked)
            .await?;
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

    #[cfg(test)]
    pub async fn commit(&self, root: &Path, message: &str) -> AppResult<String> {
        self.commit_opts(root, message, false).await
    }

    /// Commits the staged changes, or with `amend` replaces the last commit
    /// (its changes plus anything staged, with the new message).
    pub async fn commit_opts(&self, root: &Path, message: &str, amend: bool) -> AppResult<String> {
        if message.trim().is_empty() {
            return Err(AppError::InvalidInput("Enter a commit message.".into()));
        }
        let id = self.identity(root).await?;
        if id.name.is_empty() || id.email.is_empty() {
            return Err(AppError::GitIdentityMissing);
        }
        let mut args = vec!["commit"];
        if amend {
            args.push("--amend");
        }
        args.extend(["-m", message.trim_end()]);
        self.local(root, &args).await?;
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
        skip: usize,
    ) -> AppResult<Vec<Commit>> {
        let n = format!("-{limit}");
        let skip = format!("--skip={skip}");
        let mut args = vec!["log", &n, &skip, LOG_FORMAT];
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
        Ok(parse_log(&out.text()))
    }

    /// The full message of the last commit ("" before the first commit).
    pub async fn last_commit_message(&self, root: &Path) -> AppResult<String> {
        let out = self
            .run(
                root,
                &["log", "-1", "--format=%B"],
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?;
        Ok(if out.code == 0 {
            out.text().trim_end().to_string()
        } else {
            String::new()
        })
    }

    /// One commit's details, file summary and patch.
    pub async fn show(&self, root: &Path, hash: &str) -> AppResult<String> {
        if !(4..=40).contains(&hash.len()) || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(AppError::InvalidInput(format!("Invalid commit: {hash}")));
        }
        let text = self
            .local(
                root,
                &[
                    "show",
                    "--no-ext-diff",
                    "--no-color",
                    "--stat",
                    "--patch",
                    "--format=fuller",
                    hash,
                ],
            )
            .await?
            .text();
        if text.len() > MAX_DIFF_BYTES {
            return Ok(format!(
                "This commit's diff is larger than {} MB and isn't shown.",
                MAX_DIFF_BYTES / 1024 / 1024
            ));
        }
        Ok(text)
    }

    pub async fn branches(&self, root: &Path) -> AppResult<Branches> {
        let out = self
            .local(
                root,
                &[
                    "branch",
                    "-a",
                    "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(upstream:track)",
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
                let (ahead, behind, gone) = parse_track(f.get(4).copied().unwrap_or(""));
                b.local.push(Branch {
                    name: f[2].into(),
                    upstream: (!f[3].is_empty()).then(|| f[3].into()),
                    ahead,
                    behind,
                    gone,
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

    /// Creates local branch `name` tracking `remote_branch` (e.g. "origin/x") and switches to it.
    pub async fn switch_tracking(
        &self,
        root: &Path,
        name: &str,
        remote_branch: &str,
    ) -> AppResult<()> {
        validate_branch_name(name)?;
        validate_branch_name(remote_branch)?;
        self.local(root, &["switch", "-c", name, "--track", remote_branch])
            .await
            .map(|_| ())
    }

    /// Deletes a local branch. Without `force`, Git refuses when the branch
    /// has commits that aren't merged (`GitNotMerged`).
    pub async fn delete_branch(&self, root: &Path, name: &str, force: bool) -> AppResult<()> {
        validate_branch_name(name)?;
        let flag = if force { "-D" } else { "-d" };
        self.local(root, &["branch", flag, "--", name])
            .await
            .map(|_| ())
    }

    pub async fn rename_branch(&self, root: &Path, old: &str, new: &str) -> AppResult<()> {
        validate_branch_name(old)?;
        validate_branch_name(new)?;
        self.local(root, &["branch", "-m", "--", old, new])
            .await
            .map(|_| ())
    }

    /// Deletes branch `name` on the server.
    pub async fn delete_remote_branch(
        &self,
        root: &Path,
        remote: &str,
        name: &str,
        askpass: Option<Askpass>,
    ) -> AppResult<()> {
        validate_remote_name(remote)?;
        validate_branch_name(name)?;
        self.run(
            root,
            &["push", remote, "--delete", name],
            Self::net(askpass),
        )
        .await
        .map(|_| ())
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

    /// Every remote with its fetch and push URLs.
    pub async fn remotes_detailed(&self, root: &Path) -> AppResult<Vec<Remote>> {
        Ok(parse_remotes(
            &self.local(root, &["remote", "-v"]).await?.text(),
        ))
    }

    pub async fn add_remote(&self, root: &Path, name: &str, url: &str) -> AppResult<()> {
        validate_remote_name(name)?;
        let url = validate_remote_url(url)?;
        self.local(root, &["remote", "add", "--", name, url])
            .await
            .map(|_| ())
    }

    pub async fn set_remote_url(&self, root: &Path, name: &str, url: &str) -> AppResult<()> {
        validate_remote_name(name)?;
        let url = validate_remote_url(url)?;
        self.local(root, &["remote", "set-url", "--", name, url])
            .await
            .map(|_| ())
    }

    /// Renames a remote; Git also renames its remote-tracking branches and
    /// updates the upstream of branches that track it.
    pub async fn rename_remote(&self, root: &Path, old: &str, new: &str) -> AppResult<()> {
        validate_remote_name(old)?;
        validate_remote_name(new)?;
        self.local(root, &["remote", "rename", "--", old, new])
            .await
            .map(|_| ())
    }

    /// Removes a remote and its remote-tracking branches. Nothing changes on the server.
    pub async fn remove_remote(&self, root: &Path, name: &str) -> AppResult<()> {
        validate_remote_name(name)?;
        self.local(root, &["remote", "remove", "--", name])
            .await
            .map(|_| ())
    }

    /// Makes the current branch track `upstream` (for example "origin/main").
    pub async fn set_upstream(&self, root: &Path, upstream: &str) -> AppResult<()> {
        validate_branch_name(upstream)?;
        let arg = format!("--set-upstream-to={upstream}");
        self.local(root, &["branch", &arg]).await.map(|_| ())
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
            ..Default::default()
        }
    }

    /// Fetches one remote, or Git's default (the upstream's remote, else origin).
    /// A `background` fetch never opens a credential sign-in window.
    pub async fn fetch(
        &self,
        root: &Path,
        askpass: Option<Askpass>,
        remote: Option<&str>,
        background: bool,
    ) -> AppResult<()> {
        let mut args = vec!["fetch", "--prune"];
        if let Some(r) = remote {
            validate_remote_name(r)?;
            args.push(r);
        }
        let opts = RunOpts {
            background,
            ..Self::net(askpass)
        };
        self.run(root, &args, opts).await.map(|_| ())
    }

    /// What a pull would bring in: the upstream's commits that HEAD doesn't
    /// have (newest first, at most `limit`) and the files they change.
    /// Empty without an upstream.
    pub async fn incoming(&self, root: &Path, limit: usize) -> AppResult<Incoming> {
        let n = format!("-{limit}");
        let out = self
            .run(
                root,
                &["log", &n, LOG_FORMAT, "HEAD..@{u}"],
                RunOpts {
                    ok_codes: &[128],
                    ..Default::default()
                },
            )
            .await?;
        if out.code != 0 {
            return Ok(Incoming::default()); // no upstream (or no commits yet)
        }
        let commits = parse_log(&out.text());
        if commits.is_empty() {
            return Ok(Incoming::default());
        }
        // Three dots: what changed upstream since the branches split, which
        // is what a pull (fast-forward or merge) brings in.
        let names = self
            .local(
                root,
                &["diff", "--name-only", "-z", "--no-renames", "HEAD...@{u}"],
            )
            .await?;
        let files = names
            .stdout
            .split(|b| *b == 0)
            .filter(|p| !p.is_empty())
            .map(|p| String::from_utf8_lossy(p).into_owned())
            .collect();
        Ok(Incoming { commits, files })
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
        self.merge(root, "@{u}").await
    }

    /// Merges `rev` (a branch or "@{u}") into the current branch. Returns true
    /// if the merge stopped with conflicts (the repository is then mid-merge).
    pub async fn merge(&self, root: &Path, rev: &str) -> AppResult<bool> {
        if rev != "@{u}" {
            validate_branch_name(rev)?;
        }
        let args = ["merge", "--no-edit", "--no-ff", rev];
        let out = self
            .run(
                root,
                &args,
                RunOpts {
                    ok_codes: &[1],
                    ..Default::default()
                },
            )
            .await?;
        if out.code == 1 {
            // Exit 1 is a conflict, or a refusal (e.g. local changes in the way).
            if self.status(root, None).await?.merging {
                return Ok(true);
            }
            return Err(classify(&args, &out));
        }
        Ok(false)
    }

    /// Stashes all changes, including untracked files. Returns false if
    /// there was nothing to stash.
    pub async fn stash_push(&self, root: &Path, message: &str) -> AppResult<bool> {
        let before = self.stash_list(root).await?.len();
        let mut args = vec!["stash", "push", "--include-untracked"];
        if !message.trim().is_empty() {
            args.extend(["-m", message.trim()]);
        }
        self.local(root, &args).await?;
        Ok(self.stash_list(root).await?.len() > before)
    }

    pub async fn stash_list(&self, root: &Path) -> AppResult<Vec<Stash>> {
        let out = self
            .local(root, &["stash", "list", "--format=%gd%x1f%s%x1f%cI"])
            .await?;
        Ok(out
            .text()
            .lines()
            .filter_map(|line| {
                let f: Vec<&str> = line.split('\x1f').collect();
                let index = f
                    .first()?
                    .strip_prefix("stash@{")?
                    .strip_suffix('}')?
                    .parse()
                    .ok()?;
                Some(Stash {
                    index,
                    message: f.get(1).copied().unwrap_or("").to_string(),
                    date: f.get(2).copied().unwrap_or("").to_string(),
                })
            })
            .collect())
    }

    /// Applies a stash (and with `pop` drops it if it applied cleanly).
    /// Returns true if it stopped with conflicts; the stash is then kept.
    pub async fn stash_apply(&self, root: &Path, index: u32, pop: bool) -> AppResult<bool> {
        let reference = format!("stash@{{{index}}}");
        let args = ["stash", if pop { "pop" } else { "apply" }, &reference];
        let out = self
            .run(
                root,
                &args,
                RunOpts {
                    ok_codes: &[1],
                    ..Default::default()
                },
            )
            .await?;
        if out.code == 1 {
            if self
                .status(root, None)
                .await?
                .files
                .iter()
                .any(|f| f.conflicted)
            {
                return Ok(true);
            }
            return Err(classify(&args, &out));
        }
        Ok(false)
    }

    pub async fn stash_drop(&self, root: &Path, index: u32) -> AppResult<()> {
        let reference = format!("stash@{{{index}}}");
        self.local(root, &["stash", "drop", &reference])
            .await
            .map(|_| ())
    }

    /// Resolves a conflicted file by taking one side whole: `ours` is the
    /// current branch, theirs is what's being merged (or the stash). If the
    /// chosen side deleted the file, the file is removed.
    pub async fn resolve_conflict(&self, root: &Path, path: &str, ours: bool) -> AppResult<()> {
        let status = self.status(root, Some(path)).await?;
        let file = status
            .files
            .iter()
            .find(|f| f.path == path && f.conflicted)
            .ok_or_else(|| AppError::InvalidInput(format!("{path} isn't in conflict.")))?;
        if conflict_side_missing(file.index, file.worktree, ours) {
            return self
                .local(root, &["rm", "-q", "--", path])
                .await
                .map(|_| ());
        }
        let side = if ours { "--ours" } else { "--theirs" };
        self.local(root, &["checkout", side, "--", path]).await?;
        self.local(root, &["add", "--", path]).await.map(|_| ())
    }

    /// Marks a conflicted file as resolved (stages it), but only once it has
    /// no conflict markers left and, for JSON files, parses: a request file
    /// with markers in it would not load in the app.
    pub async fn mark_resolved(&self, root: &Path, path: &str) -> AppResult<()> {
        let full = safe_join(root, path)?;
        if full.is_file()
            && let Ok(text) = std::fs::read_to_string(&full)
        {
            if has_conflict_markers(&text) {
                return Err(AppError::InvalidInput(format!(
                    "{path} still has conflict markers (<<<<<<<, =======, >>>>>>>). Keep one side, or edit the file to remove them, then try again."
                )));
            }
            if path.ends_with(".json")
                && let Err(e) = serde_json::from_str::<serde_json::Value>(&text)
            {
                return Err(AppError::InvalidInput(format!(
                    "{path} isn't valid JSON yet ({e}). Fix it in your editor, then try again."
                )));
            }
        }
        self.stage(root, &[path.to_string()]).await
    }

    pub async fn abort_merge(&self, root: &Path) -> AppResult<()> {
        self.local(root, &["merge", "--abort"]).await.map(|_| ())
    }

    /// Pushes to the upstream. A branch without one is published to `remote`
    /// (or the default remote) and starts tracking it.
    pub async fn push(
        &self,
        root: &Path,
        askpass: Option<Askpass>,
        remote: Option<&str>,
    ) -> AppResult<()> {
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
        let remote = match remote {
            Some(r) => {
                validate_remote_name(r)?;
                r.to_string()
            }
            None => self.default_remote(root).await?.ok_or_else(|| {
                git_err("This repository has no remote to push to. Add one first.")
            })?,
        };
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

/// Commits as `parse_log` reads them.
const LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e";

/// Parses `log` output in `LOG_FORMAT`.
fn parse_log(text: &str) -> Vec<Commit> {
    text.split('\x1e')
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
        .collect()
}

pub fn validate_remote_name(name: &str) -> AppResult<()> {
    let bad = name.is_empty()
        || name.starts_with('-')
        || name.starts_with('.')
        || name.contains('/')
        || name.contains("..")
        || name.contains("@{")
        || name.ends_with(".lock")
        || name
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c));
    if bad {
        return Err(AppError::InvalidInput(format!(
            "\"{name}\" is not a valid remote name. Use letters, digits, '-' or '_', for example \"origin\"."
        )));
    }
    Ok(())
}

/// Checks a remote URL and returns it trimmed. Credentials embedded in an
/// http(s) URL are refused: they would end up in `.git/config` and logs.
pub fn validate_remote_url(url: &str) -> AppResult<&str> {
    let url = url.trim();
    if url.is_empty() {
        return Err(AppError::InvalidInput("Enter the remote's URL.".into()));
    }
    if url.starts_with('-') || url.chars().any(char::is_control) {
        return Err(AppError::InvalidInput("Invalid remote URL.".into()));
    }
    if let Ok(parsed) = reqwest::Url::parse(url)
        && matches!(parsed.scheme(), "http" | "https")
        && parsed.password().is_some()
    {
        return Err(AppError::InvalidInput(
            "Don't put a password or token in the remote URL: it would be saved in plain text in the repository's config. Remove it, and add the token in Settings → Git access tokens instead.".into(),
        ));
    }
    Ok(url)
}

/// Parses `git remote -v` ("name\turl (fetch)" / "name\turl (push)").
pub fn parse_remotes(text: &str) -> Vec<Remote> {
    let mut list: Vec<Remote> = Vec::new();
    for line in text.lines() {
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        let (url, kind) = rest.rsplit_once(' ').unwrap_or((rest, "(fetch)"));
        let idx = match list.iter().position(|r| r.name == name) {
            Some(i) => i,
            None => {
                list.push(Remote {
                    name: name.to_string(),
                    ..Default::default()
                });
                list.len() - 1
            }
        };
        if kind == "(push)" {
            list[idx].push_url = url.to_string();
        } else {
            list[idx].fetch_url = url.to_string();
        }
    }
    list
}

/// Whether the chosen side of a conflict (porcelain v2 "XY": X is ours,
/// Y is theirs) doesn't have the file: DU/UD deleted, AU/UA added on one side only.
fn conflict_side_missing(x: char, y: char, ours: bool) -> bool {
    if ours {
        x == 'D' || (x == 'U' && y == 'A')
    } else {
        y == 'D' || (x == 'A' && y == 'U')
    }
}

/// Lines Git writes around conflicting hunks.
pub fn has_conflict_markers(text: &str) -> bool {
    text.lines().any(|l| {
        let l = l.trim_end_matches('\r');
        l.starts_with("<<<<<<< ")
            || l.starts_with(">>>>>>> ")
            || l == "<<<<<<<"
            || l == ">>>>>>>"
            || l == "======="
    })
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
    if lower.contains("not fully merged") {
        return AppError::GitNotMerged(args.last().copied().unwrap_or("").to_string());
    }
    if lower.contains("would be overwritten by") {
        return AppError::GitLocalChanges(format!(
            "Your local changes would be overwritten. Commit or stash them first.\n\n{msg}"
        ));
    }
    let hint = if lower.contains("terminal prompts disabled")
        || lower.contains("could not read username")
    {
        "\nGit needs credentials for this remote. Set up a credential helper (e.g. Git Credential Manager) or add an access token in the app's Git settings."
    } else if lower.contains("host key verification failed") {
        "\nThis SSH host isn't in your known_hosts yet. Connect once from a terminal (for example `ssh -T git@github.com`) to check and save its key."
    } else if lower.contains("permission denied (publickey)") {
        "\nSSH authentication failed. Load your key in ssh-agent, or if it has a passphrase, save it in Settings → SSH key passphrases."
    } else if lower.contains("incorrect passphrase") || lower.contains("bad passphrase") {
        "\nThe SSH key passphrase was rejected. Update it in Settings → SSH key passphrases."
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

/// What a pull would bring in (see `Git::incoming`).
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Incoming {
    pub commits: Vec<Commit>,
    /// Repository-relative paths the incoming commits change.
    pub files: Vec<String>,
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
    /// Commits not yet on the upstream / on the upstream but not here.
    pub ahead: u32,
    pub behind: u32,
    /// The upstream branch was deleted on the remote.
    pub gone: bool,
}

/// Parses `%(upstream:track)`: "[ahead 1, behind 2]", "[gone]" or "".
fn parse_track(track: &str) -> (u32, u32, bool) {
    let inner = track.trim().trim_start_matches('[').trim_end_matches(']');
    let (mut ahead, mut behind) = (0, 0);
    for part in inner.split(',').map(str::trim) {
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, inner == "gone")
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    /// N in stash@{N}.
    pub index: u32,
    pub message: String,
    /// ISO 8601.
    pub date: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Branches {
    pub current: Option<String>,
    pub local: Vec<Branch>,
    pub remote: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub name: String,
    pub fetch_url: String,
    pub push_url: String,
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

/// `ssh://…`, `git+ssh://…` or scp-like `user@host:path`. Windows drive
/// paths ("C:\\repo") are not SSH.
pub fn is_ssh_url(url: &str) -> bool {
    let url = url.trim();
    if url.starts_with("ssh://") || url.starts_with("git+ssh://") {
        return true;
    }
    !url.contains("://")
        && url
            .find(':')
            .is_some_and(|i| i > 1 && !url[..i].contains(['/', '\\']))
}

/// The key file in an OpenSSH passphrase prompt:
/// "Enter passphrase for key '/home/me/.ssh/id_ed25519': ".
pub fn ssh_prompt_key_path(prompt: &str) -> Option<&str> {
    let rest = prompt.split_once("passphrase for key '")?.1;
    let end = rest.rfind('\'')?;
    Some(&rest[..end])
}

/// A key path in one spelling, so a path entered in Settings matches the one
/// OpenSSH prints: `\\` → `/`, `~` expanded, MSYS "/c/…" → "c:/…", and
/// case-insensitive on Windows.
pub fn normalize_key_path(path: &str) -> String {
    let mut p = path.trim().replace('\\', "/");
    if let Some(rest) = p.strip_prefix("~/")
        && let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
    {
        p = format!("{}/{rest}", home.to_string_lossy().replace('\\', "/"));
    }
    let b = p.as_bytes();
    if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b'/' {
        p = format!("{}:/{}", b[1] as char, &p[3..]);
    }
    // Drive letters are case-insensitive: "C:/…" and "/c/…" are the same key.
    if p.len() >= 2 && p.as_bytes()[0].is_ascii_uppercase() && p.as_bytes()[1] == b':' {
        let drive = p.as_bytes()[0].to_ascii_lowercase() as char;
        p.replace_range(0..1, drive.encode_utf8(&mut [0; 4]));
    }
    while p.contains("//") {
        p = p.replace("//", "/");
    }
    if cfg!(windows) {
        p = p.to_lowercase();
    }
    p
}

/// Credential-store key for an SSH key's passphrase.
pub fn ssh_secret_key(key_path: &str) -> String {
    format!("ssh/{}", normalize_key_path(key_path))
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

        let log = g.log(&root, Some("ws"), 10, 0).await.unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].subject, "Add a");
        assert!(g.discard(&root, &[], &["../escape".into()]).await.is_err());
    }

    #[tokio::test]
    async fn many_paths_exceed_the_command_line_limit() {
        let (_d, g, root) = repo().await;
        let dir = format!("collections/{}", "Long folder name ".repeat(3).trim());
        fs::create_dir_all(root.join(&dir)).unwrap();
        // Brackets and non-ASCII names: paths stay literal, also through stdin.
        let paths: Vec<String> = (0..600)
            .map(|i| format!("{dir}/Request é [{i}].request.json"))
            .collect();
        assert!(paths.iter().map(String::len).sum::<usize>() > 40_000);
        for p in &paths {
            fs::write(root.join(p), "1\n").unwrap();
        }
        fs::write(root.join("other.json"), "1\n").unwrap();
        let staged = async || {
            let files = g.status(&root, None).await.unwrap().files;
            files
                .iter()
                .filter(|f| !f.untracked && f.index != '.')
                .count()
        };

        g.stage(&root, &[]).await.unwrap();
        assert_eq!(staged().await, 0, "no paths stages nothing");
        g.stage(&root, &paths).await.unwrap();
        assert_eq!(staged().await, paths.len());
        g.unstage(&root, &paths).await.unwrap(); // before first commit
        assert_eq!(staged().await, 0);
        g.stage(&root, &paths).await.unwrap();
        g.commit(&root, "Add all").await.unwrap();

        for p in &paths {
            fs::write(root.join(p), "2\n").unwrap();
        }
        g.stage(&root, &paths).await.unwrap();
        assert_eq!(staged().await, paths.len());
        g.unstage(&root, &paths).await.unwrap(); // after first commit
        assert_eq!(staged().await, 0);
        g.discard(&root, &paths, &[]).await.unwrap();
        assert_eq!(fs::read_to_string(root.join(&paths[0])).unwrap(), "1\n");
        // Only the untracked file is left.
        assert_eq!(g.status(&root, None).await.unwrap().files.len(), 1);

        // Git's own errors still come through.
        let err = g.stage(&root, &["missing.json".into()]).await.unwrap_err();
        assert!(err.to_string().contains("did not match"), "{err}");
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
        g.push(&alice, None, None).await.unwrap();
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
        g.push(&alice, None, None).await.unwrap();
        fs::write(bob.join("x.json"), "bob\n").unwrap();
        g.stage(&bob, &["x.json".into()]).await.unwrap();
        g.commit(&bob, "bob").await.unwrap();

        // Bob's push is rejected with a hint; pull refuses to merge implicitly.
        match g.push(&bob, None, None).await {
            Err(AppError::Git(m)) => assert!(m.contains("Pull first"), "{m}"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            g.pull(&bob, None).await,
            Err(AppError::GitDiverged)
        ));
        let st = g.status(&bob, None).await.unwrap();
        assert_eq!((st.ahead, st.behind), (1, 1));
        // The pull fetched Alice's commit: it's what a pull would bring in.
        let incoming = g.incoming(&bob, 50).await.unwrap();
        let subjects: Vec<&str> = incoming
            .commits
            .iter()
            .map(|c| c.subject.as_str())
            .collect();
        assert_eq!(subjects, ["alice"]);
        assert_eq!(incoming.files, ["x.json"]);
        assert_eq!(g.incoming(&alice, 50).await.unwrap(), Incoming::default());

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
        g.push(&alice, None, None).await.unwrap();
        g.fetch(&carol, None, None, false).await.unwrap();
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
        g.push(&a, None, None).await.unwrap();
        let b = dir.path().join("b");
        g.clone_repo(&url, &b, None).await.unwrap();
        fs::write(a.join("f"), "2\n").unwrap();
        g.stage(&a, &["f".into()]).await.unwrap();
        g.commit(&a, "2").await.unwrap();
        g.push(&a, None, None).await.unwrap();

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

    #[test]
    fn parses_and_validates_remotes() {
        let r = parse_remotes(
            "origin\thttps://example.com/a.git (fetch)\norigin\tgit@example.com:a.git (push)\nup\tD:\\My repos\\x.git (fetch)\nup\tD:\\My repos\\x.git (push)\n",
        );
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].fetch_url, "https://example.com/a.git");
        assert_eq!(r[0].push_url, "git@example.com:a.git");
        assert_eq!(r[1].fetch_url, "D:\\My repos\\x.git");
        for bad in ["", "-x", "a/b", "a b", ".hidden", "x.lock"] {
            assert!(validate_remote_name(bad).is_err(), "{bad}");
        }
        assert!(validate_remote_name("upstream_2").is_ok());
        assert!(validate_remote_url("https://me:ghp_secret@github.com/a/b.git").is_err());
        assert!(validate_remote_url("--upload-pack=evil").is_err());
        assert!(validate_remote_url("https://me@github.com/a/b.git").is_ok());
        assert_eq!(
            validate_remote_url("  git@github.com:a/b.git ").unwrap(),
            "git@github.com:a/b.git"
        );
    }

    #[tokio::test]
    async fn manage_remotes_publish_and_track() {
        let dir = tempfile::tempdir().unwrap();
        let g = git(dir.path());
        let bare = |name: &str| {
            let p = dir.path().join(name);
            fs::create_dir(&p).unwrap();
            p
        };
        let (r1, r2) = (bare("one.git"), bare("two.git"));
        for r in [&r1, &r2] {
            g.local(r, &["init", "--bare", "-b", "main"]).await.unwrap();
        }
        let url1 = r1.to_string_lossy().into_owned();
        let url2 = r2.to_string_lossy().into_owned();

        // A local repo with no remote can't push.
        let root = dir.path().join("local");
        fs::create_dir(&root).unwrap();
        g.init(&root).await.unwrap();
        fs::write(root.join("f"), "1").unwrap();
        g.stage(&root, &["f".into()]).await.unwrap();
        g.commit(&root, "first").await.unwrap();
        assert!(g.push(&root, None, None).await.is_err());

        // Add, rename, change URL, add a second remote.
        g.add_remote(&root, "origin", &url2).await.unwrap();
        assert!(
            g.add_remote(&root, "origin", &url1).await.is_err(),
            "duplicate"
        );
        g.set_remote_url(&root, "origin", &url1).await.unwrap();
        g.rename_remote(&root, "origin", "main-remote")
            .await
            .unwrap();
        g.add_remote(&root, "backup", &url2).await.unwrap();
        let remotes = g.remotes_detailed(&root).await.unwrap();
        assert_eq!(
            remotes
                .iter()
                .map(|r| (r.name.as_str(), r.fetch_url.as_str()))
                .collect::<Vec<_>>(),
            [("backup", url2.as_str()), ("main-remote", url1.as_str())]
        );

        // Publish to a chosen remote; the branch then tracks it.
        g.push(&root, None, Some("backup")).await.unwrap();
        assert_eq!(
            g.status(&root, None).await.unwrap().upstream.as_deref(),
            Some("backup/main")
        );

        // Track a branch that already exists on another remote.
        g.push(&root, None, None).await.unwrap(); // to backup (upstream)
        g.local(&root, &["push", "main-remote", "HEAD"])
            .await
            .unwrap();
        g.fetch(&root, None, Some("main-remote"), false)
            .await
            .unwrap();
        g.set_upstream(&root, "main-remote/main").await.unwrap();
        assert_eq!(
            g.status(&root, None).await.unwrap().upstream.as_deref(),
            Some("main-remote/main")
        );

        g.remove_remote(&root, "backup").await.unwrap();
        assert!(
            !g.branches(&root)
                .await
                .unwrap()
                .remote
                .iter()
                .any(|r| r.starts_with("backup/"))
        );
        assert!(g.remove_remote(&root, "nope").await.is_err());
    }

    async fn commit_file(g: &Git, root: &Path, file: &str, content: &str, msg: &str) {
        fs::write(root.join(file), content).unwrap();
        g.stage(root, &[file.into()]).await.unwrap();
        g.commit(root, msg).await.unwrap();
    }

    #[test]
    fn parses_upstream_track() {
        assert_eq!(parse_track(""), (0, 0, false));
        assert_eq!(parse_track("[ahead 2]"), (2, 0, false));
        assert_eq!(parse_track("[ahead 1, behind 3]"), (1, 3, false));
        assert_eq!(parse_track("[gone]"), (0, 0, true));
    }

    #[tokio::test]
    async fn delete_rename_and_merge_branches() {
        let (_d, g, root) = repo().await;
        commit_file(&g, &root, "x.json", "{\"v\": 0}\n", "base").await;

        // A merged branch deletes; an unmerged one needs force.
        g.create_branch(&root, "merged").await.unwrap();
        g.switch(&root, "main").await.unwrap();
        g.delete_branch(&root, "merged", false).await.unwrap();
        g.create_branch(&root, "feature").await.unwrap();
        commit_file(&g, &root, "f.json", "{}\n", "feature work").await;
        g.switch(&root, "main").await.unwrap();
        match g.delete_branch(&root, "feature", false).await {
            Err(AppError::GitNotMerged(name)) => assert_eq!(name, "feature"),
            other => panic!("{other:?}"),
        }

        // Rename, then merge cleanly into main; now it deletes without force.
        g.rename_branch(&root, "feature", "feature-2")
            .await
            .unwrap();
        let names: Vec<String> = g
            .branches(&root)
            .await
            .unwrap()
            .local
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(names, ["feature-2", "main"]);
        assert!(!g.merge(&root, "feature-2").await.unwrap());
        assert!(root.join("f.json").exists());
        g.delete_branch(&root, "feature-2", false).await.unwrap();

        // Conflicting merge stops mid-merge and can be aborted.
        g.create_branch(&root, "other").await.unwrap();
        commit_file(&g, &root, "x.json", "{\"v\": 1}\n", "other").await;
        g.switch(&root, "main").await.unwrap();
        commit_file(&g, &root, "x.json", "{\"v\": 2}\n", "main").await;
        assert!(g.merge(&root, "other").await.unwrap());
        assert!(g.status(&root, None).await.unwrap().merging);
        g.abort_merge(&root).await.unwrap();

        // Switching with local changes in the way is a GitLocalChanges error.
        fs::write(root.join("x.json"), "{\"v\": \"local\"}\n").unwrap();
        assert!(matches!(
            g.switch(&root, "other").await,
            Err(AppError::GitLocalChanges(_))
        ));
        assert!(g.delete_branch(&root, "-D", true).await.is_err());
    }

    #[tokio::test]
    async fn stash_amend_show_and_paged_log() {
        let (_d, g, root) = repo().await;
        commit_file(&g, &root, "a.json", "1\n", "first").await;
        commit_file(&g, &root, "a.json", "2\n", "second").await;

        // Paged history and commit details.
        let page = g.log(&root, None, 1, 1).await.unwrap();
        assert_eq!(page[0].subject, "first");
        let shown = g.show(&root, &page[0].hash).await.unwrap();
        assert!(shown.contains("first") && shown.contains("+1"), "{shown}");
        assert!(g.show(&root, "HEAD; rm -rf").await.is_err());

        // Amend replaces the last commit's message and adds staged changes.
        fs::write(root.join("b.json"), "b\n").unwrap();
        g.stage(&root, &["b.json".into()]).await.unwrap();
        g.commit_opts(&root, "second, amended", true).await.unwrap();
        assert_eq!(
            g.last_commit_message(&root).await.unwrap(),
            "second, amended"
        );
        assert_eq!(g.log(&root, None, 10, 0).await.unwrap().len(), 2);

        // Stash everything (including new files), then pop it back.
        assert!(!g.stash_push(&root, "").await.unwrap(), "nothing to stash");
        fs::write(root.join("a.json"), "3\n").unwrap();
        fs::write(root.join("new.json"), "n\n").unwrap();
        assert!(g.stash_push(&root, "wip").await.unwrap());
        let left = g.status(&root, None).await.unwrap().files;
        assert!(left.is_empty(), "{left:?}");
        let list = g.stash_list(&root).await.unwrap();
        assert_eq!((list.len(), list[0].index), (1, 0));
        assert!(list[0].message.contains("wip"));
        assert!(!g.stash_apply(&root, 0, true).await.unwrap());
        assert_eq!(fs::read_to_string(root.join("a.json")).unwrap(), "3\n");
        assert!(root.join("new.json").exists());
        assert!(g.stash_list(&root).await.unwrap().is_empty());

        // A stash that conflicts with a later commit stops with conflicts and is kept.
        g.stash_push(&root, "conflicting").await.unwrap();
        commit_file(&g, &root, "a.json", "4\n", "third").await;
        assert!(g.stash_apply(&root, 0, true).await.unwrap());
        assert!(
            g.status(&root, None)
                .await
                .unwrap()
                .files
                .iter()
                .any(|f| f.conflicted)
        );
        assert_eq!(g.stash_list(&root).await.unwrap().len(), 1);
        g.local(&root, &["reset", "--hard"]).await.unwrap();
        g.stash_drop(&root, 0).await.unwrap();
        assert!(g.stash_list(&root).await.unwrap().is_empty());
    }

    #[test]
    fn ssh_helpers() {
        assert!(is_ssh_url("git@github.com:team/apis.git"));
        assert!(is_ssh_url("ssh://git@host:2222/x.git"));
        assert!(!is_ssh_url("https://github.com/a/b.git"));
        assert!(!is_ssh_url("C:\\repos\\x.git"));
        assert!(!is_ssh_url("/srv/git/x.git"));
        assert!(!is_ssh_url("./a:b"));
        assert_eq!(
            ssh_prompt_key_path("Enter passphrase for key '/c/Users/Me/.ssh/id_ed25519': "),
            Some("/c/Users/Me/.ssh/id_ed25519")
        );
        assert_eq!(
            ssh_prompt_key_path("Are you sure you want to continue connecting (yes/no)?"),
            None
        );
        assert_eq!(
            normalize_key_path("/c/Users/Me/.ssh/id_ed25519"),
            normalize_key_path("C:\\Users\\Me\\.ssh\\id_ed25519")
        );
        assert_eq!(
            normalize_key_path("/home/me//.ssh/id_rsa"),
            "/home/me/.ssh/id_rsa"
        );
        assert!(has_conflict_markers(
            "a\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n"
        ));
        assert!(!has_conflict_markers(
            "{\"note\": \"======= not a marker\"}"
        ));
        assert!(conflict_side_missing('D', 'U', true) && !conflict_side_missing('D', 'U', false));
        assert!(conflict_side_missing('A', 'U', false) && conflict_side_missing('U', 'A', true));
    }

    #[tokio::test]
    async fn resolve_conflicts_safely() {
        let (_d, g, root) = repo().await;
        commit_file(&g, &root, "a.json", "{\"v\": 0}\n", "base").await;
        commit_file(&g, &root, "gone.json", "{}\n", "base 2").await;
        g.create_branch(&root, "theirs").await.unwrap();
        commit_file(&g, &root, "a.json", "{\"v\": \"theirs\"}\n", "theirs").await;
        commit_file(&g, &root, "gone.json", "{\"x\": 1}\n", "theirs edits gone").await;
        g.switch(&root, "main").await.unwrap();
        commit_file(&g, &root, "a.json", "{\"v\": \"ours\"}\n", "ours").await;
        g.local(&root, &["rm", "-q", "gone.json"]).await.unwrap();
        g.commit(&root, "ours deletes gone").await.unwrap();

        assert!(g.merge(&root, "theirs").await.unwrap());
        let st = g.status(&root, None).await.unwrap();
        let gone = st.files.iter().find(|f| f.path == "gone.json").unwrap();
        assert_eq!((gone.index, gone.worktree), ('D', 'U'));

        // Markers and invalid JSON can't be marked resolved.
        assert!(matches!(
            g.mark_resolved(&root, "a.json").await,
            Err(AppError::InvalidInput(m)) if m.contains("conflict markers")
        ));
        fs::write(root.join("a.json"), "{\"v\": ").unwrap();
        assert!(matches!(
            g.mark_resolved(&root, "a.json").await,
            Err(AppError::InvalidInput(m)) if m.contains("valid JSON")
        ));

        // Keep theirs for a.json; keep ours (deleted) for gone.json.
        g.resolve_conflict(&root, "a.json", false).await.unwrap();
        assert_eq!(
            fs::read_to_string(root.join("a.json")).unwrap(),
            "{\"v\": \"theirs\"}\n"
        );
        g.resolve_conflict(&root, "gone.json", true).await.unwrap();
        assert!(!root.join("gone.json").exists());
        let st = g.status(&root, None).await.unwrap();
        assert!(st.merging && !st.files.iter().any(|f| f.conflicted));
        assert!(
            g.resolve_conflict(&root, "a.json", true).await.is_err(),
            "no longer in conflict"
        );
        g.commit(&root, "merge theirs").await.unwrap();
        assert!(!g.status(&root, None).await.unwrap().merging);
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
