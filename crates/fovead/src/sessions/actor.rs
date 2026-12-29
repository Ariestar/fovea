//! Session actor lifecycle: drives one ACP process, forwards its events into
//! shared state, and cleans up when the process ends.

use std::sync::Arc;

use fovea_acp::{Command, Event};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::state::{Inner, SessionKey};
use super::{Agent, lock};

pub(crate) type Runner = Arc<
    dyn Fn(Agent, mpsc::Receiver<Command>, mpsc::Sender<Event>) -> JoinHandle<anyhow::Result<()>>
        + Send
        + Sync,
>;

pub(super) fn spawn_acp(
    agent: Agent,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> JoinHandle<anyhow::Result<()>> {
    tokio::spawn(async move {
        fovea_acp::run(agent.executable, agent.args, agent.cwd, commands, events).await
    })
}

struct SessionGuard {
    inner: Arc<Inner>,
    session_id: u64,
    key: SessionKey,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.inner.session_ended(
            self.session_id,
            &self.key,
            "agent session stopped unexpectedly".to_string(),
        );
    }
}

/// Drives one ACP session: starts `fovea_acp::run`, forwards its events into
/// the shared state, and fails the active run if the agent process ends.
pub(super) async fn session_actor(
    inner: Arc<Inner>,
    session_id: u64,
    key: SessionKey,
    agent: Agent,
    commands: mpsc::Receiver<Command>,
    acp_events: mpsc::Sender<Event>,
    mut events: mpsc::Receiver<Event>,
) {
    let guard = SessionGuard {
        inner: inner.clone(),
        session_id,
        key: key.clone(),
    };
    let runner = (inner.runner)(agent, commands, acp_events);
    while let Some(event) = events.recv().await {
        lock(&inner.state).append_event(session_id, event);
    }
    let failure = match runner.await {
        Ok(Ok(())) => "agent exited before completing the prompt".to_string(),
        Ok(Err(error)) => format!("agent failed: {error:#}"),
        Err(error) => format!("agent task failed: {error}"),
    };
    inner.session_ended(session_id, &key, failure);
    drop(guard);
}
