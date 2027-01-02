//! Background ACP conversations for `fovead`.
//!
//! One [`Sessions`] handle owns every ACP agent process started by this
//! daemon. Each `(home, conversation, agent)` triple is backed by one
//! persistent [`fovea_acp`] session that is reused across prompts; prompts are
//! serialized per triple and rejected while that session is busy.
//!
//! A run is independent of its subscribers. Events are numbered per run
//! starting at 1 and kept in a bounded replay buffer:
//!
//! * `{"type":"delta","id":..,"seq":n,"text":..}`
//! * `{"type":"tool","id":..,"seq":n,"callId":..,"title":..,"kind":..,"status":..,"details":..}`
//! * `{"type":"plan","id":..,"seq":n,"entries":[{"content":..,"priority":..,"status":..}]}`
//! * `{"type":"permission","id":..,"seq":n,"requestId":..,"title":..,"options":[{"optionId":..,"name":..,"kind":..}]}`
//! * `{"type":"done","id":..,"seq":n}`
//! * `{"type":"error","id":..,"seq":n,"message":..}`
//!
//! Only `done` and `error` are terminal. Pending permission requests are
//! tracked per run until answered, cancelled, or terminal, so a reconnecting
//! subscriber can resume, see the replayed permission request, and answer it.
//!
//! Dropping a receiver only drops that subscription; the agent keeps running.
//! Subscribers get a bounded queue: one that falls behind is disconnected (its
//! stream ends without a terminal event) rather than blocking the session, and
//! can catch up with [`Sessions::resume`]. If the replay buffer no longer
//! covers the requested position, `resume` returns an explicit error instead of
//! silently skipping events, and a slow subscriber can observe the gap the same
//! way. Finished runs are retained only up to a fixed count.

mod actor;
pub(crate) mod events;
mod runs;
pub(crate) use runs::ReplayExpired;
mod state;
#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use actor::Runner;
use state::{Inner, State};

/// Cloneable handle to the daemon's background sessions.
#[derive(Clone)]
pub struct Sessions {
    inner: Arc<Inner>,
    bindings: Arc<BindingLocks>,
    task_admission: Arc<tokio::sync::Mutex<()>>,
}

impl Default for Sessions {
    fn default() -> Self {
        let runner: Runner = Arc::new(actor::spawn_acp);
        Self::with_runner(Config::default(), runner)
    }
}

/// Identity of a persisted ACP session: one per `(home, conversation, agent, cwd)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionScope {
    pub home: String,
    pub conversation: String,
    pub agent: String,
    pub cwd: PathBuf,
}

/// Callback invoked whenever a fresh ACP session id is created or loaded.
pub type SessionSink = Arc<dyn Fn(SessionScope, String) + Send + Sync>;
pub(crate) type SessionNotice = Arc<dyn Fn(String) + Send + Sync>;

/// Snapshot of a still-running run, used to reattach a freshly loaded client.
#[derive(Clone, Debug)]
pub struct ActiveRunSnapshot {
    pub id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub agent_id: String,
    pub seq: u64,
    pub text: String,
    pub tools: Vec<serde_json::Value>,
    pub plan: Option<Vec<serde_json::Value>>,
    pub permissions: Vec<serde_json::Value>,
}

type BindingLocks =
    Mutex<std::collections::HashMap<(String, String), std::sync::Weak<tokio::sync::Mutex<()>>>>;

impl Sessions {
    /// Serialize rebinding with prompt admission for one Home and conversation only.
    pub(crate) async fn task_guard(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.task_admission.clone().lock_owned().await
    }

    pub(crate) async fn binding_guard(
        &self,
        home: &str,
        conversation: &str,
    ) -> tokio::sync::OwnedMutexGuard<()> {
        let gate = {
            let mut bindings = lock(&self.bindings);
            bindings.retain(|_, gate| gate.strong_count() != 0);
            let entry = bindings
                .entry((home.to_owned(), conversation.to_owned()))
                .or_default();
            entry.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(tokio::sync::Mutex::new(()));
                *entry = Arc::downgrade(&gate);
                gate
            })
        };
        gate.lock_owned().await
    }

    fn with_runner(config: Config, runner: Runner) -> Self {
        Self {
            bindings: Arc::default(),
            task_admission: Arc::default(),
            inner: Arc::new(Inner {
                runner,
                state: Mutex::new(State::new(config)),
                session_sink: None,
            }),
        }
    }

    /// Creates a daemon session manager that persists session ids through `sink`.
    pub fn with_session_sink(sink: SessionSink) -> Self {
        let runner: Runner = Arc::new(actor::spawn_acp);
        Self {
            bindings: Arc::default(),
            task_admission: Arc::default(),
            inner: Arc::new(Inner {
                runner,
                state: Mutex::new(State::new(Config::default())),
                session_sink: Some(sink),
            }),
        }
    }
}

/// A concrete agent configuration for one session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub mcp_servers: Vec<serde_json::Value>,
    /// Reference project roots that must not be modified by this run.
    pub read_only_roots: Vec<PathBuf>,
}

/// Resource limits for one [`Sessions`] handle.
#[derive(Clone, Debug)]
pub(super) struct Config {
    pub(super) max_sessions: usize,
    pub(super) max_runs: usize,
    pub(super) max_subscribers: usize,
    pub(super) replay_events: usize,
    pub(super) replay_bytes: usize,
    pub(super) subscriber_margin: usize,
    pub(super) max_prompt_bytes: usize,
    pub(super) command_capacity: usize,
    pub(super) event_capacity: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_sessions: 32,
            max_runs: 128,
            max_subscribers: 8,
            replay_events: 2048,
            replay_bytes: 2 * 1024 * 1024,
            subscriber_margin: 16,
            max_prompt_bytes: 1024 * 1024,
            command_capacity: 16,
            event_capacity: 64,
        }
    }
}

impl Config {
    /// Live subscriber queues are big enough to accept a full replay plus a
    /// little slack for events that arrive while the replay is being read.
    pub(super) fn subscriber_capacity(&self) -> usize {
        self.replay_events.max(1) + self.subscriber_margin
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
