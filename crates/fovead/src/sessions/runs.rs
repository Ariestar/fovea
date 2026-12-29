//! Session scheduling: prompt admission, cancellation, permission routing,
//! and replay resumption.

use anyhow::bail;
use fovea_acp::{Command, PermissionMode};
use serde_json::Value;
use tokio::sync::mpsc;

use super::actor::session_actor;
use super::state::{Run, SessionEntry, SessionKey, State};
use super::{Agent, Sessions, lock};

const MAX_KEY_BYTES: usize = 256;
const MAX_AGENT_ARGS: usize = 256;

impl Sessions {
    /// Start a prompt run on the session for `(home_id, conversation_id,
    /// agent_id)` with the safe [`PermissionMode::Ask`] default and return a
    /// live subscription to its events.
    ///
    /// The session is created on first use and kept alive for later prompts.
    /// A prompt is rejected while the session still has an active run, while
    /// `id` collides with a retained run, or when a resource limit is reached.
    /// Failures after the run is accepted are reported as an `error` event.
    #[allow(dead_code)]
    pub async fn prompt(
        &self,
        home_id: String,
        conversation_id: String,
        agent_id: String,
        agent: Agent,
        id: String,
        text: String,
    ) -> anyhow::Result<mpsc::Receiver<Value>> {
        self.prompt_with_permission(
            home_id,
            conversation_id,
            agent_id,
            agent,
            id,
            text,
            PermissionMode::Ask,
        )
        .await
    }

    /// Like [`Sessions::prompt`], with an explicit per-prompt permission mode.
    /// The mode applies to this prompt only; it is not stored on the session.
    #[allow(clippy::too_many_arguments)]
    pub async fn prompt_with_permission(
        &self,
        home_id: String,
        conversation_id: String,
        agent_id: String,
        agent: Agent,
        id: String,
        text: String,
        permission_mode: PermissionMode,
    ) -> anyhow::Result<mpsc::Receiver<Value>> {
        check_token("home id", &home_id)?;
        check_token("conversation id", &conversation_id)?;
        check_token("agent id", &agent_id)?;
        check_token("run id", &id)?;
        check_agent(&agent)?;
        if text.is_empty() {
            bail!("prompt text must not be empty");
        }

        let key = SessionKey {
            home: home_id,
            conversation: conversation_id,
            agent: agent_id,
        };

        let mut to_abort = Vec::new();
        let (commands, receiver) = {
            let mut guard = lock(&self.inner.state);
            let state = &mut *guard;

            if text.len() > state.config.max_prompt_bytes {
                bail!(
                    "prompt text exceeds {} bytes",
                    state.config.max_prompt_bytes
                );
            }
            if state.runs.contains_key(&id) {
                bail!("run id already exists: {id}");
            }

            // A session whose command channel is closed is dead even if its
            // cleanup has not run yet; drop it so this prompt gets a fresh one.
            if state
                .sessions
                .get(&key)
                .is_some_and(|entry| entry.commands.is_closed())
                && let Some(old) = state.sessions.remove(&key)
            {
                to_abort.push(old.abort);
                if let Some(run_id) = old.active_run {
                    state.fail_run(&run_id, "agent session ended".to_string());
                }
            }

            if let Some(entry) = state.sessions.get(&key) {
                if entry.agent != agent {
                    bail!("agent configuration does not match the existing session");
                }
                if entry.active_run.is_some() {
                    bail!("session is busy");
                }
            }

            let needs_session = !state.sessions.contains_key(&key);
            if needs_session
                && state.sessions.len() >= state.config.max_sessions
                && !state
                    .sessions
                    .values()
                    .any(|entry| entry.active_run.is_none())
            {
                bail!("too many active sessions");
            }

            // Make room by evicting the oldest finished run. Live runs are
            // never evicted; if only live runs remain the prompt is rejected.
            while state.runs.len() >= state.config.max_runs {
                let Some(old_id) = state.finished.pop_front() else {
                    bail!("too many runs");
                };
                state.runs.remove(&old_id);
            }

            let commands = if needs_session {
                if state.sessions.len() >= state.config.max_sessions
                    && let Some(victim) = state
                        .sessions
                        .iter()
                        .filter(|(_, entry)| entry.active_run.is_none())
                        .min_by_key(|(_, entry)| entry.last_used)
                        .map(|(key, _)| key.clone())
                    && let Some(old) = state.sessions.remove(&victim)
                {
                    to_abort.push(old.abort);
                }

                let session_id = state.next_session_id();
                let touch = state.next_touch();
                let (commands, commands_rx) = mpsc::channel(state.config.command_capacity);
                let (events_tx, events_rx) = mpsc::channel(state.config.event_capacity);
                let actor = session_actor(
                    self.inner.clone(),
                    session_id,
                    key.clone(),
                    agent.clone(),
                    commands_rx,
                    events_tx,
                    events_rx,
                );
                let handle = tokio::spawn(actor);
                state.sessions.insert(
                    key.clone(),
                    SessionEntry {
                        session_id,
                        agent: agent.clone(),
                        commands: commands.clone(),
                        active_run: None,
                        last_used: touch,
                        abort: handle.abort_handle(),
                    },
                );
                commands
            } else {
                let touch = state.next_touch();
                let entry = state.sessions.get_mut(&key).expect("session checked above");
                entry.last_used = touch;
                entry.commands.clone()
            };

            let session_id = state.sessions.get(&key).expect("session ready").session_id;
            let (sub_tx, receiver) = mpsc::channel(state.config.subscriber_capacity());
            state.runs.insert(
                id.clone(),
                Run {
                    key: key.clone(),
                    session_id,
                    next_seq: 1,
                    records: std::collections::VecDeque::new(),
                    bytes: 0,
                    subscribers: vec![sub_tx],
                    terminal: false,
                    pending_permissions: std::collections::HashSet::new(),
                },
            );
            if let Some(entry) = state.sessions.get_mut(&key) {
                entry.active_run = Some(id.clone());
            }

            drop(guard);
            (commands, receiver)
        };
        for abort in to_abort {
            abort.abort();
        }

        if commands
            .send(Command::Prompt {
                id: id.clone(),
                text,
                permission_mode,
            })
            .await
            .is_err()
        {
            self.inner
                .fail_run(&id, "agent session ended before accepting the prompt");
        }
        Ok(receiver)
    }

    /// Ask the run `id` to stop. Cancelling an already finished run is a
    /// no-op; the run's terminal event still arrives through its subscribers.
    pub async fn cancel(&self, id: &str) -> anyhow::Result<()> {
        let commands = {
            let mut state = lock(&self.inner.state);
            let Some(run) = state.runs.get_mut(id) else {
                bail!("unknown run: {id}");
            };
            if run.terminal {
                return Ok(());
            }
            // A cancelled prompt no longer accepts permission decisions; the
            // bridge answers its pending ACP permission requests as cancelled.
            run.pending_permissions.clear();
            let key = run.key.clone();
            let session_id = run.session_id;
            state
                .sessions
                .get(&key)
                .filter(|entry| entry.session_id == session_id)
                .map(|entry| entry.commands.clone())
        };
        let Some(commands) = commands else {
            self.inner
                .fail_run(id, "agent session is no longer available");
            return Ok(());
        };
        if commands
            .send(Command::Cancel { id: id.to_string() })
            .await
            .is_err()
        {
            self.inner.fail_run(id, "agent session ended before cancel");
            bail!("agent session ended before cancel");
        }
        Ok(())
    }

    /// Route a permission decision to the active run and session that own
    /// `request_id`, returning an error when the run or pending request is
    /// unknown.
    ///
    /// The native client sends a transport frame id as `id`. When `id` names a
    /// known run, `request_id` must be pending on that run; otherwise the
    /// unique pending request is located by `request_id` alone. A decision is
    /// accepted at most once per pending request; finishing or cancelling
    /// clears pending requests.
    pub async fn permission_decision(
        &self,
        id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> anyhow::Result<()> {
        check_token("permission request id", request_id)?;
        let (commands, run_id) = {
            let mut state = lock(&self.inner.state);
            let run_id = if state.runs.contains_key(id) {
                id.to_string()
            } else {
                let mut matching = state
                    .runs
                    .iter()
                    .filter(|(_, run)| {
                        !run.terminal && run.pending_permissions.contains(request_id)
                    })
                    .map(|(run_id, _)| run_id.clone());
                let Some(found) = matching.next() else {
                    bail!("no pending permission request {request_id}");
                };
                if matching.next().is_some() {
                    bail!("permission request {request_id} belongs to more than one run");
                }
                found
            };
            let Some(run) = state.runs.get_mut(&run_id) else {
                bail!("unknown run: {run_id}");
            };
            if run.terminal {
                bail!("run has already finished: {run_id}");
            }
            if !run.pending_permissions.remove(request_id) {
                bail!("no pending permission request {request_id} for run {run_id}");
            }
            let key = run.key.clone();
            let session_id = run.session_id;
            let Some(entry) = state
                .sessions
                .get(&key)
                .filter(|entry| entry.session_id == session_id)
                .map(|entry| entry.commands.clone())
            else {
                let message = "agent session is no longer available";
                drop(state);
                self.inner.fail_run(&run_id, message);
                bail!("{message}");
            };
            (entry, run_id)
        };
        if commands
            .send(Command::PermissionDecision {
                request_id: request_id.to_string(),
                option_id,
            })
            .await
            .is_err()
        {
            self.inner
                .fail_run(&run_id, "agent session ended before permission decision");
            bail!("agent session ended before permission decision");
        }
        Ok(())
    }

    /// Subscribe to run `id` again, replaying every retained event with
    /// `seq > after` before delivering live events.
    ///
    /// Returns an error when the run is unknown or expired, when `after` is
    /// ahead of the run, or when events after `after` were already evicted from
    /// the bounded replay buffer.
    pub async fn resume(&self, id: &str, after: u64) -> anyhow::Result<mpsc::Receiver<Value>> {
        let mut guard = lock(&self.inner.state);
        let State { runs, config, .. } = &mut *guard;
        let Some(run) = runs.get_mut(id) else {
            bail!("unknown run: {id}");
        };
        let last = run.next_seq - 1;
        if after > last {
            bail!("cannot resume after seq {after}: run is at seq {last}");
        }
        let oldest = State::oldest_seq(run);
        if after < oldest.saturating_sub(1) {
            bail!("events after seq {after} are no longer retained (oldest retained seq {oldest})");
        }
        if !run.terminal && run.subscribers.len() >= config.max_subscribers {
            bail!("too many subscribers for run {id}");
        }

        let (sender, receiver) = mpsc::channel(config.subscriber_capacity());
        for record in run.records.iter().filter(|record| record.seq > after) {
            sender
                .try_send(record.value.clone())
                .map_err(|_| anyhow::anyhow!("failed to replay event seq {}", record.seq))?;
        }
        if !run.terminal {
            run.subscribers.push(sender);
        }
        Ok(receiver)
    }
}

fn check_token(field: &str, value: &str) -> anyhow::Result<()> {
    if value.is_empty() {
        bail!("{field} must not be empty");
    }
    if value.len() > MAX_KEY_BYTES {
        bail!("{field} exceeds {MAX_KEY_BYTES} bytes");
    }
    Ok(())
}

fn check_agent(agent: &Agent) -> anyhow::Result<()> {
    if agent.executable.as_os_str().is_empty() {
        bail!("agent executable must not be empty");
    }
    if agent.cwd.as_os_str().is_empty() {
        bail!("agent working directory must not be empty");
    }
    if agent.args.len() > MAX_AGENT_ARGS {
        bail!("agent exceeds {MAX_AGENT_ARGS} arguments");
    }
    Ok(())
}
