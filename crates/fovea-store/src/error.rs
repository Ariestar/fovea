use std::io;
use std::path::PathBuf;

/// Errors returned by the Fovea storage layer.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// A filesystem operation failed.
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },

    /// SQLite reported an error.
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),

    /// Caller-supplied input failed validation (empty title, bad ID, duplicate selection, ...).
    #[error("invalid input: {0}")]
    InvalidInput(String),

    /// The requested Home is not registered in this data root.
    #[error("home not found: {0}")]
    HomeNotFound(String),

    /// The requested line does not exist in the given Home.
    #[error("line not found: {0}")]
    LineNotFound(String),

    /// The requested message does not exist in the given Home.
    #[error("message not found: {0}")]
    MessageNotFound(String),

    /// The requested project does not exist in the given Home.
    #[error("project not found: {0}")]
    ProjectNotFound(String),

    /// The requested agent profile does not exist in the given Home.
    #[error("agent not found: {0}")]
    AgentNotFound(String),

    /// The requested run does not exist in the given Home.
    #[error("run not found: {0}")]
    RunNotFound(String),

    /// Import would overwrite an existing Home (same ID or existing directory).
    #[error("home conflict: {0}")]
    HomeConflict(String),

    /// `catalog.json` is unreadable, malformed, inconsistent, or from an unsupported version.
    #[error("invalid catalog at {path}: {reason}")]
    InvalidCatalog { path: PathBuf, reason: String },

    /// The import bundle is malformed, truncated, or fails its integrity / consistency checks.
    #[error("invalid bundle: {reason}")]
    InvalidBundle { reason: String },

    /// The import bundle uses a format, version, or checksum algorithm this build does not support.
    #[error("incompatible bundle: {reason}")]
    IncompatibleBundle { reason: String },

    /// The bundle exceeds the supported size limit.
    #[error("bundle is too large: {actual} bytes (limit {limit} bytes)")]
    BundleTooLarge { actual: u64, limit: u64 },

    /// Export refuses to overwrite an existing path.
    #[error("export target already exists: {}", .0.display())]
    ExportTargetExists(PathBuf),

    /// A Home database is missing, uses an unsupported schema, or contradicts the catalog.
    #[error("corrupt home {workspace_id}: {reason}")]
    CorruptHome {
        workspace_id: String,
        reason: String,
    },
}

impl StoreError {
    pub(crate) fn io(path: impl Into<PathBuf>, source: io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }
}
