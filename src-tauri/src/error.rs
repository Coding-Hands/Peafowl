use serde::Serialize;

/// Errors returned to the frontend over IPC.
///
/// Serialized as `{ "kind": "...", "message": "..." }` so the UI can branch on
/// `kind` (for example, offering to initialize a folder that is not yet a
/// workspace) while still showing a readable message.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Io(#[from] std::io::Error),

    #[error("Invalid JSON in {path}: {source}")]
    Json {
        path: String,
        #[source]
        source: serde_json::Error,
    },

    #[error("The folder does not exist or is not a directory: {0}")]
    NotADirectory(String),

    #[error("This folder is not a workspace yet (no api-client.json found): {0}")]
    NotAWorkspace(String),

    #[error("This folder is already a workspace: {0}")]
    AlreadyAWorkspace(String),

    #[error(
        "This workspace uses format version {found}, but this version of the app supports up to {supported}. Update the app to open it."
    )]
    UnsupportedFormatVersion { found: u32, supported: u32 },

    #[error("{0}")]
    InvalidInput(String),

    #[error(
        "Unresolved variables: {}. Define them in the selected environment, the workspace, collection, folder or request, or select an environment that has them.",
        .0.iter().map(|v| format!("{{{{{v}}}}}")).collect::<Vec<_>>().join(", ")
    )]
    UnresolvedVariables(Vec<String>),

    #[error("{0}")]
    Timeout(String),

    #[error("Could not connect: {0}")]
    Connection(String),

    #[error("TLS/certificate error: {0}")]
    Tls(String),

    #[error("Request cancelled.")]
    Cancelled,

    #[error("The response is larger than the {0} MB limit and was not loaded.")]
    ResponseTooLarge(u64),

    #[error("{0}")]
    Http(String),

    #[error("{0}")]
    NotFound(String),

    #[error("{0}")]
    Auth(String),

    #[error("{0}")]
    Git(String),

    /// A pre-request script failed, so the request was not sent.
    #[error("Pre-request script failed: {0}")]
    Script(String),

    #[error(
        "Git is not installed or not on the PATH. Install Git (https://git-scm.com/downloads) and restart the app."
    )]
    GitMissing,

    #[error(
        "Your branch and the remote branch have diverged, so they can't be fast-forwarded. Merge the remote changes, or resolve it with your Git tool."
    )]
    GitDiverged,

    #[error("Git doesn't know who you are yet. Set your name and email for commits.")]
    GitIdentityMissing,

    /// `git branch -d` refused: the branch has unmerged commits.
    #[error(
        "The branch \"{0}\" has commits that aren't merged anywhere else. Deleting it loses them."
    )]
    GitNotMerged(String),

    /// Local changes are in the way of a switch, merge or stash apply.
    #[error("{0}")]
    GitLocalChanges(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            AppError::Io(_) => "io",
            AppError::Json { .. } => "invalidJson",
            AppError::NotADirectory(_) => "notADirectory",
            AppError::NotAWorkspace(_) => "notAWorkspace",
            AppError::AlreadyAWorkspace(_) => "alreadyAWorkspace",
            AppError::UnsupportedFormatVersion { .. } => "unsupportedFormatVersion",
            AppError::InvalidInput(_) => "invalidInput",
            AppError::UnresolvedVariables(_) => "unresolvedVariables",
            AppError::Timeout(_) => "timeout",
            AppError::Connection(_) => "connection",
            AppError::Tls(_) => "tls",
            AppError::Cancelled => "cancelled",
            AppError::ResponseTooLarge(_) => "responseTooLarge",
            AppError::Http(_) => "http",
            AppError::NotFound(_) => "notFound",
            AppError::Auth(_) => "auth",
            AppError::Git(_) => "git",
            AppError::Script(_) => "script",
            AppError::GitMissing => "gitMissing",
            AppError::GitDiverged => "gitDiverged",
            AppError::GitIdentityMissing => "gitIdentityMissing",
            AppError::GitNotMerged(_) => "gitNotMerged",
            AppError::GitLocalChanges(_) => "gitLocalChanges",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("AppError", 2)?;
        s.serialize_field("kind", self.kind())?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;
