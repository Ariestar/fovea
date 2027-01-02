//! Request dispatch: RPC routing, prompt persistence, and response streaming.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use fovea_store::{ConversationScope, ProjectReference, RunStatus, Store};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::spawn_blocking};

use crate::prompt::agent_prompt_text;
use crate::sessions::{Sessions, events};
use crate::target;
use crate::terminal::Terminals;
use crate::workspace;
use fovead::params::{optional_string, reject_unknown, required_string};
use fovead::wire::{Request, error, error_codes, error_with_code};

const RUN_FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const RUN_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(5);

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

fn scope_json(scope: &ConversationScope) -> Value {
    json!({
        "lineId": scope.line_id,
        "projectId": scope.project_id,
        "workspaceGeneration": scope.workspace_generation,
        "worktreePath": scope.worktree_path,
        "worktreeBranch": scope.worktree_branch,
        "referenceProjects": scope.reference_projects,
        "agentId": scope.agent_id,
        "model": scope.model,
    })
}

#[derive(Debug)]
pub(crate) struct ScopeChanged(&'static str);

impl std::fmt::Display for ScopeChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for ScopeChanged {}

fn expected_generation(params: &Value) -> Result<Option<u64>> {
    params
        .get("workspaceGeneration")
        .map(|value| value.as_u64().context("invalid workspaceGeneration"))
        .transpose()
}

async fn resolve_workspace_target(
    db: &Db,
    params: &mut Value,
    mutation: bool,
) -> Result<(String, String, PathBuf)> {
    let home = required_string(params, "workspaceId")?.to_owned();
    let agent = required_string(params, "agentId")?.to_owned();
    let conversation = optional_string(params, "conversationId")?;
    let project = optional_string(params, "projectId")?;
    let worktree = optional_string(params, "worktreePath")?;
    ensure!(
        conversation.is_none() || project.is_none(),
        "ambiguous workspace target"
    );
    ensure!(
        worktree.is_none() || conversation.is_none(),
        "conversation worktree comes from its scope"
    );
    ensure!(
        worktree.is_none() || project.is_some(),
        "worktree target requires a project"
    );
    let generation = expected_generation(params)?;
    let expected_project = optional_string(params, "expectedProjectId")?;
    let fields = params.as_object_mut().context("invalid workspace params")?;
    fields.remove("workspaceGeneration");
    fields.remove("expectedProjectId");
    fields.remove("worktreePath");
    fields.remove("worktreeBranch");
    database(db, move |state| {
        let store = &state.store;
        if let Some(id) = &conversation {
            store.get_line(&home, id)?;
            let scope = store.get_scope(&home, id)?.unwrap_or_default();
            ensure!(
                !mutation || generation.is_some(),
                ScopeChanged("workspaceGeneration required for writes")
            );
            ensure!(
                generation.is_none_or(|g| g == u64::from(scope.workspace_generation)),
                ScopeChanged("workspace binding changed")
            );
            if generation.is_some() {
                let project = if scope.line_id.is_empty() {
                    store.get_agent(&home, &agent)?.project_id
                } else {
                    scope.project_id
                };
                ensure!(expected_project == project, ScopeChanged("project changed"));
            }
        } else if mutation {
            ensure!(
                project.is_some(),
                ScopeChanged("explicit draft project required for writes")
            );
        }
        let root = if let (Some(project_id), Some(worktree_path)) = (&project, &worktree) {
            let project = store.get_project(&home, project_id)?;
            workspace::draft_worktree_root(std::path::Path::new(&project.path), worktree_path)?
        } else {
            target::workspace_root(
                store,
                &home,
                &agent,
                conversation.as_deref(),
                project.as_deref(),
            )?
        };
        Ok((home, agent, root))
    })
    .await
}

/// Changing a binding never deletes files or Git references, including on rollback.
fn task_slug(title: &str) -> String {
    let slug: String = title
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = slug.trim_matches('-');
    let bounded: String = trimmed.chars().take(28).collect();
    let bounded = bounded.trim_end_matches('-').to_owned();
    if bounded.is_empty() {
        "task".to_owned()
    } else {
        bounded
    }
}

fn task_identity(title: &str, conversation: &str) -> String {
    let slug = task_slug(title);
    let suffix: String = conversation
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .rev()
        .take(8)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let suffix = if suffix.is_empty() {
        uuid::Uuid::new_v4().simple().to_string()[..8].to_owned()
    } else {
        suffix
    };
    format!("{slug}-{suffix}")
}

/// Ensures two independent active conversations never write to one checkout.
/// A conversation keeps its own worktree across agents and prompts. When the
/// shared project checkout is already owned by another live task, admission
/// moves this task into a registered worktree before the agent can start. An
/// explicitly shared linked worktree with uncommitted work is never silently
/// reused or removed; admission is rejected instead.
async fn ensure_task_isolation(
    db: &Db,
    sessions: &Sessions,
    home: &str,
    conversation: &str,
    agent: &str,
    requested_generation: Option<u64>,
) -> Result<Option<ConversationScope>> {
    let active = sessions.active_runs(home, None);
    let (home_owned, conversation_owned, agent_owned) =
        (home.to_owned(), conversation.to_owned(), agent.to_owned());
    let plan = database(db, move |state| {
        let store = &state.store;
        let profile = store.get_agent(&home_owned, &agent_owned)?;
        let line = store.get_line(&home_owned, &conversation_owned)?;
        let scope = store.get_scope(&home_owned, &conversation_owned)?;
        ensure!(scope.as_ref().map_or(0, |s| u64::from(s.workspace_generation)) == requested_generation.unwrap_or(0), ScopeChanged("reload before prompting"));
        let root = target::conversation_root(store, &home_owned, &conversation_owned, &profile)?.canonicalize()?;
        let mut conflict = false;
        for run in &active {
            let other_agent = store.get_agent(&home_owned, &run.agent_id)?;
            let other_root = target::conversation_root(store, &home_owned, &run.conversation_id, &other_agent)?.canonicalize()?;
            if run.conversation_id == conversation_owned {
                ensure!(root != other_root, "session is busy; wait for the current writer");
            } else if root == other_root {
                conflict = true;
            } else {
                ensure!(!root.starts_with(&other_root) && !other_root.starts_with(&root), "nested checkout is already in use");
            }
        }
        if !conflict {
            return Ok(None);
        }
        ensure!(
            scope.as_ref().and_then(|item| item.worktree_path.as_ref()).is_none(),
            "workspace is already used by another active task; pause it before sharing this worktree"
        );
        let project_id = scope
            .as_ref()
            .and_then(|item| item.project_id.clone())
            .or(profile.project_id.clone())
            .context("conversation has no project to isolate")?;
        let project = store.get_project(&home_owned, &project_id)?;
        let generation = scope
            .as_ref()
            .map_or(0, |item| item.workspace_generation);
        let identity = task_identity(&line.title, &conversation_owned);
        let branch = format!("fovea/{identity}");
        let path = workspace::worktree_path(store.data_root(), &home_owned, &identity);
        Ok(Some((project.id, project.path, path, branch, generation)))
    })
    .await?;
    let Some((project_id, repo, path, branch, generation)) = plan else {
        return Ok(None);
    };
    let repo_for_git = PathBuf::from(repo);
    let path_for_git = path.clone();
    let branch_for_git = branch.clone();
    spawn_blocking(move || {
        workspace::create_worktree(&repo_for_git, &path_for_git, &branch_for_git)
    })
    .await??;
    let (home_owned, conversation_owned) = (home.to_owned(), conversation.to_owned());
    let stored = database(db, move |state| {
        let mut scope = state
            .store
            .get_scope(&home_owned, &conversation_owned)?
            .unwrap_or_else(|| ConversationScope {
                line_id: conversation_owned.clone(),
                ..ConversationScope::default()
            });
        ensure!(
            scope.workspace_generation == generation,
            ScopeChanged("conversation scope changed while isolating task")
        );
        scope.project_id = Some(project_id);
        scope.worktree_path = Some(path.to_string_lossy().into_owned());
        scope.worktree_branch = Some(branch);
        Ok(state.store.set_scope(&home_owned, &scope)?)
    })
    .await;
    let saved = stored?;
    sessions.close_conversation(home, conversation);
    Ok(Some(saved))
}

async fn bind_project(db: &Db, sessions: &Sessions, params: Value) -> Result<Value> {
    reject_unknown(
        &params,
        &[
            "workspaceId",
            "conversationId",
            "projectId",
            "isolate",
            "worktreePath",
            "worktreeBranch",
            "referenceProjects",
            "workspaceGeneration",
        ],
    )?;
    let home = required_string(&params, "workspaceId")?.to_owned();
    let conversation = required_string(&params, "conversationId")?.to_owned();
    let project_id = optional_string(&params, "projectId")?;
    let requested_references: Option<Vec<ProjectReference>> = match params.get("referenceProjects")
    {
        None => None,
        Some(value) => Some(
            serde_json::from_value(value.clone())
                .context("referenceProjects must be project references")?,
        ),
    };
    if let Some(references) = &requested_references {
        ensure!(
            project_id.is_some() || references.is_empty(),
            "reference projects require a primary project"
        );
    }
    let requested_worktree_path = optional_string(&params, "worktreePath")?;
    let requested_worktree_branch = optional_string(&params, "worktreeBranch")?;
    let generation = expected_generation(&params)?.unwrap_or(0);
    let isolate = match params.get("isolate") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => bail!("isolate must be a boolean"),
    };
    ensure!(
        !isolate || project_id.is_some(),
        "isolate requires a project"
    );
    ensure!(
        !isolate || (requested_worktree_path.is_none() && requested_worktree_branch.is_none()),
        "isolate excludes an explicit worktree"
    );
    ensure!(
        requested_worktree_path.is_some() == requested_worktree_branch.is_some(),
        "worktreePath and worktreeBranch must be provided together"
    );
    ensure!(
        requested_worktree_path.is_none() || project_id.is_some(),
        "worktree requires a project"
    );
    let _admission = sessions.task_guard().await;
    let _guard = sessions.binding_guard(&home, &conversation).await;
    let (existing, project, data_root) = {
        let (home, conversation, project_id) =
            (home.clone(), conversation.clone(), project_id.clone());
        database(db, move |state| {
            state.store.get_line(&home, &conversation)?;
            let scope = state
                .store
                .get_scope(&home, &conversation)?
                .unwrap_or_default();
            ensure!(
                u64::from(scope.workspace_generation) == generation,
                ScopeChanged("reload before switching projects")
            );
            let project = project_id
                .map(|id| state.store.get_project(&home, &id))
                .transpose()?;
            Ok((scope, project, state.store.data_root().to_path_buf()))
        })
        .await?
    };
    let same_worktree = if project_id.is_none() {
        existing.worktree_path.is_none()
            && existing.worktree_branch.is_none()
            && !existing.worktree_isolated
    } else if isolate {
        existing.worktree_path.is_some()
            && existing.worktree_branch.is_some()
            && existing.worktree_isolated
    } else {
        existing.worktree_path == requested_worktree_path
            && existing.worktree_branch == requested_worktree_branch
            && !existing.worktree_isolated
    };
    let same_references = requested_references
        .as_ref()
        .is_none_or(|references| references == &existing.reference_projects);
    if existing.project_id == project_id
        && same_worktree
        && same_references
        && !existing.line_id.is_empty()
    {
        return Ok(scope_json(&existing));
    }
    ensure!(
        sessions.active_runs(&home, Some(&conversation)).is_empty(),
        "cannot rebind while a run is active"
    );
    let worktree = if isolate {
        let repo = PathBuf::from(project.context("missing worktree project")?.path);
        let mut path = workspace::worktree_path(&data_root, &home, &conversation);
        let mut branch = format!("fovea/{conversation}");
        if generation != 0 || path.try_exists()? {
            let suffix = uuid::Uuid::new_v4().simple().to_string();
            path.set_file_name(format!("{conversation}-{suffix}"));
            branch.push_str(&format!("-{suffix}"));
        }
        Some(
            spawn_blocking(move || {
                workspace::create_worktree(&repo, &path, &branch)?;
                Ok::<_, anyhow::Error>((path.to_string_lossy().into_owned(), branch, true))
            })
            .await??,
        )
    } else if let (Some(path), Some(branch)) = (requested_worktree_path, requested_worktree_branch)
    {
        let repo = PathBuf::from(project.context("missing worktree project")?.path);
        Some(
            spawn_blocking(move || {
                let (path, branch) = workspace::worktree_binding(&repo, &path, &branch)?;
                Ok::<_, anyhow::Error>((path, branch, false))
            })
            .await??,
        )
    } else {
        None
    };
    let saved = {
        let (home, conversation) = (home.clone(), conversation.clone());
        database(db, move |state| {
            // Re-read after Git I/O so concurrent Agent/model changes are preserved.
            let mut scope = state
                .store
                .get_scope(&home, &conversation)?
                .unwrap_or_else(|| ConversationScope {
                    line_id: conversation,
                    ..ConversationScope::default()
                });
            ensure!(
                u64::from(scope.workspace_generation) == generation,
                ScopeChanged("concurrent project update")
            );
            scope.project_id = project_id;
            (
                scope.worktree_path,
                scope.worktree_branch,
                scope.worktree_isolated,
            ) = match worktree {
                Some((path, branch, isolated)) => (Some(path), Some(branch), isolated),
                None => (None, None, false),
            };
            if let Some(references) = requested_references {
                scope.reference_projects = references;
            } else if scope.project_id.is_none() {
                scope.reference_projects.clear();
            }
            Ok(state.store.set_scope(&home, &scope)?)
        })
        .await?
    };
    sessions.close_conversation(&home, &conversation);
    Ok(scope_json(&saved))
}

async fn bind_agent(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(
        &params,
        &["workspaceId", "conversationId", "agentId", "model"],
    )?;
    let home = required_string(&params, "workspaceId")?.to_owned();
    let conversation = required_string(&params, "conversationId")?.to_owned();
    let has_agent = params.get("agentId").is_some();
    let has_model = params.get("model").is_some();
    let agent_param = optional_string(&params, "agentId")?;
    let model_param = optional_string(&params, "model")?;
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

/// Appends throttled streaming progress to the run's incremental chunk buffer.
async fn persist_progress(
    db: &Db,
    workspace_id: &str,
    id: &str,
    text_chunk: &str,
    tools: Option<&[Value]>,
    plan: Option<&Option<Vec<Value>>>,
) -> Result<()> {
    let tools_json = tools.map(serde_json::to_string).transpose()?;
    let plan_json = plan.map(serde_json::to_string).transpose()?;
    let (home, id, text_chunk) = (
        workspace_id.to_owned(),
        id.to_owned(),
        text_chunk.to_owned(),
    );
    database(db, move |state| {
        state.store.append_run_output(
            &home,
            &id,
            &text_chunk,
            tools_json.as_deref(),
            plan_json.as_deref(),
        )?;
        Ok(())
    })
    .await
}

/// Folds buffered chunks into the run snapshot as a periodic checkpoint.
async fn checkpoint_progress(db: &Db, workspace_id: &str, id: &str) -> Result<()> {
    let (home, id) = (workspace_id.to_owned(), id.to_owned());
    database(db, move |state| {
        state.store.checkpoint_run(&home, &id)?;
        Ok(())
    })
    .await
}

/// Persists the terminal run state and its assistant message atomically.
#[allow(clippy::too_many_arguments)]
async fn settle_run(
    db: &Db,
    workspace_id: &str,
    id: &str,
    status: RunStatus,
    error: Option<&str>,
    text: &str,
    tools: &[Value],
    plan: Option<&[Value]>,
    assistant_content: Option<&str>,
) -> Result<()> {
    let tools_json = serde_json::to_string(tools)?;
    let plan_json = plan.map(serde_json::to_string).transpose()?;
    let (home, id, error, text, assistant) = (
        workspace_id.to_owned(),
        id.to_owned(),
        error.map(str::to_owned),
        text.to_owned(),
        assistant_content.map(str::to_owned),
    );
    database(db, move |state| {
        state.store.finish_run(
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
    .await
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

/// Read the installed agent's selector without creating a Fovea conversation or sending a turn.
async fn model_catalog(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(
        &params,
        &[
            "workspaceId",
            "agentId",
            "conversationId",
            "projectId",
            "worktreePath",
        ],
    )?;
    let workspace = required_string(&params, "workspaceId")?.to_owned();
    let agent = required_string(&params, "agentId")?.to_owned();
    let line = optional_string(&params, "conversationId")?;
    let project = optional_string(&params, "projectId")?;
    let tree = optional_string(&params, "worktreePath")?;
    ensure!(
        line.is_none() || (project.is_none() && tree.is_none()),
        "ambiguous model catalog target"
    );
    ensure!(
        tree.is_none() || project.is_some(),
        "missing worktree project"
    );
    let (profile, root) = database(db, move |state| {
        let store = &state.store;
        let profile = store.get_agent(&workspace, &agent)?;
        let root = if let Some(id) = line {
            store.get_line(&workspace, &id)?;
            target::conversation_root(store, &workspace, &id, &profile)?
        } else if let Some(id) = project {
            PathBuf::from(store.get_project(&workspace, &id)?.path)
        } else {
            let path = store.data_root().join("scratch").join("catalog");
            std::fs::create_dir_all(&path)?;
            path
        };
        Ok((profile, root))
    })
    .await?;
    let root = if let Some(path) = tree {
        spawn_blocking(move || workspace::draft_worktree_root(&root, &path)).await??
    } else {
        root
    };
    let event = tokio::time::timeout(
        Duration::from_secs(20),
        fovea_acp::inspect_models(profile.executable.into(), profile.args, root),
    )
    .await
    .context("Model discovery timed out")??;
    Ok(events::encode(event, 0))
}

async fn agent_integrations(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(&params, &["workspaceId", "agentId"])?;
    let home = required_string(&params, "workspaceId")?.to_owned();
    let agent_id = required_string(&params, "agentId")?.to_owned();
    let profile = database(db, move |state| {
        Ok(state.store.get_agent(&home, &agent_id)?)
    })
    .await?;
    let path = std::path::Path::new(&profile.executable);
    let adapter = fovead::adapters::preset_id_for(path);
    let mut inventory = if adapter == Some("opencode") {
        ensure!(
            fovead::adapters::interactive_program(&profile.executable).as_deref() == Some(path),
            "OpenCode catalog requires the installed PATH executable"
        );
        let home_dir = std::env::home_dir().context("user home unavailable")?;
        crate::opencode::inspect(path, Some(&home_dir)).await?
    } else {
        spawn_blocking(move || crate::agent_integrations::inventory(adapter)).await??
    };
    inventory["agentId"] = json!(profile.id);
    inventory["adapter"] = json!(adapter);
    Ok(inventory)
}

async fn probe_agent(db: &Db, params: Value) -> Result<Value> {
    reject_unknown(&params, &["workspaceId", "agentId"])?;
    let home = required_string(&params, "workspaceId")?.to_owned();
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    Client,
    Queue,
}

pub(crate) async fn dispatch(
    db: &Db,
    sessions: &Sessions,
    terminals: &Terminals,
    request: Request,
    reply: &mpsc::Sender<Value>,
    origin: Origin,
) -> Result<()> {
    match request {
        Request::Rpc {
            id,
            method,
            mut params,
        } => {
            // terminal.start/attach subscribe only after their result frame is
            // queued, so buffered output never precedes the RPC result.
            let mut terminal_attach: Option<(String, String, String, u64, u64)> = None;
            let value = if method == "terminal.start" {
                let _binding = if let Some(id) = optional_string(&params, "conversationId")? {
                    ensure!(
                        expected_generation(&params)?.is_some(),
                        ScopeChanged("terminal.start requires workspaceGeneration")
                    );
                    Some(
                        sessions
                            .binding_guard(required_string(&params, "workspaceId")?, &id)
                            .await,
                    )
                } else {
                    None
                };
                let (home, agent, root) = resolve_workspace_target(db, &mut params, false).await?;
                let interactive = params
                    .as_object_mut()
                    .and_then(|fields| fields.remove("interactive"));
                let program = match interactive {
                    None | Some(Value::Bool(false)) => None,
                    Some(Value::Bool(true)) => {
                        let (home, agent) = (home.clone(), agent.clone());
                        let adapter = database(db, move |state| {
                            Ok(state.store.get_agent(&home, &agent)?.executable)
                        })
                        .await?;
                        Some(
                            fovead::adapters::interactive_program(&adapter)
                                .context("interactive CLI unavailable on daemon host")?,
                        )
                    }
                    Some(_) => bail!("interactive must be a boolean"),
                };
                let registry = terminals.clone();
                let (home_for_start, agent_for_start) = (home.clone(), agent.clone());
                let (value, generation) = spawn_blocking(move || {
                    crate::terminal::start(
                        &registry,
                        &home_for_start,
                        &agent_for_start,
                        &root,
                        program.as_deref(),
                        params,
                    )
                })
                .await??;
                let terminal_id = value["id"].as_str().unwrap_or_default().to_owned();
                terminal_attach = Some((home, agent, terminal_id, generation, 0));
                value
            } else if method == "terminal.attach" {
                reject_unknown(&params, &["workspaceId", "agentId", "id"])?;
                let home = required_string(&params, "workspaceId")?.to_owned();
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
                let home = required_string(&params, "workspaceId")?.to_owned();
                let agent = required_string(&params, "agentId")?.to_owned();
                let method_name = method.clone();
                let registry = terminals.clone();
                spawn_blocking(move || registry.call(&home, &agent, &method_name, params)).await??
            } else if method == "agents.models" {
                model_catalog(db, params).await?
            } else if method == "agents.probe" {
                probe_agent(db, params).await?
            } else if method == "agents.integrations" {
                agent_integrations(db, params).await?
            } else if method == "conversations.resetSession" {
                reject_unknown(&params, &["workspaceId", "conversationId", "agentId"])?;
                let home = required_string(&params, "workspaceId")?.to_owned();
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
            } else if method == "runs.active" {
                let home = required_string(&params, "workspaceId")?;
                let conversation = optional_string(&params, "conversationId")?;
                let active: Vec<Value> = sessions
                    .active_runs(home, conversation.as_deref())
                    .into_iter()
                    .map(|run| {
                        json!({
                            "id": run.id,
                            "workspaceId": run.workspace_id,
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
            } else if method.starts_with("queue.") {
                crate::queued_prompts::rpc(db, sessions, &method, params).await?
            } else if method.starts_with("workspace.") || method.starts_with("git.") {
                let mutation = !matches!(
                    method.as_str(),
                    "workspace.files"
                        | "workspace.index"
                        | "workspace.stamp"
                        | "workspace.read"
                        | "workspace.search"
                        | "workspace.diagnostics"
                        | "git.status"
                        | "git.diff"
                        | "git.log"
                        | "git.show"
                        | "git.branches"
                        | "git.worktrees"
                        | "git.pr.status"
                        | "git.diff_ref"
                        | "git.snapshot"
                );
                let _checkout = if method == "git.switch" {
                    Some(sessions.task_guard().await)
                } else {
                    None
                };
                let _guard =
                    if mutation && let Some(id) = optional_string(&params, "conversationId")? {
                        Some(
                            sessions
                                .binding_guard(required_string(&params, "workspaceId")?, &id)
                                .await,
                        )
                    } else {
                        None
                    };
                let (home, _agent, root) =
                    resolve_workspace_target(db, &mut params, mutation).await?;
                if matches!(
                    method.as_str(),
                    "git.switch"
                        | "git.branch.rename"
                        | "git.branch.delete"
                        | "git.hunk"
                        | "git.pull"
                        | "git.stash.save"
                        | "git.stash.apply"
                ) && !sessions.active_runs(&home, None).is_empty()
                {
                    if method == "git.switch" {
                        bail!("cannot switch branches while an agent run is active");
                    }
                    if method == "git.hunk" {
                        bail!("cannot modify hunks while an agent run is active");
                    }
                    bail!("cannot modify branches while an agent run is active");
                }
                let scope_conversation = optional_string(&params, "conversationId")?;
                let scope_rename = if method == "git.switch" {
                    Some((None, optional_string(&params, "branch")?))
                } else if method == "git.branch.rename" {
                    Some((
                        optional_string(&params, "from")?.map(|value| value.trim().to_owned()),
                        optional_string(&params, "name")?.map(|value| value.trim().to_owned()),
                    ))
                } else {
                    None
                };
                let method_name = method.clone();
                let mut value =
                    spawn_blocking(move || workspace::call(&root, &method_name, params)).await??;
                if let (Some(conversation), Some((from, name))) = (scope_conversation, scope_rename)
                    && let Some(name) = name
                {
                    sessions.close_conversation(&home, &conversation);
                    let home_for_scope = home.clone();
                    let updated = database(db, move |state| {
                        let Some(mut scope) =
                            state.store.get_scope(&home_for_scope, &conversation)?
                        else {
                            return Ok(None);
                        };
                        if scope.worktree_path.is_none() {
                            return Ok(None);
                        }
                        let applies = match from.as_deref() {
                            Some(old) => scope.worktree_branch.as_deref() == Some(old),
                            None => true,
                        };
                        if !applies {
                            return Ok(None);
                        }
                        scope.worktree_branch = Some(name);
                        Ok(Some(state.store.set_scope(&home_for_scope, &scope)?))
                    })
                    .await?;
                    if let Some(scope) = updated
                        && let Value::Object(ref mut map) = value
                    {
                        map.insert(
                            "workspaceGeneration".into(),
                            json!(scope.workspace_generation),
                        );
                    }
                }
                value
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
                            .and_then(|p| p.remove("workspaceId"))
                            .context("missing workspaceId")?;
                        let home = home.as_str().context("invalid workspaceId")?;
                        state.store.get_home(home)?;
                        let mut result = state.scheduler.rpc(home, &method, params)?;
                        if method == "attention.list" {
                            result["results"] = json!(state.store.recent_results(home)?);
                            result["horizon"] = json!(state.store.get_horizon(home)?);
                        }
                        return Ok(result);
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
            let workspace_id = sessions
                .permission_decision(&id, &request_id, option_id)
                .await?;
            {
                database(db, move |state| {
                    state.store.clear_horizon(&workspace_id)?;
                    Ok(())
                })
                .await?;
            }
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
            workspace_id,
            conversation_id,
            agent_id,
            text,
            model,
            config,
            mode,
            workspace_generation: requested_generation,
        } => {
            let mut workspace_generation = requested_generation;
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
            let _admission = sessions.task_guard().await;
            ensure!(
                !sessions
                    .active_runs(&workspace_id, None)
                    .iter()
                    .any(|run| run.id == id),
                "run id already exists: {id}"
            );
            let _binding = sessions
                .binding_guard(&workspace_id, &conversation_id)
                .await;
            if let Some(scope) = ensure_task_isolation(
                db,
                sessions,
                &workspace_id,
                &conversation_id,
                &agent_id,
                requested_generation,
            )
            .await?
            {
                workspace_generation = Some(u64::from(scope.workspace_generation));
            }
            let prepared = {
                let (home, conversation, agent_id, text) = (
                    workspace_id.clone(),
                    conversation_id.clone(),
                    agent_id.clone(),
                    text.clone(),
                );
                database(db, move |state| {
                    let store = &state.store;
                    let line = store.get_line(&home, &conversation)?;
                    let profile = store.get_agent(&home, &agent_id)?;
                    let scope = store.get_scope(&home, &conversation)?;
                    let generation = scope
                        .as_ref()
                        .map_or(0, |s| u64::from(s.workspace_generation));
                    ensure!(
                        workspace_generation.unwrap_or(0) == generation,
                        ScopeChanged("reload before prompting")
                    );
                    let root = target::conversation_root(store, &home, &conversation, &profile)?;
                    let model = model
                        .or_else(|| scope.as_ref().and_then(|scope| scope.model.clone()))
                        .or_else(|| profile.model.clone());
                    let mut agent_text = agent_prompt_text(store, &home, &line, &text)?;
                    if let Some(context) = crate::prompt::reference_prompt_context(
                        store,
                        &home,
                        scope
                            .as_ref()
                            .map(|value| value.reference_projects.as_slice())
                            .unwrap_or(&[]),
                    )? {
                        agent_text = format!("{context}\n{agent_text}");
                    }
                    let cwd = root.to_string_lossy().into_owned();
                    let session_id = store.agent_session(&home, &conversation, &agent_id, &cwd)?;
                    let mut read_only_roots = Vec::new();
                    for reference in scope.iter().flat_map(|s| &s.reference_projects) {
                        let project = store.get_project(&home, &reference.project_id)?;
                        let path = PathBuf::from(project.path)
                            .canonicalize()
                            .context("reference directory unavailable")?;
                        if reference.access == "read_only" {
                            ensure!(
                                !root.canonicalize()?.starts_with(&path),
                                "read-only reference contains the execution directory"
                            );
                            read_only_roots.push(path);
                        }
                    }
                    let runtime = target::runtime_agent(&profile, root, read_only_roots)?;
                    Ok((runtime, agent_text, model, session_id))
                })
                .await?
            };
            let (runtime, agent_text, model, session_id) = prepared;
            let checkout = runtime.cwd.clone();
            let baseline = spawn_blocking(move || -> Result<_> {
                if !workspace::git_repo(&checkout)? {
                    return Ok(None);
                }
                let snapshot = workspace::git_snapshot(&checkout)?;
                Ok(Some((
                    checkout,
                    snapshot["rev"]
                        .as_str()
                        .context("invalid Git baseline")?
                        .to_owned(),
                )))
            })
            .await?
            .unwrap_or_else(|error| {
                eprintln!("Run baseline unavailable: {error}");
                None
            });
            let created = {
                let (home, conversation, agent_id, text, id_for_run) = (
                    workspace_id.clone(),
                    conversation_id.clone(),
                    agent_id.clone(),
                    text.clone(),
                    id.clone(),
                );
                let model_for_store = model.clone();
                database(db, move |state| {
                    // Git baseline collection can cross wrapAt after a queue claim.
                    let horizon = state.store.get_horizon(&home)?;
                    if origin == Origin::Queue {
                        ensure!(
                            !horizon.as_ref().is_some_and(|h| h.is_wrapped()),
                            "horizon-wrap"
                        );
                    } else if horizon.is_some() {
                        state.store.clear_horizon(&home)?;
                    }
                    state.store.begin_run(
                        &home,
                        &id_for_run,
                        &conversation,
                        &agent_id,
                        model_for_store.as_deref(),
                        &text,
                    )?;
                    Ok(horizon)
                })
                .await
            };
            let horizon = created?;
            let agent_text = match (
                origin,
                horizon
                    .as_ref()
                    .and_then(crate::prompt::horizon_prompt_context),
            ) {
                (Origin::Queue, Some(context)) => format!("{context}\n{agent_text}"),
                _ => agent_text,
            };
            let mut events = match sessions
                .prompt_with_session(
                    workspace_id.clone(),
                    conversation_id.clone(),
                    agent_id.clone(),
                    runtime,
                    id.clone(),
                    agent_text,
                    session_id,
                    model.clone(),
                    configs,
                    mode,
                )
                .await
            {
                Ok(events) => events,
                Err(error) => {
                    // The agent never started, so compensate the persisted intent
                    // instead of leaving a phantom user message and pending run.
                    let discard = {
                        let (home, run) = (workspace_id.clone(), id.clone());
                        database(db, move |state| Ok(state.store.discard_run(&home, &run)?)).await
                    };
                    if let Err(discard_error) = discard {
                        eprintln!("Failed to discard rejected run: {discard_error:#}");
                        let failure = format!("failed to start agent: {error:#}");
                        if let Err(persist_error) = settle_run(
                            db,
                            &workspace_id,
                            &id,
                            RunStatus::Failed,
                            Some(&failure),
                            "",
                            &[],
                            None,
                            None,
                        )
                        .await
                        {
                            eprintln!("Failed to persist run start failure: {persist_error:#}");
                        }
                    }
                    return Err(error);
                }
            };
            let (db, reply, sessions) = (db.clone(), reply.clone(), sessions.clone());
            let (workspace_id, id) = (workspace_id.clone(), id.clone());
            tokio::spawn(async move {
                let mut output = String::new();
                let mut pending_text = String::new();
                let mut tools: Vec<Value> = Vec::new();
                let mut plan: Option<Vec<Value>> = None;
                let mut tools_dirty = false;
                let mut plan_dirty = false;
                let mut seq = 0;
                let mut forwarding = true;
                let mut last_flush = Instant::now();
                let mut last_checkpoint = Instant::now();
                loop {
                    let event = match tokio::time::timeout(RUN_FLUSH_INTERVAL, events.recv()).await
                    {
                        Ok(Some(event)) => Some(event),
                        Ok(None) => {
                            // A bounded subscription can close under load. Never persist a partial reply as complete.
                            match sessions.resume(&id, seq).await {
                                Ok(next) => {
                                    events = next;
                                    continue;
                                }
                                Err(e) => {
                                    eprintln!("Failed to recover response: {e:#}");
                                    if let Err(persist_error) = settle_run(
                                        &db,
                                        &workspace_id,
                                        &id,
                                        RunStatus::Failed,
                                        Some("response stream interrupted"),
                                        &output,
                                        &tools,
                                        plan.as_deref(),
                                        None,
                                    )
                                    .await
                                    {
                                        eprintln!(
                                            "Failed to persist interrupted run: {persist_error:#}"
                                        );
                                    }
                                    if forwarding {
                                        let _ = reply
                                            .send(error(&id, "response stream interrupted"))
                                            .await;
                                    }
                                    return;
                                }
                            }
                        }
                        Err(_) => None,
                    };
                    if let Some(event) = event {
                        let Some(event_seq) = events::seq(&event) else {
                            eprintln!("Session emitted an event without a sequence number");
                            if let Err(persist_error) = settle_run(
                                &db,
                                &workspace_id,
                                &id,
                                RunStatus::Failed,
                                Some("response stream interrupted"),
                                &output,
                                &tools,
                                plan.as_deref(),
                                None,
                            )
                            .await
                            {
                                eprintln!("Failed to persist interrupted run: {persist_error:#}");
                            }
                            if forwarding {
                                let _ = reply.send(error(&id, "response stream interrupted")).await;
                            }
                            return;
                        };
                        seq = event_seq;
                        let terminal = events::is_terminal_frame(&event);
                        let frame_type = event.get("type").and_then(Value::as_str).unwrap_or("");
                        let mut final_state: Option<(RunStatus, Option<String>, bool)> = None;
                        match frame_type {
                            "delta" => {
                                if let Some(chunk) = events::delta_text(&event) {
                                    output.push_str(chunk);
                                    pending_text.push_str(chunk);
                                }
                            }
                            "tool" => {
                                merge_tool_snapshot(&mut tools, &event);
                                tools_dirty = true;
                            }
                            "plan" => {
                                plan = event.get("entries").and_then(Value::as_array).cloned();
                                plan_dirty = true;
                            }
                            "done" => {
                                final_state = Some((RunStatus::Completed, None, true));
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
                                final_state = Some((status, Some(message), false));
                            }
                            _ => {}
                        }
                        if let Some((status, failure, with_assistant)) = &final_state {
                            if let Some((root, rev)) = &baseline {
                                let (root, rev, home, run) =
                                    (root.clone(), rev.clone(), workspace_id.clone(), id.clone());
                                let capture = async {
                                    let evidence = spawn_blocking(move || {
                                        workspace::git_diff_ref(&root, &rev)
                                    })
                                    .await??;
                                    ensure!(
                                        evidence["truncated"] == false,
                                        "run patch exceeds capture budget"
                                    );
                                    let patch = evidence["patch"]
                                        .as_str()
                                        .context("missing patch")?
                                        .to_owned();
                                    if !patch.is_empty() {
                                        database(&db, move |state| {
                                            Ok(state.store.record_patch(&home, &run, &patch)?)
                                        })
                                        .await?;
                                    }
                                    Ok::<_, anyhow::Error>(())
                                }
                                .await;
                                if let Err(error) = capture {
                                    eprintln!("Run evidence unavailable: {error}");
                                }
                            }
                            let assistant = with_assistant
                                .then_some(output.as_str())
                                .filter(|text| !text.is_empty());
                            if let Err(persist_error) = settle_run(
                                &db,
                                &workspace_id,
                                &id,
                                *status,
                                failure.as_deref(),
                                &output,
                                &tools,
                                plan.as_deref(),
                                assistant,
                            )
                            .await
                            {
                                eprintln!("Failed to persist final run state: {persist_error:#}");
                                if *status == RunStatus::Completed {
                                    // Never report success when the terminal state was not stored.
                                    if let Err(recovery_error) = settle_run(
                                        &db,
                                        &workspace_id,
                                        &id,
                                        RunStatus::Failed,
                                        Some("failed to persist response"),
                                        &output,
                                        &tools,
                                        plan.as_deref(),
                                        None,
                                    )
                                    .await
                                    {
                                        eprintln!(
                                            "Failed to persist failed run state: {recovery_error:#}"
                                        );
                                    }
                                }
                                if forwarding {
                                    let message = if *status == RunStatus::Completed {
                                        "failed to persist response"
                                    } else {
                                        "failed to persist run state"
                                    };
                                    let _ = reply.send(error(&id, message)).await;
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
                                            .send(error_with_code(
                                                &run,
                                                error_codes::SUBSCRIBER_LAGGED,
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
                    if (!pending_text.is_empty() || tools_dirty || plan_dirty)
                        && last_flush.elapsed() >= RUN_FLUSH_INTERVAL
                    {
                        let tools_snapshot = tools_dirty.then_some(tools.as_slice());
                        let plan_snapshot = plan_dirty.then_some(&plan);
                        match persist_progress(
                            &db,
                            &workspace_id,
                            &id,
                            &pending_text,
                            tools_snapshot,
                            plan_snapshot,
                        )
                        .await
                        {
                            Ok(()) => {
                                pending_text.clear();
                                tools_dirty = false;
                                plan_dirty = false;
                            }
                            Err(persist_error) => {
                                eprintln!("Failed to persist run progress: {persist_error:#}");
                            }
                        }
                        last_flush = Instant::now();
                    }
                    if last_checkpoint.elapsed() >= RUN_CHECKPOINT_INTERVAL {
                        if let Err(checkpoint_error) =
                            checkpoint_progress(&db, &workspace_id, &id).await
                        {
                            eprintln!("Failed to checkpoint run progress: {checkpoint_error:#}");
                        }
                        last_checkpoint = Instant::now();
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
                method: "session.workspace".into(),
                params: json!({}),
            },
            &reply,
            Origin::Client,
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
        assert!(result["value"]["id"].is_string());
    }

    #[test]
    fn task_worktree_names_are_semantic_bounded_and_unique() {
        assert_eq!(
            task_slug("Refactor Session Store!"),
            "refactor-session-store"
        );
        assert_eq!(task_slug("优化启动速度"), "优化启动速度");
        assert!(task_slug(&"x".repeat(80)).len() <= 28);
        let one = task_identity("优化启动速度", "line_alpha_1111111111");
        let two = task_identity("优化启动速度", "line_beta_2222222222");
        assert!(one.starts_with("优化启动速度-"));
        assert_ne!(one, two);
        assert!(
            task_identity("Refactor Session Store", "line_alpha_1234567890")
                .starts_with("refactor-session-store-")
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
