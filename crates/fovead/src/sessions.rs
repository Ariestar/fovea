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

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use anyhow::bail;
use fovea_acp::{Command, Event, PermissionMode};
use serde_json::{Value, json};
use tokio::{
    sync::mpsc,
    task::{AbortHandle, JoinHandle},
};

/// Per-record bookkeeping allowance used for the replay byte budget.
const REPLAY_EVENT_OVERHEAD_BYTES: usize = 24;
const MAX_KEY_BYTES: usize = 256;
const MAX_AGENT_ARGS: usize = 256;

/// Cloneable handle to the daemon's background sessions.
#[derive(Clone)]
pub struct Sessions {
    inner: Arc<Inner>,
}

impl Default for Sessions {
    fn default() -> Self {
        let runner: Runner = Arc::new(spawn_acp);
        Self::with_runner(Config::default(), runner)
    }
}

/// A concrete agent configuration for one session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
}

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

                let session_id = state.next_session_id;
                state.next_session_id += 1;
                let touch = state.next_touch;
                state.next_touch += 1;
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
                let touch = state.next_touch;
                state.next_touch += 1;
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
                    records: VecDeque::new(),
                    bytes: 0,
                    subscribers: vec![sub_tx],
                    terminal: false,
                    pending_permissions: HashSet::new(),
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

impl Sessions {
    fn with_runner(config: Config, runner: Runner) -> Self {
        Self {
            inner: Arc::new(Inner {
                runner,
                state: Mutex::new(State::new(config)),
            }),
        }
    }
}

type Runner = Arc<
    dyn Fn(Agent, mpsc::Receiver<Command>, mpsc::Sender<Event>) -> JoinHandle<anyhow::Result<()>>
        + Send
        + Sync,
>;

fn spawn_acp(
    agent: Agent,
    commands: mpsc::Receiver<Command>,
    events: mpsc::Sender<Event>,
) -> JoinHandle<anyhow::Result<()>> {
    tokio::spawn(async move {
        fovea_acp::run(agent.executable, agent.args, agent.cwd, commands, events).await
    })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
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

#[derive(Clone, Debug)]
struct Config {
    max_sessions: usize,
    max_runs: usize,
    max_subscribers: usize,
    replay_events: usize,
    replay_bytes: usize,
    subscriber_margin: usize,
    max_prompt_bytes: usize,
    command_capacity: usize,
    event_capacity: usize,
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
    fn subscriber_capacity(&self) -> usize {
        self.replay_events.max(1) + self.subscriber_margin
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SessionKey {
    home: String,
    conversation: String,
    agent: String,
}

struct Inner {
    runner: Runner,
    state: Mutex<State>,
}

struct State {
    config: Config,
    sessions: HashMap<SessionKey, SessionEntry>,
    runs: HashMap<String, Run>,
    finished: VecDeque<String>,
    next_session_id: u64,
    next_touch: u64,
}

struct SessionEntry {
    session_id: u64,
    agent: Agent,
    commands: mpsc::Sender<Command>,
    active_run: Option<String>,
    last_used: u64,
    abort: AbortHandle,
}

struct Run {
    key: SessionKey,
    session_id: u64,
    next_seq: u64,
    records: VecDeque<Record>,
    bytes: usize,
    subscribers: Vec<mpsc::Sender<Value>>,
    terminal: bool,
    pending_permissions: HashSet<String>,
}

struct Record {
    seq: u64,
    size: usize,
    value: Value,
}

impl State {
    fn new(config: Config) -> Self {
        Self {
            config,
            sessions: HashMap::new(),
            runs: HashMap::new(),
            finished: VecDeque::new(),
            next_session_id: 1,
            next_touch: 1,
        }
    }

    fn oldest_seq(run: &Run) -> u64 {
        run.records
            .front()
            .map_or(run.next_seq, |record| record.seq)
    }

    /// Append one event to run `id`, keeping the replay buffer inside its
    /// event and byte budgets and pushing a copy to every live subscriber.
    /// A subscriber whose queue is full is removed (closing its stream) so a
    /// slow reader can never stall the session. Returns whether the run
    /// accepted the event.
    fn append(
        &mut self,
        session_id: u64,
        id: &str,
        terminal: bool,
        build: impl FnOnce(u64) -> Value,
    ) -> bool {
        let State {
            runs,
            finished,
            sessions,
            config,
            ..
        } = self;
        let Some(run) = runs.get_mut(id) else {
            return false;
        };
        if run.terminal || run.session_id != session_id {
            return false;
        }

        let seq = run.next_seq;
        let value = build(seq);
        let size = value.to_string().len() + REPLAY_EVENT_OVERHEAD_BYTES;
        run.next_seq += 1;
        run.bytes = run.bytes.saturating_add(size);
        run.records.push_back(Record {
            seq,
            size,
            value: value.clone(),
        });
        while run.records.len() > config.replay_events || run.bytes > config.replay_bytes {
            if run.records.len() <= 1 {
                break;
            }
            if let Some(old) = run.records.pop_front() {
                run.bytes = run.bytes.saturating_sub(old.size);
            }
        }

        let mut index = 0;
        while index < run.subscribers.len() {
            match run.subscribers[index].try_send(value.clone()) {
                Ok(()) => index += 1,
                Err(_) => {
                    let _ = run.subscribers.swap_remove(index);
                }
            }
        }

        if terminal {
            run.terminal = true;
            run.subscribers.clear();
            run.pending_permissions.clear();
            let key = run.key.clone();
            let run_session_id = run.session_id;
            if let Some(entry) = sessions.get_mut(&key)
                && entry.session_id == run_session_id
                && entry.active_run.as_deref() == Some(id)
            {
                entry.active_run = None;
            }
            finished.push_back(id.to_string());
        }
        true
    }

    fn append_event(&mut self, session_id: u64, event: Event) {
        match event {
            Event::Delta { id, text } => {
                let event_id = id.clone();
                self.append(
                    session_id,
                    &id,
                    false,
                    move |seq| json!({"type": "delta", "id": event_id, "text": text, "seq": seq}),
                );
            }
            Event::Tool {
                id,
                call_id,
                title,
                kind,
                status,
                details,
            } => {
                let event_id = id.clone();
                self.append(session_id, &id, false, move |seq| {
                    json!({
                        "type": "tool",
                        "id": event_id,
                        "seq": seq,
                        "callId": call_id,
                        "title": title,
                        "kind": kind,
                        "status": status,
                        "details": details
                    })
                });
            }
            Event::Plan { id, entries } => {
                let event_id = id.clone();
                let entries: Vec<Value> = entries
                    .into_iter()
                    .map(|entry| {
                        json!({
                            "content": entry.content,
                            "priority": entry.priority,
                            "status": entry.status
                        })
                    })
                    .collect();
                self.append(session_id, &id, false, move |seq| {
                    json!({"type": "plan", "id": event_id, "seq": seq, "entries": entries})
                });
            }
            Event::PermissionRequest {
                id,
                request_id,
                title,
                options,
            } => {
                let event_id = id.clone();
                let pending_id = request_id.clone();
                let options: Vec<Value> = options
                    .into_iter()
                    .map(|option| {
                        json!({
                            "optionId": option.option_id,
                            "name": option.name,
                            "kind": option.kind
                        })
                    })
                    .collect();
                let appended = self.append(session_id, &id, false, move |seq| {
                    json!({
                        "type": "permission",
                        "id": event_id,
                        "seq": seq,
                        "requestId": request_id,
                        "title": title,
                        "options": options
                    })
                });
                if appended && let Some(run) = self.runs.get_mut(&id) {
                    run.pending_permissions.insert(pending_id);
                }
            }
            Event::Done { id } => {
                let event_id = id.clone();
                self.append(
                    session_id,
                    &id,
                    true,
                    move |seq| json!({"type": "done", "id": event_id, "seq": seq}),
                );
            }
            Event::Error { id, message } => {
                let event_id = id.clone();
                self.append(session_id, &id, true, move |seq| {
                    json!({"type": "error", "id": event_id, "message": message, "seq": seq})
                });
            }
        }
    }

    fn fail_run(&mut self, id: &str, message: String) {
        let Some(run) = self.runs.get(id) else {
            return;
        };
        if run.terminal {
            return;
        }
        let session_id = run.session_id;
        let event_id = id.to_string();
        self.append(
            session_id,
            id,
            true,
            move |seq| json!({"type": "error", "id": event_id, "message": message, "seq": seq}),
        );
    }
}

impl Inner {
    fn fail_run(&self, id: &str, message: &str) {
        let mut state = lock(&self.state);
        state.fail_run(id, message.to_string());
    }

    fn session_ended(&self, session_id: u64, key: &SessionKey, message: String) {
        let active_run = {
            let mut state = lock(&self.state);
            let current = state
                .sessions
                .get(key)
                .is_some_and(|entry| entry.session_id == session_id);
            if !current {
                return;
            }
            state
                .sessions
                .remove(key)
                .and_then(|entry| entry.active_run)
        };
        if let Some(run_id) = active_run {
            self.fail_run(&run_id, &message);
        }
    }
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
async fn session_actor(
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

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        path::PathBuf,
        sync::{Arc, atomic::Ordering},
        time::Duration,
    };

    use fovea_acp::{Command, Event, PermissionMode, PermissionOption, PlanEntry};
    use serde_json::{Value, json};
    use tokio::{
        sync::{Notify, mpsc},
        time::timeout,
    };

    use super::{Agent, Config, Runner, Sessions, lock};

    #[derive(Clone, Default)]
    struct Probe {
        instances: Arc<std::sync::atomic::AtomicUsize>,
        log: Arc<std::sync::Mutex<Vec<String>>>,
        release: Arc<Notify>,
    }

    impl Probe {
        fn record(&self, entry: impl Into<String>) {
            lock(&self.log).push(entry.into());
        }

        fn entries(&self) -> Vec<String> {
            lock(&self.log).clone()
        }

        fn instances(&self) -> usize {
            self.instances.load(Ordering::SeqCst)
        }
    }

    fn sessions_with(probe: &Probe, config: Config) -> Sessions {
        let probe = probe.clone();
        let runner: Runner = Arc::new(
            move |_agent: Agent, commands: mpsc::Receiver<Command>, events: mpsc::Sender<Event>| {
                let probe = probe.clone();
                let instance = probe.instances.fetch_add(1, Ordering::SeqCst) + 1;
                tokio::spawn(async move { fake_main(probe, instance, commands, events).await })
            },
        );
        Sessions::with_runner(config, runner)
    }

    fn test_agent() -> Agent {
        Agent {
            executable: PathBuf::from("/bin/fake-agent"),
            args: vec!["--acp".to_string()],
            cwd: PathBuf::from("."),
        }
    }

    fn sendable(
        events: &mpsc::Sender<Event>,
        event: Event,
    ) -> impl std::future::Future<Output = bool> + '_ {
        let events = events.clone();
        async move { events.send(event).await.is_ok() }
    }

    async fn fake_main(
        probe: Probe,
        instance: usize,
        mut commands: mpsc::Receiver<Command>,
        events: mpsc::Sender<Event>,
    ) -> anyhow::Result<()> {
        probe.record(format!("start:{instance}"));
        let mut held: HashMap<String, &'static str> = HashMap::new();
        let mut pending_permissions: HashMap<String, String> = HashMap::new();
        while let Some(command) = commands.recv().await {
            match command {
                Command::Prompt {
                    id,
                    text,
                    permission_mode,
                } => {
                    probe.record(format!("prompt:{instance}:{id}:{text}"));
                    probe.record(format!("mode:{instance}:{id}:{permission_mode:?}"));
                    match text.as_str() {
                        "structured" => {
                            if !sendable(
                                &events,
                                Event::Tool {
                                    id: id.clone(),
                                    call_id: "call-1".into(),
                                    title: "Run".into(),
                                    kind: Some("execute".into()),
                                    status: Some("pending".into()),
                                    details: Some("echo hi".into()),
                                },
                            )
                            .await
                            {
                                break;
                            }
                            if !sendable(
                                &events,
                                Event::Plan {
                                    id: id.clone(),
                                    entries: vec![PlanEntry {
                                        content: "step".into(),
                                        priority: "high".into(),
                                        status: "pending".into(),
                                    }],
                                },
                            )
                            .await
                            {
                                break;
                            }
                            let request_id = format!("{id}:perm-1");
                            if !sendable(
                                &events,
                                Event::PermissionRequest {
                                    id: id.clone(),
                                    request_id: request_id.clone(),
                                    title: "Ask".into(),
                                    options: vec![PermissionOption {
                                        option_id: "allow".into(),
                                        name: "Allow".into(),
                                        kind: "allow_once".into(),
                                    }],
                                },
                            )
                            .await
                            {
                                break;
                            }
                            pending_permissions.insert(request_id, id);
                        }
                        "error" => {
                            if !sendable(
                                &events,
                                Event::Error {
                                    id,
                                    message: "boom".into(),
                                },
                            )
                            .await
                            {
                                break;
                            }
                        }
                        "die" => {
                            let _ = sendable(
                                &events,
                                Event::Delta {
                                    id,
                                    text: "partial".into(),
                                },
                            )
                            .await;
                            probe.record(format!("exit:{instance}"));
                            return Err(anyhow::anyhow!("agent crashed"));
                        }
                        "spawn-error" if instance == 1 => {
                            probe.record(format!("exit:{instance}"));
                            return Err(anyhow::anyhow!("spawn failed"));
                        }
                        "hold-done" => {
                            held.insert(id, "done");
                        }
                        "hold-error" => {
                            held.insert(id, "error");
                        }
                        "gated" => {
                            if !sendable(
                                &events,
                                Event::Delta {
                                    id: id.clone(),
                                    text: "first".into(),
                                },
                            )
                            .await
                            {
                                return Ok(());
                            }
                            probe.release.notified().await;
                            if !sendable(
                                &events,
                                Event::Delta {
                                    id: id.clone(),
                                    text: "second".into(),
                                },
                            )
                            .await
                            {
                                return Ok(());
                            }
                            if !sendable(&events, Event::Done { id }).await {
                                return Ok(());
                            }
                        }
                        "flood" => {
                            if !sendable(
                                &events,
                                Event::Delta {
                                    id: id.clone(),
                                    text: "start".into(),
                                },
                            )
                            .await
                            {
                                return Ok(());
                            }
                            probe.release.notified().await;
                            for i in 1..=50 {
                                if !sendable(
                                    &events,
                                    Event::Delta {
                                        id: id.clone(),
                                        text: format!("c{i}"),
                                    },
                                )
                                .await
                                {
                                    return Ok(());
                                }
                                tokio::time::sleep(Duration::from_millis(1)).await;
                            }
                            if !sendable(&events, Event::Done { id }).await {
                                return Ok(());
                            }
                        }
                        _ => {
                            if let Some(rest) = text.strip_prefix("echo:") {
                                if !sendable(
                                    &events,
                                    Event::Delta {
                                        id: id.clone(),
                                        text: rest.to_string(),
                                    },
                                )
                                .await
                                {
                                    return Ok(());
                                }
                                if !sendable(&events, Event::Done { id }).await {
                                    return Ok(());
                                }
                            } else if let Some(count) = text.strip_prefix("chunks:") {
                                let count: usize = count.parse().expect("chunk count");
                                for i in 1..=count {
                                    if !sendable(
                                        &events,
                                        Event::Delta {
                                            id: id.clone(),
                                            text: format!("d{i}"),
                                        },
                                    )
                                    .await
                                    {
                                        return Ok(());
                                    }
                                }
                                if !sendable(&events, Event::Done { id }).await {
                                    return Ok(());
                                }
                            } else if let Some(bytes) = text.strip_prefix("big:") {
                                let bytes: usize = bytes.parse().expect("byte count");
                                if !sendable(
                                    &events,
                                    Event::Delta {
                                        id: id.clone(),
                                        text: "x".repeat(bytes),
                                    },
                                )
                                .await
                                {
                                    return Ok(());
                                }
                                if !sendable(&events, Event::Done { id }).await {
                                    return Ok(());
                                }
                            } else {
                                if !sendable(
                                    &events,
                                    Event::Delta {
                                        id: id.clone(),
                                        text: text.clone(),
                                    },
                                )
                                .await
                                {
                                    return Ok(());
                                }
                                if !sendable(&events, Event::Done { id }).await {
                                    return Ok(());
                                }
                            }
                        }
                    }
                }
                Command::Cancel { id } => {
                    probe.record(format!("cancel:{instance}:{id}"));
                    match held.remove(&id) {
                        Some("done") => {
                            let _ = sendable(&events, Event::Done { id }).await;
                        }
                        Some("error") => {
                            let _ = sendable(
                                &events,
                                Event::Error {
                                    id,
                                    message: "cancelled".into(),
                                },
                            )
                            .await;
                        }
                        _ => {}
                    }
                }
                Command::PermissionDecision {
                    request_id,
                    option_id,
                } => {
                    probe.record(format!(
                        "decision:{instance}:{request_id}:{}",
                        option_id.as_deref().unwrap_or("cancel")
                    ));
                    if let Some(run_id) = pending_permissions.remove(&request_id) {
                        let text = if option_id.as_deref() == Some("allow") {
                            "allowed"
                        } else {
                            "denied"
                        };
                        if sendable(
                            &events,
                            Event::Delta {
                                id: run_id.clone(),
                                text: text.into(),
                            },
                        )
                        .await
                        {
                            let _ = sendable(&events, Event::Done { id: run_id }).await;
                        }
                    }
                }
            }
        }
        probe.record(format!("exit:{instance}"));
        Ok(())
    }

    async fn next(receiver: &mut mpsc::Receiver<Value>) -> Value {
        timeout(Duration::from_secs(5), receiver.recv())
            .await
            .expect("timed out waiting for an event")
            .expect("stream closed before the next event")
    }

    async fn drain(receiver: &mut mpsc::Receiver<Value>) -> Vec<Value> {
        let mut values = Vec::new();
        while let Some(value) = timeout(Duration::from_secs(5), receiver.recv())
            .await
            .expect("timed out draining events")
        {
            values.push(value);
        }
        values
    }

    async fn closed(receiver: &mut mpsc::Receiver<Value>) {
        let value = timeout(Duration::from_secs(5), receiver.recv())
            .await
            .expect("timed out waiting for the stream to close");
        assert!(value.is_none(), "expected a closed stream, got {value:?}");
    }

    async fn wait_terminal(sessions: &Sessions, id: &str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            {
                let state = lock(&sessions.inner.state);
                if state.runs.get(id).is_some_and(|run| run.terminal) {
                    return;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "run {id} did not reach a terminal state"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[test]
    fn public_types_are_clone_default_and_send() {
        fn assert_sessions<T: Clone + Default + Send + Sync + 'static>() {}
        fn assert_agent<T: Clone + Send + Sync + 'static>() {}
        assert_sessions::<Sessions>();
        assert_agent::<Agent>();
        let _ = Sessions::default();
    }

    #[tokio::test]
    async fn streams_sequenced_events_and_reuses_session_per_key() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "echo:hello".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![
                json!({"type":"delta","id":"r1","text":"hello","seq":1}),
                json!({"type":"done","id":"r1","seq":2}),
            ]
        );

        // Same (home, conversation, agent) reuses the live session; seq restarts at 1.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r2".into(),
                "chunks:2".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![
                json!({"type":"delta","id":"r2","text":"d1","seq":1}),
                json!({"type":"delta","id":"r2","text":"d2","seq":2}),
                json!({"type":"done","id":"r2","seq":3}),
            ]
        );
        assert_eq!(probe.instances(), 1);
        assert!(
            probe
                .entries()
                .contains(&"prompt:1:r2:chunks:2".to_string())
        );

        // Different conversations and different agent ids get their own sessions.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "other".into(),
                "a".into(),
                agent.clone(),
                "r3".into(),
                "echo:x".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "b".into(),
                agent.clone(),
                "r4".into(),
                "echo:y".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);
        assert_eq!(probe.instances(), 3);
    }

    #[tokio::test]
    async fn busy_session_rejects_while_other_sessions_run() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        let mut held = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let error = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "r2".into(),
                "echo:nope".into(),
            )
            .await
            .expect_err("busy session must reject a second prompt");
        assert!(format!("{error:#}").contains("busy"), "{error:#}");

        // A different agent on the same conversation is independent.
        let mut other = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "b".into(),
                agent.clone(),
                "r3".into(),
                "echo:ok".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut other).await.len(), 2);
        assert_eq!(probe.instances(), 2);

        sessions.cancel("r1").await.unwrap();
        assert_eq!(
            drain(&mut held).await,
            vec![json!({"type":"done","id":"r1","seq":1})]
        );

        // Once cancelled, the original session is idle and reused.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "r4".into(),
                "echo:again".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);
        assert_eq!(probe.instances(), 2);
        assert!(probe.entries().contains(&"cancel:1:r1".to_string()));
    }

    #[tokio::test]
    async fn dropping_subscriber_keeps_run_alive_and_resume_replays() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "gated".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            next(&mut rx).await,
            json!({"type":"delta","id":"r1","text":"first","seq":1})
        );
        drop(rx);
        probe.release.notify_one();
        wait_terminal(&sessions, "r1").await;

        let mut full = sessions.resume("r1", 0).await.unwrap();
        assert_eq!(
            drain(&mut full).await,
            vec![
                json!({"type":"delta","id":"r1","text":"first","seq":1}),
                json!({"type":"delta","id":"r1","text":"second","seq":2}),
                json!({"type":"done","id":"r1","seq":3}),
            ]
        );
        let mut tail = sessions.resume("r1", 1).await.unwrap();
        assert_eq!(
            drain(&mut tail).await,
            vec![
                json!({"type":"delta","id":"r1","text":"second","seq":2}),
                json!({"type":"done","id":"r1","seq":3}),
            ]
        );
        let mut head = sessions.resume("r1", 3).await.unwrap();
        closed(&mut head).await;
        assert!(sessions.resume("r1", 4).await.is_err());
        assert!(sessions.resume("missing", 0).await.is_err());
    }

    #[tokio::test]
    async fn errors_and_cancel_are_terminal_events() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "e1".into(),
                "error".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![json!({"type":"error","id":"e1","message":"boom","seq":1})]
        );

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "e2".into(),
                "hold-error".into(),
            )
            .await
            .unwrap();
        sessions.cancel("e2").await.unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![json!({"type":"error","id":"e2","message":"cancelled","seq":1})]
        );
        assert!(probe.entries().contains(&"cancel:1:e2".to_string()));
        // Cancelling a finished run is a no-op; unknown runs are rejected.
        sessions.cancel("e2").await.unwrap();
        assert!(sessions.cancel("nope").await.is_err());

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "e3".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        sessions.cancel("e3").await.unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![json!({"type":"done","id":"e3","seq":1})]
        );

        // Replaying a failed run yields the error event and then closes.
        let mut replay = sessions.resume("e1", 0).await.unwrap();
        assert_eq!(
            drain(&mut replay).await,
            vec![json!({"type":"error","id":"e1","message":"boom","seq":1})]
        );
    }

    #[tokio::test]
    async fn replay_buffer_is_bounded_and_reports_gaps() {
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                replay_events: 4,
                ..Config::default()
            },
        );
        let agent = test_agent();

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "chunks:10".into(),
            )
            .await
            .unwrap();
        let live = drain(&mut rx).await;
        assert_eq!(live.len(), 11);
        assert_eq!(live[10], json!({"type":"done","id":"r1","seq":11}));

        // Only the last four events remain: seq 8..=11.
        for after in [0, 3, 6] {
            let error = sessions
                .resume("r1", after)
                .await
                .err()
                .unwrap_or_else(|| panic!("resume after {after} must report evicted events"));
            let message = format!("{error:#}");
            assert!(message.contains("no longer retained"), "{message}");
            assert!(message.contains("oldest retained seq 8"), "{message}");
        }
        let mut ok = sessions.resume("r1", 7).await.unwrap();
        let events = drain(&mut ok).await;
        assert_eq!(
            events
                .iter()
                .map(|event| event["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![8, 9, 10, 11]
        );
        assert_eq!(events[3], json!({"type":"done","id":"r1","seq":11}));

        let duplicate = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "echo:x".into(),
            )
            .await
            .expect_err("duplicate run id must be rejected");
        assert!(format!("{duplicate:#}").contains("already exists"));
    }

    #[tokio::test]
    async fn replay_byte_budget_evicts_and_reports_gaps() {
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                replay_events: 100,
                replay_bytes: 200,
                ..Config::default()
            },
        );
        let agent = test_agent();

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "b1".into(),
                "big:100".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);

        // Delta seq 1 (~166 bytes) was evicted; done seq 2 (~66 bytes) remains.
        let error = sessions.resume("b1", 0).await.expect_err("gap expected");
        assert!(format!("{error:#}").contains("no longer retained"));
        let mut tail = sessions.resume("b1", 1).await.unwrap();
        assert_eq!(
            drain(&mut tail).await,
            vec![json!({"type":"done","id":"b1","seq":2})]
        );
    }

    #[tokio::test]
    async fn slow_subscriber_is_disconnected_without_stalling_others() {
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                replay_events: 4,
                subscriber_margin: 2,
                ..Config::default()
            },
        );
        let agent = test_agent();

        let mut slow = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "f1".into(),
                "flood".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            next(&mut slow).await,
            json!({"type":"delta","id":"f1","text":"start","seq":1})
        );

        // A fast subscriber attaches before the flood starts.
        let mut fast = sessions.resume("f1", 1).await.unwrap();
        let collector = tokio::spawn(async move {
            let mut values = Vec::new();
            while let Some(value) = fast.recv().await {
                values.push(value);
            }
            values
        });

        probe.release.notify_one();
        wait_terminal(&sessions, "f1").await;

        let fast_events = timeout(Duration::from_secs(5), collector)
            .await
            .expect("fast collector timed out")
            .unwrap();
        assert_eq!(fast_events.len(), 51);
        assert_eq!(
            fast_events
                .iter()
                .map(|event| event["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            (2..=52).collect::<Vec<_>>()
        );
        assert_eq!(fast_events[50], json!({"type":"done","id":"f1","seq":52}));

        // The slow subscriber was cut off after its queue filled (seq 2..=7)
        // without any terminal event, and did not stall the producer.
        let slow_events = drain(&mut slow).await;
        assert_eq!(
            slow_events
                .iter()
                .map(|event| event["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![2, 3, 4, 5, 6, 7]
        );
        assert!(slow_events.iter().all(|event| event["type"] != "done"));
        // It cannot silently skip the events it missed.
        assert!(sessions.resume("f1", 7).await.is_err());
        assert!(sessions.resume("f1", 47).await.is_err());
        // Catching up inside the retained window works.
        let mut caught_up = sessions.resume("f1", 48).await.unwrap();
        let tail = drain(&mut caught_up).await;
        assert_eq!(
            tail.iter()
                .map(|event| event["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![49, 50, 51, 52]
        );
        assert_eq!(tail[3], json!({"type":"done","id":"f1","seq":52}));
    }

    #[tokio::test]
    async fn runner_failures_become_error_events_and_sessions_recover() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        // The runner fails while starting; the accepted run still gets an event.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "spawn-error".into(),
            )
            .await
            .unwrap();
        let events = drain(&mut rx).await;
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].as_object().unwrap().len(),
            4,
            "error events carry type, id, message and seq"
        );
        assert_eq!(events[0]["type"], "error");
        assert_eq!(events[0]["id"], "r1");
        assert_eq!(events[0]["seq"], 1);
        assert!(
            events[0]["message"]
                .as_str()
                .unwrap()
                .contains("spawn failed")
        );

        // The next prompt gets a fresh session.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r2".into(),
                "echo:recovered".into(),
            )
            .await
            .unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![
                json!({"type":"delta","id":"r2","text":"recovered","seq":1}),
                json!({"type":"done","id":"r2","seq":2}),
            ]
        );
        assert_eq!(probe.instances(), 2);

        // A runner dying mid-run keeps the partial output, then emits an error.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r3".into(),
                "die".into(),
            )
            .await
            .unwrap();
        let events = drain(&mut rx).await;
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[0],
            json!({"type":"delta","id":"r3","text":"partial","seq":1})
        );
        assert_eq!(events[1]["type"], "error");
        assert_eq!(events[1]["id"], "r3");
        assert_eq!(events[1]["seq"], 2);
        assert!(
            events[1]["message"]
                .as_str()
                .unwrap()
                .contains("agent crashed")
        );

        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r4".into(),
                "echo:ok".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);
        assert_eq!(probe.instances(), 3);
    }

    #[tokio::test]
    async fn limits_bound_sessions_runs_and_subscribers() {
        let agent = test_agent();

        // Session cap: idle sessions are evicted for new keys; busy ones block.
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                max_sessions: 2,
                ..Config::default()
            },
        );
        let mut h1 = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let mut h2 = sessions
            .prompt(
                "h".into(),
                "c2".into(),
                "a".into(),
                agent.clone(),
                "r2".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let error = sessions
            .prompt(
                "h".into(),
                "c3".into(),
                "a".into(),
                agent.clone(),
                "r3".into(),
                "echo:no".into(),
            )
            .await
            .expect_err("all sessions are busy");
        assert!(format!("{error:#}").contains("too many active sessions"));

        sessions.cancel("r1").await.unwrap();
        assert_eq!(
            drain(&mut h1).await,
            vec![json!({"type":"done","id":"r1","seq":1})]
        );
        // c1 is idle now, so c3 evicts it.
        let mut r3 = sessions
            .prompt(
                "h".into(),
                "c3".into(),
                "a".into(),
                agent.clone(),
                "r3".into(),
                "echo:ok".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut r3).await.len(), 2);
        // c3 is idle now, so c1 evicts it; the busy c2 session is untouched.
        let mut r4 = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "r4".into(),
                "echo:back".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut r4).await.len(), 2);
        sessions.cancel("r2").await.unwrap();
        assert_eq!(
            drain(&mut h2).await,
            vec![json!({"type":"done","id":"r2","seq":1})]
        );
        assert_eq!(probe.instances(), 4);

        // Run cap: finished runs are evicted, live runs are never dropped.
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                max_runs: 2,
                ..Config::default()
            },
        );
        for (id, text) in [("r1", "echo:1"), ("r2", "echo:2")] {
            let mut rx = sessions
                .prompt(
                    "h".into(),
                    "c".into(),
                    "a".into(),
                    agent.clone(),
                    id.into(),
                    text.into(),
                )
                .await
                .unwrap();
            assert_eq!(drain(&mut rx).await.len(), 2);
        }
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r3".into(),
                "echo:3".into(),
            )
            .await
            .unwrap();
        assert_eq!(drain(&mut rx).await.len(), 2);
        assert!(sessions.resume("r1", 0).await.is_err());
        for id in ["r2", "r3"] {
            let mut replay = sessions.resume(id, 0).await.unwrap();
            assert_eq!(drain(&mut replay).await.len(), 2);
        }

        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                max_runs: 2,
                ..Config::default()
            },
        );
        let _hold1 = sessions
            .prompt(
                "h".into(),
                "c1".into(),
                "a".into(),
                agent.clone(),
                "x1".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let _hold2 = sessions
            .prompt(
                "h".into(),
                "c2".into(),
                "a".into(),
                agent.clone(),
                "x2".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let error = sessions
            .prompt(
                "h".into(),
                "c3".into(),
                "a".into(),
                agent.clone(),
                "x3".into(),
                "echo:no".into(),
            )
            .await
            .expect_err("run cap reached");
        assert!(format!("{error:#}").contains("too many runs"));

        // Subscribers: the prompt's own subscription counts for active runs,
        // terminal runs keep no slots.
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                max_subscribers: 1,
                ..Config::default()
            },
        );
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "s1".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let error = sessions
            .resume("s1", 0)
            .await
            .expect_err("subscriber cap reached");
        assert!(format!("{error:#}").contains("too many subscribers"));
        sessions.cancel("s1").await.unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![json!({"type":"done","id":"s1","seq":1})]
        );
        let mut replay = sessions.resume("s1", 0).await.unwrap();
        assert_eq!(
            drain(&mut replay).await,
            vec![json!({"type":"done","id":"s1","seq":1})]
        );
    }

    #[tokio::test]
    async fn structured_events_are_sequenced_replayed_and_permission_decisions_route() {
        let probe = Probe::default();
        let sessions = sessions_with(&probe, Config::default());
        let agent = test_agent();

        let mut rx = sessions
            .prompt_with_permission(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "structured".into(),
                PermissionMode::FullAccess,
            )
            .await
            .unwrap();
        let tool = json!({
            "type":"tool",
            "id":"r1",
            "seq":1,
            "callId":"call-1",
            "title":"Run",
            "kind":"execute",
            "status":"pending",
            "details":"echo hi"
        });
        let plan = json!({
            "type":"plan",
            "id":"r1",
            "seq":2,
            "entries":[{"content":"step","priority":"high","status":"pending"}]
        });
        let permission = json!({
            "type":"permission",
            "id":"r1",
            "seq":3,
            "requestId":"r1:perm-1",
            "title":"Ask",
            "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]
        });
        assert_eq!(next(&mut rx).await, tool);
        assert_eq!(next(&mut rx).await, plan);
        assert_eq!(next(&mut rx).await, permission);

        // The permission decision routes to the run's session and is accepted once.
        sessions
            .permission_decision("r1", "r1:perm-1", Some("allow".into()))
            .await
            .unwrap();
        assert!(
            sessions
                .permission_decision("r1", "r1:perm-1", Some("allow".into()))
                .await
                .is_err(),
            "a request can only be answered once"
        );
        assert!(
            sessions
                .permission_decision("r1", "missing", None)
                .await
                .is_err()
        );
        let delta = json!({"type":"delta","id":"r1","text":"allowed","seq":4});
        let done = json!({"type":"done","id":"r1","seq":5});
        assert_eq!(next(&mut rx).await, delta);
        assert_eq!(next(&mut rx).await, done);
        closed(&mut rx).await;
        assert!(
            sessions
                .permission_decision("r1", "r1:perm-1", None)
                .await
                .is_err(),
            "pending requests clear when the run finishes"
        );

        // All new event types are retained and resume replays from any cursor.
        let mut replay = sessions.resume("r1", 2).await.unwrap();
        assert_eq!(
            drain(&mut replay).await,
            vec![permission, delta, done.clone()]
        );
        let mut full = sessions.resume("r1", 0).await.unwrap();
        assert_eq!(drain(&mut full).await.len(), 5);
        assert!(
            probe
                .entries()
                .contains(&"mode:1:r1:FullAccess".to_string())
        );

        // A caller may pass a transport frame id instead of the run id; the
        // unique pending request still routes to the right run.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r2".into(),
                "structured".into(),
            )
            .await
            .unwrap();
        assert_eq!(next(&mut rx).await["type"], "tool");
        assert_eq!(next(&mut rx).await["type"], "plan");
        assert_eq!(next(&mut rx).await["type"], "permission");
        assert!(probe.entries().contains(&"mode:1:r2:Ask".to_string()));
        sessions
            .permission_decision("frame-xyz", "r2:perm-1", None)
            .await
            .unwrap();
        assert_eq!(
            next(&mut rx).await,
            json!({"type":"delta","id":"r2","text":"denied","seq":4})
        );
        assert_eq!(
            next(&mut rx).await,
            json!({"type":"done","id":"r2","seq":5})
        );
        closed(&mut rx).await;
        assert!(
            probe
                .entries()
                .contains(&"decision:1:r2:perm-1:cancel".to_string())
        );
        assert_eq!(probe.instances(), 1, "the same session is reused");
    }

    #[tokio::test]
    async fn input_validation_rejects_bad_requests() {
        let probe = Probe::default();
        let sessions = sessions_with(
            &probe,
            Config {
                max_prompt_bytes: 16,
                ..Config::default()
            },
        );
        let agent = test_agent();

        let reject =
            |home: &str, conversation: &str, agent_id: &str, id: &str, text: &str, cfg: Agent| {
                let sessions = sessions.clone();
                let (home, conversation, agent_id, id, text) = (
                    home.to_string(),
                    conversation.to_string(),
                    agent_id.to_string(),
                    id.to_string(),
                    text.to_string(),
                );
                async move {
                    sessions
                        .prompt(home, conversation, agent_id, cfg, id, text)
                        .await
                        .is_err()
                }
            };

        assert!(reject("", "c", "a", "r", "hi", agent.clone()).await);
        assert!(reject("h", "", "a", "r", "hi", agent.clone()).await);
        assert!(reject("h", "c", "", "r", "hi", agent.clone()).await);
        assert!(reject("h", "c", "a", "", "hi", agent.clone()).await);
        assert!(reject("h", "c", "a", "r", "", agent.clone()).await);
        assert!(reject("h", "c", "a", "r", &"x".repeat(17), agent.clone()).await);
        let no_executable = Agent {
            executable: PathBuf::new(),
            ..agent.clone()
        };
        assert!(reject("h", "c", "a", "r", "hi", no_executable).await);
        let no_cwd = Agent {
            cwd: PathBuf::new(),
            ..agent.clone()
        };
        assert!(reject("h", "c", "a", "r", "hi", no_cwd).await);
        assert_eq!(
            probe.instances(),
            0,
            "rejected prompts never spawn an agent"
        );

        // A live session refuses a different agent configuration for its key.
        let mut rx = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                agent.clone(),
                "r1".into(),
                "hold-done".into(),
            )
            .await
            .unwrap();
        let changed = Agent {
            args: vec!["--other".into()],
            ..agent.clone()
        };
        let error = sessions
            .prompt(
                "h".into(),
                "c".into(),
                "a".into(),
                changed,
                "r2".into(),
                "echo:x".into(),
            )
            .await
            .expect_err("agent mismatch must be rejected");
        assert!(format!("{error:#}").contains("configuration"));
        sessions.cancel("r1").await.unwrap();
        assert_eq!(
            drain(&mut rx).await,
            vec![json!({"type":"done","id":"r1","seq":1})]
        );
        assert_eq!(probe.instances(), 1);
    }
}
