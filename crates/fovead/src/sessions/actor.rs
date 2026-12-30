//! Session actor lifecycle: drives one ACP process, forwards its events into
//! shared state, and cleans up when the process ends.

use std::sync::Arc;

use fovea_acp::{Command, Event};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::state::{Inner, SessionKey};
use super::{Agent, SessionNotice, SessionScope, lock};

pub(crate) type Runner = Arc<
    dyn Fn(
            Agent,
            Option<String>,
            mpsc::Receiver<Command>,
            mpsc::Sender<Event>,
            SessionNotice,
        ) -> JoinHandle<anyhow::Result<()>>
        + Send
        + Sync,
>;

pub(super) fn spawn_acp(
    agent: Agent,
    resume_session: Option<String>,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
    notice: SessionNotice,
) -> JoinHandle<anyhow::Result<()>> {
    tokio::spawn(async move {
        fovea_acp::run_resume(
            agent.executable,
            agent.args,
            agent.cwd,
            resume_session,
            Some(notice),
            agent.mcp_servers,
            commands,
            events,
        )
        .await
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
#[allow(clippy::too_many_arguments)]
pub(super) async fn session_actor(
    inner: Arc<Inner>,
    session_id: u64,
    key: SessionKey,
    agent: Agent,
    resume_session: Option<String>,
    commands: mpsc::Receiver<Command>,
    acp_events: mpsc::Sender<Event>,
    mut events: mpsc::Receiver<Event>,
) {
    let guard = SessionGuard {
        inner: inner.clone(),
        session_id,
        key: key.clone(),
    };
    let notice: SessionNotice = {
        let inner = inner.clone();
        let key = key.clone();
        Arc::new(move |session_id: String| {
            if let Some(sink) = &inner.session_sink {
                sink(
                    SessionScope {
                        home: key.home.clone(),
                        conversation: key.conversation.clone(),
                        agent: key.agent.clone(),
                        cwd: key.cwd.clone(),
                    },
                    session_id,
                );
            }
        })
    };
    let runner = (inner.runner)(agent, resume_session, commands, acp_events, notice);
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
