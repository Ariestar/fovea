//! Run state: retained runs, replay buffers, pending permissions, and the
//! shared state behind the mutex.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;

use fovea_acp::{Command, Event};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use super::actor::Runner;
use super::events;
use super::{Agent, Config, SessionSink, lock};

/// Per-record bookkeeping allowance used for the replay byte budget.
const REPLAY_EVENT_OVERHEAD_BYTES: usize = 24;

pub(super) struct Inner {
    pub(super) runner: Runner,
    pub(super) state: Mutex<State>,
    pub(super) session_sink: Option<SessionSink>,
}

impl Inner {
    pub(super) fn fail_run(&self, id: &str, message: &str) {
        let mut state = lock(&self.state);
        state.fail_run(id, message.to_string());
    }

    /// Removes the session entry if it is still the current one for `key`
    /// and fails the run that was active on it.
    pub(super) fn session_ended(&self, session_id: u64, key: &SessionKey, message: String) {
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

pub(super) struct State {
    pub(super) config: Config,
    pub(super) sessions: HashMap<SessionKey, SessionEntry>,
    pub(super) runs: HashMap<String, Run>,
    pub(super) finished: VecDeque<String>,
    next_session_id: u64,
    next_touch: u64,
}

pub(super) struct SessionEntry {
    pub(super) session_id: u64,
    pub(super) agent: Agent,
    pub(super) commands: mpsc::Sender<Command>,
    pub(super) active_run: Option<String>,
    pub(super) last_used: u64,
    pub(super) abort: AbortHandle,
}

pub(super) struct Run {
    pub(super) key: SessionKey,
    pub(super) session_id: u64,
    pub(super) next_seq: u64,
    pub(super) records: VecDeque<Record>,
    pub(super) bytes: usize,
    pub(super) subscribers: Vec<mpsc::Sender<Value>>,
    pub(super) terminal: bool,
    pub(super) pending_permissions: HashSet<String>,
}

pub(super) struct Record {
    pub(super) seq: u64,
    size: usize,
    pub(super) value: Value,
}

impl State {
    pub(super) fn new(config: Config) -> Self {
        Self {
            config,
            sessions: HashMap::new(),
            runs: HashMap::new(),
            finished: VecDeque::new(),
            next_session_id: 1,
            next_touch: 1,
        }
    }

    pub(super) fn next_session_id(&mut self) -> u64 {
        let id = self.next_session_id;
        self.next_session_id += 1;
        id
    }

    pub(super) fn next_touch(&mut self) -> u64 {
        let touch = self.next_touch;
        self.next_touch += 1;
        touch
    }

    pub(super) fn oldest_seq(run: &Run) -> u64 {
        run.records
            .front()
            .map_or(run.next_seq, |record| record.seq)
    }

    /// Append one event to run `id`, keeping the replay buffer inside its
    /// event and byte budgets and pushing a copy to every live subscriber.
    /// A subscriber whose queue is full is removed (closing its stream) so a
    /// slow reader can never stall the session. Returns whether the run
    /// accepted the event.
    pub(super) fn append(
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

    pub(super) fn append_event(&mut self, session_id: u64, event: Event) {
        let id = events::id(&event).to_owned();
        let terminal = events::is_terminal(&event);
        let permission_request_id = events::permission_request_id(&event).map(str::to_owned);
        let appended = self.append(session_id, &id, terminal, move |seq| {
            events::encode(event, seq)
        });
        if appended
            && let Some(request_id) = permission_request_id
            && let Some(run) = self.runs.get_mut(&id)
        {
            run.pending_permissions.insert(request_id);
        }
    }

    pub(super) fn fail_run(&mut self, id: &str, message: String) {
        let Some(run) = self.runs.get(id) else {
            return;
        };
        if run.terminal {
            return;
        }
        let session_id = run.session_id;
        self.append_event(
            session_id,
            Event::Error {
                id: id.to_owned(),
                message,
            },
        );
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct SessionKey {
    pub(super) home: String,
    pub(super) conversation: String,
    pub(super) agent: String,
    pub(super) cwd: std::path::PathBuf,
}
