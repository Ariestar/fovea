//! Request dispatch: RPC routing, prompt persistence, and response streaming.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use fovea_store::{ConversationScope, MessageRole, RunStatus, Store};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::spawn_blocking};

use crate::prompt::agent_prompt_text;
use crate::sessions::{Sessions, events};
use crate::target;
use crate::terminal::Terminals;
use crate::workspace;
use fovead::wire::{Request, error};

const RUN_FLUSH_INTERVAL: Duration = Duration::from_millis(250);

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

fn required_string<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .with_context(|| format!("missing {key}"))
}

fn optional_string(params: &Value, key: &str) -> Result<Option<String>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => bail!("{key} must be a string or null"),
    }
}

fn reject_unknown(params: &Value, allowed: &[&str]) -> Result<()> {
    let object = params.as_object().context("params must be an object")?;
    for key in object.keys() {
        ensure!(allowed.contains(&key.as_str()), "unknown field: {key}");
    }
    Ok(())
}

fn scope_json(scope: &ConversationScope) -> Value {
    json!({
        "lineId": scope.line_id,
        "projectId": scope.project_id,
        "worktreePath": scope.worktree_path,
        "worktreeBranch": scope.worktree_branch,
        "agentId": scope.agent_id,
        "model": scope.model,
        "permissionMode": scope.permission_mode,
    })
}

async fn resolve_workspace_target(db: &Db, params: &Value) -> Result<(String, String, PathBuf)> {
    let home = required_string(params, "homeId")?.to_owned();
    let agent = required_string(params, "agentId")?.to_owned();
    let conversation = optional_string(params, "conversationId")?;
    let project = optional_string(params, "projectId")?;
    let agent_for_query = agent.clone();
    let home_for_query = home.clone();
    let root = database(db, move |state| {
        target::workspace_root(
            &state.store,
            &home_for_query,
            &agent_for_query,
            conversation.as_deref(),
            project.as_deref(),
        )
    })
    .await?;
    Ok((home, agent, root))
}

async fn bind_project(db: &Db, sessions: &Sessions, params: Value) -> Result<Value> {
    reject_unknown(
        &params,
        &["homeId", "conversationId", "projectId", "isolate"],
    )?;
    let home = required_string(&params, "homeId")?.to_owned();
    let conversation = required_string(&params, "conversationId")?.to_owned();
    let project_id = optional_string(&params, "projectId")?;
    let isolate = match params.get("isolate") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => bail!("isolate must be a boolean"),
    };
    ensure!(
        !isolate || project_id.is_some(),
        "isolate requires a project"
    );

    let (conversation_id, existing, project, data_root) = {
        let home_for_query = home.clone();
        let conversation_for_query = conversation.clone();
        let project_for_query = project_id.clone();
        database(db, move |state| {
            let (home, conversation) = (&home_for_query, &conversation_for_query);
            let project_id = &project_for_query;
            state.store.get_line(home, conversation)?;
            let existing = state
                .store
                .get_scope(home, conversation)?
                .unwrap_or_else(|| ConversationScope {
                    line_id: conversation.clone(),
                    ..ConversationScope::default()
                });
            let project = match project_id {
                Some(id) => Some(state.store.get_project(home, id)?),
                None => None,
            };
            Ok((
                conversation.clone(),
                existing,
                project,
                state.store.data_root().to_path_buf(),
            ))
        })
        .await?
    };

    let old_worktree = existing.worktree_path.clone();
    let old_branch = existing.worktree_branch.clone();
    let old_project = existing.project_id.clone();
    let desired_worktree =
        isolate.then(|| workspace::worktree_path(&data_root, &home, &conversation_id));
    let reuse_worktree = isolate
        && old_project == project_id
        && old_worktree.is_some()
        && old_worktree
            == desired_worktree
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned());

    if !reuse_worktree {
        sessions.close_conversation(&home, &conversation_id);
    }
    let mut removed = false;
    if !reuse_worktree
        && let (Some(path), Some(branch), Some(project_id)) = (
            old_worktree.clone(),
            old_branch.clone(),
            old_project.clone(),
        )
    {
        let project_path = {
            let (home, project_id) = (home.clone(), project_id.clone());
            database(db, move |state| {
                Ok(state.store.get_project(&home, &project_id)?.path)
            })
            .await?
        };
        let worktree = PathBuf::from(path);
        spawn_blocking(move || {
            workspace::remove_worktree(&PathBuf::from(project_path), &worktree, &branch)
        })
        .await??;
        removed = true;
    }

    let mut scope = existing;
    scope.project_id = project_id.clone();
    if reuse_worktree {
        scope.worktree_path = old_worktree;
        scope.worktree_branch = old_branch;
    } else {
        scope.worktree_path = None;
        scope.worktree_branch = None;
        if let (Some(project), Some(worktree)) = (project, desired_worktree.clone()) {
            let branch = format!("fovea/{conversation_id}");
            let project_path = PathBuf::from(&project.path);
            let create_path = worktree.clone();
            let create_branch = branch.clone();
            if let Err(error) = spawn_blocking(move || {
                workspace::create_worktree(&project_path, &create_path, &create_branch)
            })
            .await?
            {
                if removed {
                    // The old worktree was already removed; clear its stale
                    // fields rather than leave the binding pointing at nothing.
                    if let Some(old_project) = old_project {
                        let home_for_clear = home.clone();
                        let conversation_for_clear = conversation_id.clone();
                        let _ = database(db, move |state| {
                            let mut cleared = state
                                .store
                                .get_scope(&home_for_clear, &conversation_for_clear)?
                                .unwrap_or_else(|| ConversationScope {
                                    line_id: conversation_for_clear.clone(),
                                    ..ConversationScope::default()
                                });
                            cleared.project_id = Some(old_project);
                            cleared.worktree_path = None;
                            cleared.worktree_branch = None;
                            state.store.set_scope(&home_for_clear, &cleared)?;
                            Ok(())
                        })
                        .await;
                    }
                }
                return Err(error);
            }
            scope.worktree_path = Some(worktree.to_string_lossy().into_owned());
            scope.worktree_branch = Some(branch);
        }
    }

    let saved = {
        let (home, scope) = (home.clone(), scope.clone());
        database(db, move |state| Ok(state.store.set_scope(&home, &scope)?)).await
    };
    match saved {
        Ok(scope) => Ok(scope_json(&scope)),
        Err(error) => {
            if !reuse_worktree
                && let (Some(path), Some(branch), Some(project)) = (
                    desired_worktree.clone(),
                    scope.worktree_branch.clone(),
                    project_id,
                )
                && let Ok(project_path) = database(db, move |state| {
                    Ok(state.store.get_project(&home, &project)?.path)
                })
                .await
            {
                let _ = spawn_blocking(move || {
                    workspace::remove_worktree(&PathBuf::from(project_path), &path, &branch)
                })
                .await;
            }
            Err(error)
        }
    }
}

async fn remove_worktree(db: &Db, sessions: &Sessions, params: Value) -> Result<Value> {
    reject_unknown(&params, &["homeId", "conversationId"])?;
    let home = required_string(&params, "homeId")?.to_owned();
    let conversation = required_string(&params, "conversationId")?.to_owned();
    let existing = {
        let (home, conversation) = (home.clone(), conversation.clone());
        database(db, move |state| {
            state.store.get_line(&home, &conversation)?;
            let scope = state
                .store
                .get_scope(&home, &conversation)?
                .unwrap_or_else(|| ConversationScope {
                    line_id: conversation.clone(),
                    ..ConversationScope::default()
                });
            Ok(scope)
        })
        .await?
    };
    if let (Some(path), Some(branch), Some(project_id)) = (
        existing.worktree_path.clone(),
        existing.worktree_branch.clone(),
        existing.project_id.clone(),
    ) {
        sessions.close_conversation(&home, &conversation);
        let project_path = {
            let (home, project_id) = (home.clone(), project_id.clone());
            database(db, move |state| {
                Ok(state.store.get_project(&home, &project_id)?.path)
            })
            .await?
        };
        spawn_blocking(move || {
            workspace::remove_worktree(&PathBuf::from(project_path), &PathBuf::from(path), &branch)
        })
        .await??;
    }
    let mut scope = existing;
    scope.worktree_path = None;
    scope.worktree_branch = None;
    let saved = {
        let (home, scope) = (home.clone(), scope.clone());
        database(db, move |state| Ok(state.store.set_scope(&home, &scope)?)).await
    }?;
    Ok(scope_json(&saved))
}

async fn bind_agent(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(
        &params,
        &[
            "homeId",
            "conversationId",
            "agentId",
            "model",
            "permissionMode",
        ],
    )?;
    let home = required_string(&params, "homeId")?.to_owned();
    let conversation = required_string(&params, "conversationId")?.to_owned();
    let has_agent = params.get("agentId").is_some();
    let has_model = params.get("model").is_some();
    let has_mode = params.get("permissionMode").is_some();
    let agent_param = optional_string(&params, "agentId")?;
    let model_param = optional_string(&params, "model")?;
    let mode_param = optional_string(&params, "permissionMode")?;
    if let Some(mode) = &mode_param {
        target::permission_mode(mode)?;
    }
    let saved = database(db, move |state| {
        state.store.get_line(&home, &conversation)?;
        if let Some(agent_id) = &agent_param {
            state.store.get_agent(&home, agent_id)?;
        }
        let mut scope = state
            .store
            .get_scope(&home, &conversation)?
            .unwrap_or_else(|| ConversationScope {
                line_id: conversation.clone(),
                ..ConversationScope::default()
            });
        if has_agent {
            scope.agent_id = agent_param;
        }
        if has_model {
            scope.model = model_param.filter(|model| !model.trim().is_empty());
        }
        if has_mode {
            scope.permission_mode = mode_param;
        }
        Ok(state.store.set_scope(&home, &scope)?)
    })
    .await?;
    Ok(scope_json(&saved))
}

fn merge_tool_snapshot(tools: &mut Vec<Value>, frame: &Value) {
    let Some(call_id) = frame.get("callId").and_then(Value::as_str) else {
        return;
    };
    let mut update = serde_json::Map::new();
    update.insert("callId".into(), json!(call_id));
    for key in ["title", "kind", "status", "details"] {
        if let Some(value) = frame.get(key).filter(|value| !value.is_null()) {
            update.insert(key.into(), value.clone());
        }
    }
    if let Some(existing) = tools
        .iter_mut()
        .find(|tool| tool.get("callId").and_then(Value::as_str) == Some(call_id))
    {
        if let Some(object) = existing.as_object_mut() {
            object.extend(update);
        }
    } else {
        tools.push(Value::Object(update));
    }
}

#[allow(clippy::too_many_arguments)]
async fn persist_run(
    db: &Db,
    home_id: &str,
    id: &str,
    status: RunStatus,
    error: Option<&str>,
    text: &str,
    tools: &[Value],
    plan: Option<&[Value]>,
    assistant_message_id: Option<&str>,
) {
    let tools_json = serde_json::to_string(tools).unwrap_or_else(|_| "[]".to_owned());
    let plan_json =
        plan.map(|plan| serde_json::to_string(plan).unwrap_or_else(|_| "[]".to_owned()));
    let (home, id, error, text, assistant) = (
        home_id.to_owned(),
        id.to_owned(),
        error.map(str::to_owned),
        text.to_owned(),
        assistant_message_id.map(str::to_owned),
    );
    let result = database(db, move |state| {
        state.store.update_run(
            &home,
            &id,
            status,
            error.as_deref(),
            &text,
            &tools_json,
            plan_json.as_deref(),
            assistant.as_deref(),
        )?;
        Ok(())
    })
    .await;
    if let Err(error) = result {
        eprintln!("Failed to persist run state: {error:#}");
    }
}

fn summarize_version(stdout: &str, stderr: &str) -> String {
    let text = if stdout.trim().is_empty() {
        stderr
    } else {
        stdout
    };
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let mut summary: String = line.chars().take(160).collect();
    if line.chars().count() > 160 {
        summary.push('…');
    }
    summary
}

async fn probe_agent(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(&params, &["homeId", "agentId"])?;
    let home = required_string(&params, "homeId")?.to_owned();
    let agent_id = required_string(&params, "agentId")?.to_owned();
    let profile = database(db, move |state| {
        Ok(state.store.get_agent(&home, &agent_id)?)
    })
    .await?;
    let path = PathBuf::from(&profile.executable);
    let mut result = json!({
        "agentId": profile.id,
        "executable": profile.executable,
        "exists": path.is_file(),
        "ok": false,
        "version": null,
        "detail": null,
    });
    if !path.is_file() {
        result["detail"] = json!("executable not found");
        return Ok(result);
    }
    let mut command = tokio::process::Command::new(&path);
    command
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    match tokio::time::timeout(Duration::from_secs(3), command.output()).await {
        Err(_) => result["detail"] = json!("version check timed out after 3s"),
        Ok(Err(error)) => result["detail"] = json!(format!("failed to start: {error}")),
        Ok(Ok(output)) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let summary = summarize_version(&stdout, &stderr);
            if output.status.success() {
                result["ok"] = json!(true);
                if !summary.is_empty() {
                    result["version"] = json!(summary);
                }
            } else {
                let detail = if summary.is_empty() {
                    format!("exited with {}", output.status)
                } else {
                    format!("exited with {}: {summary}", output.status)
                };
                result["detail"] = json!(detail);
            }
        }
    }
    Ok(result)
}

pub(crate) async fn dispatch(
    db: &Db,
    sessions: &Sessions,
    terminals: &Terminals,
    request: Request,
    reply: &mpsc::Sender<Value>,
) -> Result<()> {
    match request {
        Request::Rpc { id, method, params } => {
            // terminal.start/attach subscribe only after their result frame is
            // queued, so buffered output never precedes the RPC result.
            let mut terminal_attach: Option<(String, String, String, u64, u64)> = None;
            let value = if method == "terminal.start" {
                let (home, agent, root) = resolve_workspace_target(db, &params).await?;
                let registry = terminals.clone();
                let (home_for_start, agent_for_start) = (home.clone(), agent.clone());
                let (value, generation) = spawn_blocking(move || {
                    crate::terminal::start(
                        &registry,
                        &home_for_start,
                        &agent_for_start,
                        &root,
                        params,
                    )
                })
                .await??;
                let terminal_id = value["id"].as_str().unwrap_or_default().to_owned();
                terminal_attach = Some((home, agent, terminal_id, generation, 0));
                value
            } else if method == "terminal.attach" {
                reject_unknown(&params, &["homeId", "agentId", "id"])?;
                let home = required_string(&params, "homeId")?.to_owned();
                let agent = required_string(&params, "agentId")?.to_owned();
                let terminal_id = required_string(&params, "id")?.to_owned();
                let registry = terminals.clone();
                let (home_for_snapshot, agent_for_snapshot, id_for_snapshot) =
                    (home.clone(), agent.clone(), terminal_id.clone());
                let (value, generation) = spawn_blocking(move || {
                    registry.snapshot(&home_for_snapshot, &agent_for_snapshot, &id_for_snapshot)
                })
                .await??;
                let end = value["end"].as_u64().unwrap_or(0);
                terminal_attach = Some((home, agent, terminal_id, generation, end));
                value
            } else if method.starts_with("terminal.") {
                let home = required_string(&params, "homeId")?.to_owned();
                let agent = required_string(&params, "agentId")?.to_owned();
                let method_name = method.clone();
                let registry = terminals.clone();
                spawn_blocking(move || registry.call(&home, &agent, &method_name, params)).await??
            } else if method == "agents.probe" {
                probe_agent(db, params).await?
            } else if method == "conversations.resetSession" {
                reject_unknown(&params, &["homeId", "conversationId", "agentId"])?;
                let home = required_string(&params, "homeId")?.to_owned();
                let conversation = required_string(&params, "conversationId")?.to_owned();
                let agent = required_string(&params, "agentId")?.to_owned();
                ensure!(
                    sessions.active_runs(&home, Some(&conversation)).is_empty(),
                    "cannot reset session while a run is active"
                );
                let cleared = {
                    let (home, conversation, agent) =
                        (home.clone(), conversation.clone(), agent.clone());
                    database(db, move |state| {
                        state.store.get_line(&home, &conversation)?;
                        state.store.get_agent(&home, &agent)?;
                        Ok(state
                            .store
                            .clear_agent_session(&home, &conversation, &agent)?)
                    })
                    .await?
                };
                sessions.close_conversation(&home, &conversation);
                json!({ "cleared": cleared })
            } else if method == "conversations.bindProject" {
                bind_project(db, sessions, params).await?
            } else if method == "conversations.bindAgent" {
                bind_agent(db, params).await?
            } else if method == "worktrees.remove" {
                remove_worktree(db, sessions, params).await?
            } else if method == "runs.active" {
                let home = required_string(&params, "homeId")?;
                let conversation = optional_string(&params, "conversationId")?;
                let active: Vec<Value> = sessions
                    .active_runs(home, conversation.as_deref())
                    .into_iter()
                    .map(|run| {
                        json!({
                            "id": run.id,
                            "homeId": run.home_id,
                            "conversationId": run.conversation_id,
                            "agentId": run.agent_id,
                            "seq": run.seq,
                            "text": run.text,
                            "tools": run.tools,
                            "plan": run.plan,
                            "permissions": run.permissions,
                        })
                    })
                    .collect();
                Value::Array(active)
            } else if method.starts_with("workspace.") || method.starts_with("git.") {
                let (home, _agent, root) = resolve_workspace_target(db, &params).await?;
                if method == "git.switch" && !sessions.active_runs(&home, None).is_empty() {
                    bail!("cannot switch branches while an agent run is active");
                }
                let method_name = method.clone();
                spawn_blocking(move || workspace::call(&root, &method_name, params)).await??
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
            if let Some((home, agent, terminal_id, generation, after)) = terminal_attach
                && let Err(error) =
                    terminals.activate(&home, &agent, &terminal_id, generation, after, reply)
            {
                let _ = reply.try_send(json!({
                    "type":"terminalExit",
                    "id":terminal_id,
                    "exitCode":null,
                    "error":error.to_string()
                }));
            }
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
            model,
            config,
            mode,
        } => {
            ensure!(!text.trim().is_empty(), "empty prompt");
            ensure!(config.len() <= 16, "too many config values");
            if let Some(mode) = &mode {
                ensure!(!mode.is_empty() && mode.len() <= 128, "invalid mode");
            }
            for item in &config {
                ensure!(
                    !item.id.is_empty()
                        && item.id.len() <= 128
                        && !item.value.is_empty()
                        && item.value.len() <= 256,
                    "invalid config value"
                );
            }
            let configs: Vec<fovea_acp::ConfigValue> = config
                .into_iter()
                .map(|item| fovea_acp::ConfigValue {
                    id: item.id,
                    value: item.value,
                })
                .collect();
            let prepared = {
                let (home, conversation, agent_id, text) = (
                    home_id.clone(),
                    conversation_id.clone(),
                    agent_id.clone(),
                    text.clone(),
                );
                database(db, move |state| {
                    let store = &state.store;
                    let line = store.get_line(&home, &conversation)?;
                    let profile = store.get_agent(&home, &agent_id)?;
                    let scope = store.get_scope(&home, &conversation)?;
                    let root = target::conversation_root(store, &home, &conversation, &profile)?;
                    let permission_mode = match permission_mode {
                        Some(mode) => mode,
                        None => {
                            let configured = scope
                                .as_ref()
                                .and_then(|scope| scope.permission_mode.as_deref())
                                .unwrap_or(&profile.permission_mode);
                            target::permission_mode(configured)?
                        }
                    };
                    let model = model
                        .or_else(|| scope.as_ref().and_then(|scope| scope.model.clone()))
                        .or_else(|| profile.model.clone());
                    let agent_text = agent_prompt_text(store, &home, &line, &text)?;
                    let cwd = root.to_string_lossy().into_owned();
                    let session_id = store.agent_session(&home, &conversation, &agent_id, &cwd)?;
                    let runtime = target::runtime_agent(&profile, root)?;
                    Ok((runtime, agent_text, permission_mode, model, session_id))
                })
                .await?
            };
            let (runtime, agent_text, permission_mode, model, session_id) = prepared;
            let mut events = sessions
                .prompt_with_session(
                    home_id.clone(),
                    conversation_id.clone(),
                    agent_id.clone(),
                    runtime,
                    id.clone(),
                    agent_text,
                    permission_mode,
                    session_id,
                    model.clone(),
                    configs,
                    mode,
                )
                .await?;
            let (h, c, a, t, id_for_run) = (
                home_id.clone(),
                conversation_id.clone(),
                agent_id.clone(),
                text,
                id.clone(),
            );
            let model_for_store = model.clone();
            let created = database(db, move |state| {
                let message = state.store.add_message(&h, &c, MessageRole::User, &t)?;
                state.store.create_run(
                    &h,
                    &id_for_run,
                    &c,
                    &message.id,
                    &a,
                    model_for_store.as_deref(),
                    permission_mode.as_str(),
                )?;
                Ok(())
            })
            .await;
            if let Err(error) = created {
                let _ = sessions.cancel(&id).await;
                return Err(error);
            }
            let (db, reply, sessions) = (db.clone(), reply.clone(), sessions.clone());
            let (home_id, id) = (home_id.clone(), id.clone());
            tokio::spawn(async move {
                let mut output = String::new();
                let mut tools: Vec<Value> = Vec::new();
                let mut plan: Option<Vec<Value>> = None;
                let mut seq = 0;
                let mut forwarding = true;
                let mut last_flush = Instant::now();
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
                                persist_run(
                                    &db,
                                    &home_id,
                                    &id,
                                    RunStatus::Failed,
                                    Some("response stream interrupted"),
                                    &output,
                                    &tools,
                                    plan.as_deref(),
                                    None,
                                )
                                .await;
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
                        persist_run(
                            &db,
                            &home_id,
                            &id,
                            RunStatus::Failed,
                            Some("response stream interrupted"),
                            &output,
                            &tools,
                            plan.as_deref(),
                            None,
                        )
                        .await;
                        if forwarding {
                            let _ = reply.send(error(&id, "response stream interrupted")).await;
                        }
                        return;
                    };
                    seq = event_seq;
                    let terminal = events::is_terminal_frame(&event);
                    let frame_type = event.get("type").and_then(Value::as_str).unwrap_or("");
                    let mut flush = false;
                    let mut final_state: Option<(RunStatus, Option<String>, Option<String>)> = None;
                    match frame_type {
                        "delta" => {
                            if let Some(chunk) = events::delta_text(&event) {
                                output.push_str(chunk);
                            }
                            flush = last_flush.elapsed() >= RUN_FLUSH_INTERVAL;
                        }
                        "tool" => {
                            merge_tool_snapshot(&mut tools, &event);
                            flush = true;
                        }
                        "plan" => {
                            plan = event.get("entries").and_then(Value::as_array).cloned();
                            flush = true;
                        }
                        "done" => {
                            let mut assistant_id = None;
                            if !output.is_empty() {
                                let text = output.clone();
                                let (h, c) = (home_id.clone(), conversation_id.clone());
                                match database(&db, move |state| {
                                    Ok(state
                                        .store
                                        .add_message(&h, &c, MessageRole::Assistant, &text)?
                                        .id)
                                })
                                .await
                                {
                                    Ok(id) => assistant_id = Some(id),
                                    Err(e) => {
                                        eprintln!("Failed to persist assistant reply: {e:#}");
                                        persist_run(
                                            &db,
                                            &home_id,
                                            &id,
                                            RunStatus::Failed,
                                            Some("failed to persist response"),
                                            &output,
                                            &tools,
                                            plan.as_deref(),
                                            None,
                                        )
                                        .await;
                                        if forwarding {
                                            let _ = reply
                                                .send(error(&id, "failed to persist response"))
                                                .await;
                                        }
                                        return;
                                    }
                                }
                            }
                            final_state = Some((RunStatus::Completed, None, assistant_id));
                        }
                        "error" => {
                            let message = event
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("run failed")
                                .to_owned();
                            let status = if message == "cancelled" {
                                RunStatus::Cancelled
                            } else {
                                RunStatus::Failed
                            };
                            final_state = Some((status, Some(message), None));
                        }
                        _ => {}
                    }
                    if let Some((status, failure, assistant_id)) = &final_state {
                        persist_run(
                            &db,
                            &home_id,
                            &id,
                            *status,
                            failure.as_deref(),
                            &output,
                            &tools,
                            plan.as_deref(),
                            assistant_id.as_deref(),
                        )
                        .await;
                    } else if flush {
                        persist_run(
                            &db,
                            &home_id,
                            &id,
                            RunStatus::Running,
                            None,
                            &output,
                            &tools,
                            plan.as_deref(),
                            None,
                        )
                        .await;
                        last_flush = Instant::now();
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
        let (reply, mut receiver) = mpsc::channel(1);
        reply.try_send(json!({"type":"filler"})).unwrap();

        dispatch(
            &db,
            &sessions,
            &Terminals::default(),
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

    #[test]
    fn version_summary_prefers_stdout_and_bounds_length() {
        assert_eq!(
            summarize_version("  agent 1.2.3 \nsecond\n", "warn"),
            "agent 1.2.3"
        );
        assert_eq!(
            summarize_version("  \n", "  failed to start\n"),
            "failed to start"
        );
        let long = "x".repeat(200);
        let summary = summarize_version(&long, "");
        assert_eq!(summary.chars().count(), 161);
        assert!(summary.ends_with('…'));
    }
}
