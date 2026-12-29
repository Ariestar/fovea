//! Request dispatch: RPC routing, prompt persistence, and response streaming.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, Result, ensure};
use fovea_store::{MessageRole, Store};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::spawn_blocking};

use crate::config::Profile;
use crate::prompt::agent_prompt_text;
use crate::sessions::{Agent, Sessions, events};
use crate::terminal::Terminals;
use crate::workspace;
use fovead::wire::{Request, error};

pub(crate) struct State {
    pub(crate) store: Store,
    pub(crate) scheduler: fovea_scheduler::Scheduler,
}

pub(crate) type Db = Arc<Mutex<State>>;

/// Runs one blocking store/scheduler operation off the async runtime.
///
/// A panic in an earlier operation cannot poison the daemon forever: the lock
/// is recovered and later requests keep working.
async fn database<T: Send + 'static>(
    db: &Db,
    operation: impl FnOnce(&mut State) -> Result<T> + Send + 'static,
) -> Result<T> {
    let db = db.clone();
    spawn_blocking(move || {
        let mut state = db.lock().unwrap_or_else(PoisonError::into_inner);
        operation(&mut state)
    })
    .await?
}

pub(crate) async fn dispatch(
    db: &Db,
    sessions: &Sessions,
    terminals: &Terminals,
    agents: &BTreeMap<String, Profile>,
    request: Request,
    reply: &mpsc::Sender<Value>,
) -> Result<()> {
    match request {
        Request::Rpc { id, method, params } => {
            let value = if method == "agents.list" {
                Value::Array(
                    agents
                        .iter()
                        .filter(|(_, p)| params.get("homeId").is_none_or(|h| h == &p.home_id))
                        .map(|(id, p)| {
                            let workspace_name = p
                                .cwd
                                .file_name()
                                .and_then(|name| name.to_str())
                                .unwrap_or("workspace");
                            json!({
                                "id": id,
                                "name": p.name,
                                "homeId": p.home_id,
                                "model": p.model,
                                "permissionMode": p.permission_mode.as_str(),
                                "workspace": {
                                    "name": workspace_name,
                                    "path": p.cwd.to_string_lossy()
                                }
                            })
                        })
                        .collect(),
                )
            } else if method == "terminal.start" {
                let profile = workspace::profile_for(agents, &params)?;
                let registry = terminals.clone();
                let output = reply.clone();
                let (value, generation) = tokio::task::spawn_blocking(move || {
                    crate::terminal::start(&registry, &profile, params, output)
                })
                .await??;
                let id = value["id"].as_str().unwrap_or_default().to_owned();
                let watcher = terminals.clone();
                let guard = reply.clone();
                tokio::spawn(async move {
                    guard.closed().await;
                    watcher.close(&id, Some(generation));
                });
                value
            } else if method.starts_with("terminal.") {
                let profile = workspace::profile_for(agents, &params)?;
                let method_name = method.clone();
                let registry = terminals.clone();
                tokio::task::spawn_blocking(move || registry.call(&profile, &method_name, params))
                    .await??
            } else if method.starts_with("workspace.") || method.starts_with("git.") {
                let profile = workspace::profile_for(agents, &params)?;
                let method_name = method.clone();
                tokio::task::spawn_blocking(move || workspace::call(&profile, &method_name, params))
                    .await??
            } else {
                database(db, move |state| {
                    // Worker result, condition and approval methods are never client RPCs.
                    if matches!(
                        method.as_str(),
                        "instructions.create"
                            | "instructions.update"
                            | "instructions.get"
                            | "instructions.list"
                            | "instructions.cancel"
                            | "attention.list"
                    ) {
                        let mut params = params;
                        let home = params
                            .as_object_mut()
                            .and_then(|p| p.remove("homeId"))
                            .context("missing homeId")?;
                        let home = home.as_str().context("invalid homeId")?;
                        state.store.get_home(home)?;
                        return state.scheduler.rpc(home, &method, params);
                    }
                    fovead::rpc::call(&mut state.store, &method, params)
                })
                .await?
            };
            let frame = json!({"type":"result","id":id,"value":value});
            deliver(reply, frame);
        }
        Request::Cancel { id } => sessions.cancel(&id).await?,
        Request::PermissionDecision {
            id,
            request_id,
            option_id,
        } => {
            sessions
                .permission_decision(&id, &request_id, option_id)
                .await?
        }
        Request::Resume { id, after } => {
            let mut events = sessions.resume(&id, after).await?;
            let reply = reply.clone();
            tokio::spawn(async move {
                while let Some(event) = events.recv().await {
                    if reply.send(event).await.is_err() {
                        break;
                    }
                }
            });
        }
        Request::Prompt {
            id,
            home_id,
            conversation_id,
            agent_id,
            text,
            permission_mode,
        } => {
            ensure!(!text.trim().is_empty(), "empty prompt");
            let profile = agents
                .get(&agent_id)
                .filter(|p| p.home_id == home_id)
                .context("agent not configured for this Home")?;
            let permission_mode = permission_mode.unwrap_or(profile.permission_mode);
            let agent = Agent {
                executable: profile.executable.clone(),
                args: profile.args.clone(),
                cwd: profile.cwd.clone(),
            };
            // Store the user's original text, but send the agent any selected
            // context from the parent conversation as a one-shot prefix.
            let (h, c, t) = (home_id.clone(), conversation_id.clone(), text.clone());
            let agent_text = database(db, move |s| {
                let line = s.store.get_line(&h, &c)?;
                agent_prompt_text(&s.store, &h, &line, &t)
            })
            .await?;
            let mut events = sessions
                .prompt_with_permission(
                    home_id.clone(),
                    conversation_id.clone(),
                    agent_id,
                    agent,
                    id.clone(),
                    agent_text,
                    permission_mode,
                )
                .await?;
            // Persist the user message only after the session accepted the
            // prompt, so a rejected prompt (busy, duplicate id, limits) never
            // leaves a phantom message in the conversation.
            let (h, c, t) = (home_id.clone(), conversation_id.clone(), text);
            if let Err(error) = database(db, move |s| {
                s.store.add_message(&h, &c, MessageRole::User, &t)?;
                Ok(())
            })
            .await
            {
                let _ = sessions.cancel(&id).await;
                return Err(error);
            }
            let (db, reply, sessions) = (db.clone(), reply.clone(), sessions.clone());
            tokio::spawn(async move {
                let mut output = String::new();
                let mut seq = 0;
                let mut forwarding = true;
                loop {
                    let Some(event) = events.recv().await else {
                        // A bounded subscription can close under load. Never persist a partial reply as complete.
                        match sessions.resume(&id, seq).await {
                            Ok(next) => {
                                events = next;
                                continue;
                            }
                            Err(e) => {
                                eprintln!("Failed to recover response: {e:#}");
                                if forwarding {
                                    let _ =
                                        reply.send(error(&id, "response stream interrupted")).await;
                                }
                                return;
                            }
                        }
                    };
                    let Some(event_seq) = events::seq(&event) else {
                        eprintln!("Session emitted an event without a sequence number");
                        if forwarding {
                            let _ = reply.send(error(&id, "response stream interrupted")).await;
                        }
                        return;
                    };
                    seq = event_seq;
                    let terminal = events::is_terminal_frame(&event);
                    if let Some(chunk) = events::delta_text(&event) {
                        output.push_str(chunk);
                    }
                    if events::is_done_frame(&event) && !output.is_empty() {
                        let text = std::mem::take(&mut output);
                        let (h, c) = (home_id.clone(), conversation_id.clone());
                        if let Err(e) = database(&db, move |s| {
                            s.store.add_message(&h, &c, MessageRole::Assistant, &text)?;
                            Ok(())
                        })
                        .await
                        {
                            eprintln!("Failed to persist assistant reply: {e:#}");
                            if forwarding {
                                let _ = reply.send(error(&id, "failed to persist response")).await;
                            }
                            return;
                        }
                    }
                    if forwarding {
                        match reply.try_send(event) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Closed(_)) => forwarding = false,
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                forwarding = false;
                                let (tx, run) = (reply.clone(), id.clone());
                                tokio::spawn(async move {
                                    let _ = tx
                                        .send(error(
                                            &run,
                                            "subscriber fell behind; resume from last sequence",
                                        ))
                                        .await;
                                });
                            }
                        }
                    }
                    if terminal {
                        return;
                    }
                }
            });
        }
    }
    Ok(())
}

/// Sends a control frame without blocking the shared request loop.
///
/// The per-connection reply queue is bounded and can be full while a run is
/// streaming to a slow socket; dropping a result or error there would leave a
/// client waiting forever, so backpressure falls back to a task that awaits
/// queue space (and ends when the connection closes).
pub(crate) fn deliver(reply: &mpsc::Sender<Value>, frame: Value) {
    match reply.try_send(frame) {
        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
        Err(mpsc::error::TrySendError::Full(frame)) => {
            let reply = reply.clone();
            tokio::spawn(async move {
                let _ = reply.send(frame).await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::timeout;

    fn test_db(dir: &std::path::Path) -> Db {
        let store = Store::open(dir.join("data")).unwrap();
        let scheduler = fovea_scheduler::Scheduler::open(dir.join("scheduler.db")).unwrap();
        Arc::new(Mutex::new(State { store, scheduler }))
    }

    #[tokio::test]
    async fn poisoned_store_lock_recovers_for_later_requests() {
        let dir = tempfile::tempdir().unwrap();
        let db = test_db(dir.path());
        let poisoned = db.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoned.lock().unwrap();
            panic!("simulated panic while holding the database lock");
        })
        .join();
        assert!(db.is_poisoned());

        let home = database(&db, |state| Ok(state.store.default_home()?))
            .await
            .unwrap();
        assert_eq!(
            home.id,
            db.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .store
                .default_home()
                .unwrap()
                .id
        );
    }

    #[tokio::test]
    async fn rpc_result_is_delivered_even_when_reply_queue_is_full() {
        let dir = tempfile::tempdir().unwrap();
        let db = test_db(dir.path());
        let sessions = Sessions::default();
        let agents = BTreeMap::new();
        let (reply, mut receiver) = mpsc::channel(1);
        reply.try_send(json!({"type":"filler"})).unwrap();

        dispatch(
            &db,
            &sessions,
            &Terminals::default(),
            &agents,
            Request::Rpc {
                id: "r1".into(),
                method: "homes.list".into(),
                params: json!({}),
            },
            &reply,
        )
        .await
        .unwrap();

        assert_eq!(receiver.recv().await.unwrap(), json!({"type":"filler"}));
        let result = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["type"], "result");
        assert_eq!(result["id"], "r1");
        assert!(
            !result["value"].as_array().unwrap().is_empty(),
            "homes.list must return the default home"
        );
    }
}
