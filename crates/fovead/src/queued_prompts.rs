//! Durable daemon-owned prompt queue. Clients enqueue and inspect; the daemon
//! starts prompts when their conversation is idle and persists frozen targets.

use std::sync::PoisonError;

use anyhow::{Context, Result, bail, ensure};
use fovea_store::{QueuedPromptRequest, Store};
use fovead::wire::{PromptConfig, Request};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::JoinHandle, time::Duration};

use crate::dispatch::{Db, Origin, dispatch};
use crate::sessions::Sessions;
use crate::terminal::Terminals;

#[derive(Clone)]
pub(crate) struct QueuedPrompts {
    db: Db,
    sessions: Sessions,
    terminals: Terminals,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PauseParams {
    workspace_id: String,
    id: String,
    reason: String,
}

fn with_store<T>(db: &Db, action: impl FnOnce(&Store) -> Result<T>) -> Result<T> {
    let state = db.lock().unwrap_or_else(PoisonError::into_inner);
    action(&state.store)
}

fn list_value(workspace_id: &str, record: &fovea_store::QueuedPromptRecord) -> Result<Value> {
    let request: QueuedPromptRequest =
        serde_json::from_str(&record.request_json).context("invalid stored queued prompt")?;
    Ok(json!({
        "id": request.id,
        "workspaceId": workspace_id,
        "conversationId": request.conversation_id,
        "agentId": request.agent_id,
        "text": request.text,
        "model": request.model,
        "config": request.config,
        "mode": request.mode,
        "workspaceGeneration": request.workspace_generation,
        "paused": record.status == "paused",
        "running": record.status == "running",
        "reason": record.reason,
    }))
}

/// Mutable queue RPC surface. Execution authority and grants remain elsewhere.
pub(crate) async fn rpc(
    db: &Db,
    sessions: &Sessions,
    method: &str,
    params: Value,
) -> Result<Value> {
    match method {
        "queue.enqueue" => {
            let request: QueuedPromptRequest =
                serde_json::from_value(params).context("invalid queue.enqueue params")?;
            validate_request_fields(&request)?;
            let home = request.workspace_id.clone();
            let id = request.id.clone();
            with_store(db, move |store| {
                store.get_home(&request.workspace_id)?;
                store.get_agent(&request.workspace_id, &request.agent_id)?;
                store.enqueue_queued_prompt(&request.workspace_id, &request)?;
                Ok(json!({ "id": id }))
            })
            .with_context(|| format!("enqueueing prompt for home '{home}'"))
        }
        "queue.list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct ListParams {
                workspace_id: String,
                #[serde(default)]
                conversation_id: Option<String>,
            }
            let params: ListParams =
                serde_json::from_value(params).context("invalid queue.list params")?;
            with_store(db, move |store| {
                store.get_home(&params.workspace_id)?;
                store.reconcile_queue(&params.workspace_id)?;
                let mut items = Vec::new();
                for record in store.list_queued_prompts(&params.workspace_id)? {
                    if params
                        .conversation_id
                        .as_deref()
                        .is_some_and(|id| id != record.line_id)
                    {
                        continue;
                    }
                    items.push(list_value(&params.workspace_id, &record)?);
                }
                Ok(json!({ "items": items }))
            })
        }
        "queue.remove" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct RemoveParams {
                workspace_id: String,
                id: String,
            }
            let params: RemoveParams =
                serde_json::from_value(params).context("invalid queue.remove params")?;
            let record = with_store(db, |store| {
                Ok(store.queued_prompt(&params.workspace_id, &params.id)?)
            })?
            .context("queued prompt not found")?;
            if record.status == "running"
                && sessions
                    .active_runs(&params.workspace_id, Some(&record.line_id))
                    .iter()
                    .any(|run| run.id == params.id)
            {
                sessions.cancel(&params.id).await?;
            }
            with_store(db, move |store| {
                store.delete_queued_prompt(&params.workspace_id, &params.id)?;
                Ok(json!({ "removed": true }))
            })
        }
        "queue.resume" => {
            let request: QueuedPromptRequest =
                serde_json::from_value(params).context("invalid queue.resume params")?;
            validate_request_fields(&request)?;
            with_store(db, move |store| {
                let row = store
                    .queued_prompt(&request.workspace_id, &request.id)?
                    .context("queued prompt not found")?;
                ensure!(
                    row.status == "paused" && row.line_id == request.conversation_id,
                    "invalid resume target"
                );
                store.clear_horizon(&request.workspace_id)?;
                let saved = store.refreeze_queued_prompt(&request.workspace_id, &request)?;
                list_value(&request.workspace_id, &saved)
            })
        }
        "queue.pause" => {
            let params: PauseParams =
                serde_json::from_value(params).context("invalid queue.pause params")?;
            with_store(db, move |store| {
                store.pause_queued_prompt(&params.workspace_id, &params.id, &params.reason)?;
                Ok(json!({ "paused": true }))
            })
        }
        other => bail!("unknown queue method '{other}'"),
    }
}

fn validate_request_fields(request: &QueuedPromptRequest) -> Result<()> {
    ensure!(
        !request.id.is_empty()
            && request.id.len() <= 128
            && request
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "invalid queued prompt id"
    );
    ensure!(
        !request.workspace_id.is_empty() && !request.conversation_id.is_empty(),
        "missing queue target"
    );
    ensure!(!request.agent_id.is_empty(), "missing queue agent");
    ensure!(!request.text.trim().is_empty(), "empty queued prompt");
    ensure!(
        request.text.len() <= 1024 * 1024,
        "queued prompt exceeds the prompt budget"
    );
    ensure!(request.config.len() <= 16, "too many config values");
    if let Some(mode) = &request.mode {
        ensure!(!mode.is_empty() && mode.len() <= 128, "invalid queued mode");
    }
    for item in &request.config {
        ensure!(
            !item.id.is_empty()
                && item.id.len() <= 128
                && !item.value.is_empty()
                && item.value.len() <= 256,
            "invalid queued config value"
        );
    }
    Ok(())
}

impl QueuedPrompts {
    pub(crate) fn new(db: Db, sessions: Sessions, terminals: Terminals) -> Self {
        Self {
            db,
            sessions,
            terminals,
        }
    }

    /// Recovers interrupted daemon-owned jobs without automatically replaying
    /// side effects, then polls idle conversations for queued work.
    pub(crate) fn spawn(self) -> JoinHandle<()> {
        tokio::spawn(async move {
            let homes = {
                let state = self.db.lock().unwrap_or_else(PoisonError::into_inner);
                state
                    .store
                    .list_homes()
                    .into_iter()
                    .map(|home| home.id)
                    .collect::<Vec<_>>()
            };
            for home in homes {
                if let Err(error) = with_store(&self.db, |store| {
                    Ok(store.pause_running_queued_prompts(&home)?)
                }) {
                    eprintln!("Failed to recover queued prompts for Home '{home}': {error:#}");
                }
            }
            let mut ticker = tokio::time::interval(Duration::from_millis(150));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                if let Err(error) = self.tick().await {
                    eprintln!("Queued prompt dispatcher failed: {error:#}");
                }
            }
        })
    }

    async fn tick(&self) -> Result<()> {
        let homes = with_store(&self.db, |store| {
            Ok(store
                .list_homes()
                .into_iter()
                .map(|home| home.id)
                .collect::<Vec<_>>())
        })?;
        for home in homes {
            let records = with_store(&self.db, |store| {
                let records = store.list_queued_prompts(&home)?;
                if records.iter().any(|row| row.status == "queued")
                    && store.get_horizon(&home)?.is_some_and(|h| h.is_wrapped())
                {
                    store.reconcile_queue(&home)?;
                    return Ok(Vec::new());
                }
                Ok(records)
            })?;
            for record in records
                .into_iter()
                .filter(|record| record.status == "queued")
            {
                if !self
                    .sessions
                    .active_runs(&home, Some(&record.line_id))
                    .is_empty()
                {
                    continue;
                }
                let claimed = with_store(&self.db, |store| {
                    self.preflight_and_claim(store, &home, &record)
                });
                match claimed {
                    Ok(Some(request)) => {
                        let service = self.clone();
                        let target_home = home.clone();
                        let target_id = record.id.clone();
                        tokio::spawn(async move {
                            if let Err(error) = service.run_claimed(target_home, request).await {
                                eprintln!(
                                    "Queued prompt '{target_id}' failed to settle: {error:#}"
                                );
                            }
                        });
                    }
                    Ok(None) => {}
                    Err(error) => {
                        eprintln!("Queued prompt {} preflight paused: {error:#}", record.id);
                    }
                }
            }
        }
        Ok(())
    }

    fn preflight_and_claim(
        &self,
        store: &Store,
        home: &str,
        record: &fovea_store::QueuedPromptRecord,
    ) -> Result<Option<QueuedPromptRequest>> {
        let current = store.queued_prompt(home, &record.id)?;
        if current.as_ref().is_none_or(|row| row.status != "queued") {
            return Ok(None);
        }
        if let Some(horizon) = store.get_horizon(home)?
            && horizon.is_wrapped()
        {
            store.pause_queued_prompt(home, &record.id, "horizon-wrap")?;
            return Ok(None);
        }
        let request: QueuedPromptRequest = serde_json::from_str(&record.request_json)?;
        if request.workspace_id != home || request.id != record.id {
            store.set_queued_prompt_status(
                home,
                &record.id,
                "paused",
                Some("invalid queued target"),
            )?;
            bail!("stored target identity mismatch");
        }
        let scope = store.get_scope(home, &request.conversation_id)?;
        let generation = scope
            .as_ref()
            .map_or(0, |scope| u64::from(scope.workspace_generation));
        let drift = if request.workspace_generation.unwrap_or(0) != generation {
            Some("workspaceGeneration")
        } else {
            let agent = match store.get_agent(home, &request.agent_id) {
                Ok(agent) => agent,
                Err(error) => {
                    store.set_queued_prompt_status(
                        home,
                        &record.id,
                        "paused",
                        Some("target-changed:agent"),
                    )?;
                    return Err(error.into());
                }
            };
            let model = scope
                .as_ref()
                .and_then(|scope| scope.model.clone())
                .or(agent.model);
            if request.model != model {
                Some("model")
            } else {
                None
            }
        };
        if let Some(field) = drift {
            store.set_queued_prompt_status(
                home,
                &record.id,
                "paused",
                Some(&format!("target-changed:{field}")),
            )?;
            return Ok(None);
        }
        if !store.claim_queued_prompt(home, &record.id)? {
            return Ok(None);
        }
        Ok(Some(request))
    }

    async fn run_claimed(&self, home: String, request: QueuedPromptRequest) -> Result<()> {
        let run_id = request.id.clone();
        let prompt = Request::Prompt {
            id: request.id.clone(),
            workspace_id: home.clone(),
            conversation_id: request.conversation_id.clone(),
            agent_id: request.agent_id.clone(),
            text: request.text.clone(),
            model: request.model.clone(),
            config: request
                .config
                .iter()
                .map(|item| PromptConfig {
                    id: item.id.clone(),
                    value: item.value.clone(),
                })
                .collect(),
            mode: request.mode.clone(),
            workspace_generation: request.workspace_generation,
        };
        let (reply, mut events) = mpsc::channel::<Value>(256);
        let (db, sessions, terminals) = (
            self.db.clone(),
            self.sessions.clone(),
            self.terminals.clone(),
        );
        let dispatch_task = tokio::spawn(async move {
            dispatch(&db, &sessions, &terminals, prompt, &reply, Origin::Queue).await
        });
        let mut terminal: Option<Value> = None;
        while let Some(frame) = events.recv().await {
            let is_terminal = matches!(
                frame.get("type").and_then(Value::as_str),
                Some("done" | "error")
            );
            if is_terminal && frame.get("id").and_then(Value::as_str) == Some(run_id.as_str()) {
                terminal = Some(frame);
                break;
            }
        }
        let outcome = dispatch_task.await.context("queued prompt task panicked")?;
        let reason = match (outcome, terminal) {
            (Ok(()), Some(frame)) if frame.get("type").and_then(Value::as_str) == Some("done") => {
                with_store(&self.db, |store| {
                    Ok(store.delete_queued_prompt(&home, &run_id)?)
                })?;
                return Ok(());
            }
            (Ok(()), Some(frame)) => Some(
                frame
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("run failed")
                    .to_owned(),
            ),
            (Err(error), _) => Some(format!("{error:#}")),
            (Ok(()), None) => Some("run ended without a terminal event".to_owned()),
        };
        // A run may have failed after recording a terminal Run state. Keep it
        // paused for explicit review instead of silently replaying side effects.
        let _ = with_store(&self.db, |store| {
            Ok(store.set_queued_prompt_status(&home, &run_id, "paused", reason.as_deref())?)
        });
        Ok(())
    }
}
