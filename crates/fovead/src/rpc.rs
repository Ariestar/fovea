use anyhow::{Context, Result, bail, ensure};
use fovea_store::{AgentProfile, Line, MergeRecord, MessageRole, RunRecord, Store};
use serde_json::{Value, json};

fn field<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("missing {key}"))
}

fn merge_json(merge: &MergeRecord) -> Value {
    json!({
        "id": merge.id,
        "sourceId": merge.source_line_id,
        "targetId": merge.target_line_id,
        "summary": merge.summary,
        "messageIds": merge.message_ids,
        "createdAt": merge.created_at,
    })
}

fn optional_string(params: &Value, key: &str) -> Result<Option<String>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => bail!("{key} must be a string or null"),
    }
}

fn string_array(params: &Value, key: &str) -> Result<Vec<String>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(value) => serde_json::from_value(value.clone())
            .with_context(|| format!("{key} must be an array of strings")),
    }
}

fn project_json(project: &fovea_store::Project) -> Value {
    json!({
        "id": project.id,
        "name": project.name,
        "path": project.path,
        "createdAt": project.created_at,
    })
}

fn agent_json(store: &Store, home: &str, agent: &AgentProfile) -> Result<Value> {
    let workspace = match &agent.project_id {
        Some(project_id) => {
            let project = store.get_project(home, project_id)?;
            json!({"name": project.name, "path": project.path})
        }
        None => Value::Null,
    };
    Ok(json!({
        "id": agent.id,
        "name": agent.name,
        "homeId": home,
        "model": agent.model,
        "permissionMode": agent.permission_mode,
        "projectId": agent.project_id,
        "executable": agent.executable,
        "args": agent.args,
        "workspace": workspace,
        "createdAt": agent.created_at,
    }))
}

fn line_json(store: &Store, home: &str, line: &Line) -> Result<Value> {
    let mut value = serde_json::to_value(line)?;
    let scope = store.get_scope(home, &line.id)?;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "projectId".into(),
            json!(scope.as_ref().and_then(|s| s.project_id.clone())),
        );
        object.insert(
            "worktreePath".into(),
            json!(scope.as_ref().and_then(|s| s.worktree_path.clone())),
        );
        object.insert(
            "worktreeBranch".into(),
            json!(scope.as_ref().and_then(|s| s.worktree_branch.clone())),
        );
        object.insert(
            "agentId".into(),
            json!(scope.as_ref().and_then(|s| s.agent_id.clone())),
        );
        object.insert(
            "model".into(),
            json!(scope.as_ref().and_then(|s| s.model.clone())),
        );
        object.insert(
            "permissionMode".into(),
            json!(scope.as_ref().and_then(|s| s.permission_mode.clone())),
        );
    }
    Ok(value)
}

fn run_json(run: &RunRecord) -> Result<Value> {
    Ok(json!({
        "id": run.id,
        "conversationId": run.line_id,
        "userMessageId": run.user_message_id,
        "assistantMessageId": run.assistant_message_id,
        "agentId": run.agent_id,
        "model": run.model,
        "permissionMode": run.permission_mode,
        "status": run.status.as_str(),
        "error": run.error,
        "text": run.text,
        "tools": serde_json::from_str::<Value>(&run.tools).context("stored tools JSON is invalid")?,
        "plan": match &run.plan {
            Some(plan) => serde_json::from_str::<Value>(plan).context("stored plan JSON is invalid")?,
            None => Value::Null,
        },
        "createdAt": run.created_at,
        "updatedAt": run.updated_at,
    }))
}

pub fn call(store: &mut Store, method: &str, params: Value) -> Result<Value> {
    ensure!(params.is_object(), "params must be an object");
    match method {
        "homes.list" => {
            let default = store.default_home()?;
            return Ok(Value::Array(
                store
                    .list_homes()
                    .iter()
                    .map(|h| json!({"id":h.id,"name":h.name,"isDefault":h.id==default.id}))
                    .collect(),
            ));
        }
        "homes.create" => {
            let home = store.create_home(field(&params, "name")?)?;
            return Ok(json!({"id":home.id,"name":home.name,"isDefault":false}));
        }
        _ => {}
    }
    if method == "agents.list" && params.get("homeId").is_none_or(Value::is_null) {
        let mut agents = Vec::new();
        for home in store.list_homes() {
            for agent in store.list_agents(&home.id)? {
                agents.push(agent_json(store, &home.id, &agent)?);
            }
        }
        return Ok(Value::Array(agents));
    }
    let home = field(&params, "homeId")?;
    store.get_home(home)?;
    match method {
        "homes.setDefault" => {
            store.set_default_home(home)?;
            Ok(Value::Null)
        }
        "projects.list" => Ok(Value::Array(
            store
                .list_projects(home)?
                .iter()
                .map(project_json)
                .collect(),
        )),
        "projects.create" => {
            let name = field(&params, "name")?;
            let path = field(&params, "path")?;
            ensure!(
                std::path::Path::new(path).is_absolute() && std::path::Path::new(path).is_dir(),
                "project path must be an existing absolute directory"
            );
            let project = store.create_project(home, name, path)?;
            Ok(project_json(&project))
        }
        "projects.delete" => {
            store.delete_project(home, field(&params, "projectId")?)?;
            Ok(Value::Null)
        }
        "agents.list" => {
            let mut agents = Vec::new();
            for agent in store.list_agents(home)? {
                agents.push(agent_json(store, home, &agent)?);
            }
            Ok(Value::Array(agents))
        }
        "agents.create" | "agents.update" => {
            let executable = field(&params, "executable")?;
            ensure!(
                std::path::Path::new(executable).is_absolute()
                    && std::path::Path::new(executable).is_file(),
                "agent executable must be an existing absolute file"
            );
            let args = string_array(&params, "args")?;
            let project_id = optional_string(&params, "projectId")?;
            let model = optional_string(&params, "model")?;
            let permission_mode =
                optional_string(&params, "permissionMode")?.unwrap_or_else(|| "ask".to_string());
            let name = field(&params, "name")?;
            let agent = if method == "agents.create" {
                store.create_agent(
                    home,
                    None,
                    name,
                    executable,
                    &args,
                    project_id.as_deref(),
                    model.as_deref(),
                    &permission_mode,
                )?
            } else {
                store.update_agent(
                    home,
                    field(&params, "agentId")?,
                    name,
                    executable,
                    &args,
                    project_id.as_deref(),
                    model.as_deref(),
                    &permission_mode,
                )?
            };
            Ok(agent_json(store, home, &agent)?)
        }
        "agents.delete" => {
            store.delete_agent(home, field(&params, "agentId")?)?;
            Ok(Value::Null)
        }
        "conversations.list" => {
            let mut lines = Vec::new();
            for line in store.list_lines(home)? {
                lines.push(line_json(store, home, &line)?);
            }
            Ok(Value::Array(lines))
        }
        "conversations.create" => {
            let title = field(&params, "title")?;
            let line = if params.get("parentId").is_some() {
                let parent = field(&params, "parentId")?;
                let ids: Vec<String> = params
                    .get("messageIds")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()?
                    .unwrap_or_default();
                store.fork_line(home, parent, title, &ids)?
            } else {
                ensure!(params.get("messageIds").is_none(), "context needs a parent");
                store.create_line(home, title)?
            };
            line_json(store, home, &line)
        }
        "messages.list" => {
            let line = store.get_line(home, field(&params, "conversationId")?)?;
            let mut messages = Vec::new();
            if let Some(parent) = line
                .parent_line_id
                .filter(|_| !line.selected_message_ids.is_empty())
            {
                let mut source: std::collections::HashMap<_, _> = store
                    .list_messages(home, &parent)?
                    .into_iter()
                    .map(|m| (m.id.clone(), m))
                    .collect();
                for id in &line.selected_message_ids {
                    messages.push(source.remove(id).context("missing source message")?);
                }
            }
            messages.extend(store.list_messages(home, &line.id)?);
            Ok(Value::Array(
                messages
                    .into_iter()
                    .map(|m| json!({"id":m.id,"role":m.role.as_str(),"text":m.content}))
                    .collect(),
            ))
        }
        "messages.add" => {
            let m = store.add_message(
                home,
                field(&params, "conversationId")?,
                MessageRole::User,
                field(&params, "text")?,
            )?;
            Ok(json!({"id":m.id,"role":m.role.as_str(),"text":m.content}))
        }
        "runs.list" => {
            let line_id = field(&params, "conversationId")?;
            store.get_line(home, line_id)?;
            let mut runs = Vec::new();
            for run in store.list_runs(home, line_id)? {
                runs.push(run_json(&run)?);
            }
            Ok(Value::Array(runs))
        }
        "conversations.merge" => {
            let summary = field(&params, "summary")?;
            let message_ids: Vec<String> = match params.get("messageIds") {
                None | Some(Value::Null) => Vec::new(),
                Some(value) => serde_json::from_value(value.clone())
                    .context("messageIds must be an array of strings")?,
            };
            let merge = store.merge_line(
                home,
                field(&params, "sourceId")?,
                field(&params, "targetId")?,
                summary,
                &message_ids,
            )?;
            Ok(json!({"merge": merge_json(&merge)}))
        }
        "conversations.merges" => {
            let conversation_id = match params.get("conversationId") {
                None | Some(Value::Null) => None,
                Some(_) => Some(field(&params, "conversationId")?),
            };
            let merges = store.list_merges(home, conversation_id)?;
            Ok(json!({
                "merges": merges.iter().map(merge_json).collect::<Vec<_>>()
            }))
        }
        _ => bail!("unknown method"),
    }
}
