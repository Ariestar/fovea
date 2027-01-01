use crate::adapters::{discover_agents_in, interactive_program};
use anyhow::{Context, Result, bail, ensure};
use fovea_store::{
    AgentProfile, ConversationScope, Line, MergeRecord, MessageRole, RunRecord, Store,
};
use serde_json::{Value, json};

use crate::history;
use crate::params::{optional_string, required_string as field};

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
        "adapter": crate::adapters::preset_id_for(std::path::Path::new(&agent.executable)),
        "interactive": interactive_program(&agent.executable).is_some(),
        "args": agent.args,
        "workspace": workspace,
        "createdAt": agent.created_at,
    }))
}

fn line_json_with_scope(line: &Line, scope: Option<&ConversationScope>) -> Result<Value> {
    let mut value = serde_json::to_value(line)?;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "projectId".into(),
            json!(scope.and_then(|s| s.project_id.clone())),
        );
        object.insert(
            "worktreePath".into(),
            json!(scope.and_then(|s| s.worktree_path.clone())),
        );
        object.insert(
            "worktreeBranch".into(),
            json!(scope.and_then(|s| s.worktree_branch.clone())),
        );
        object.insert(
            "referenceProjects".into(),
            json!(scope.map_or_else(Vec::new, |s| s.reference_projects.clone())),
        );
        object.insert(
            "agentId".into(),
            json!(scope.and_then(|s| s.agent_id.clone())),
        );
        object.insert("model".into(), json!(scope.and_then(|s| s.model.clone())));
        object.insert(
            "permissionMode".into(),
            json!(scope.and_then(|s| s.permission_mode.clone())),
        );
        object.insert(
            "workspaceGeneration".into(),
            json!(scope.map_or(0, |s| s.workspace_generation)),
        );
    }
    Ok(value)
}

fn line_json(store: &Store, home: &str, line: &Line) -> Result<Value> {
    let scope = store.get_scope(home, &line.id)?;
    line_json_with_scope(line, scope.as_ref())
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

fn push_page_item(kept: &mut Vec<Value>, used: &mut usize, item: Value) -> Result<bool> {
    let size = history::json_bytes(&item)?;
    if !kept.is_empty()
        && used.saturating_add(size).saturating_add(1) > history::PAGE_ITEM_BUDGET_BYTES
    {
        return Ok(false);
    }
    *used = used.saturating_add(size).saturating_add(1);
    kept.push(item);
    Ok(true)
}

fn page_value(newest_first: Vec<Value>, fetched_len: usize, start: usize) -> Value {
    let mut items = newest_first;
    items.reverse();
    let dropped = fetched_len.saturating_sub(items.len());
    let first = start.saturating_add(dropped);
    let has_more = first > 0;
    json!({
        "items": items,
        "before": has_more.then(|| history::encode_cursor(first)),
        "hasMore": has_more,
    })
}

fn message_page_item(message: &fovea_store::Message) -> Result<Value> {
    let full = json!({"id":message.id,"role":message.role.as_str(),"text":message.content});
    if history::json_bytes(&full)? <= history::MAX_INLINE_ITEM_BYTES {
        return Ok(full);
    }
    let total_chars = message.content.chars().count();
    Ok(json!({
        "id": message.id,
        "role": message.role.as_str(),
        "text": "",
        "truncated": true,
        "contentRef": {
            "kind": "message",
            "messageId": message.id,
            "totalChars": total_chars,
            "chunkChars": history::CONTENT_CHUNK_CHARS,
        },
    }))
}

fn run_page_item(run: &RunRecord) -> Result<Value> {
    let full = run_json(run)?;
    if history::json_bytes(&full)? <= history::MAX_INLINE_ITEM_BYTES {
        return Ok(full);
    }
    let total_chars = history::json_chars(&full)?;
    Ok(json!({
        "id": run.id,
        "conversationId": run.line_id,
        "userMessageId": run.user_message_id,
        "assistantMessageId": run.assistant_message_id,
        "agentId": run.agent_id,
        "model": run.model,
        "permissionMode": run.permission_mode,
        "status": run.status.as_str(),
        "error": run.error.as_deref().filter(|error| error.chars().count() <= 2048),
        "text": "",
        "tools": [],
        "plan": null,
        "createdAt": run.created_at,
        "updatedAt": run.updated_at,
        "truncated": true,
        "contentRef": {
            "kind": "run",
            "runId": run.id,
            "totalChars": total_chars,
            "chunkChars": history::CONTENT_CHUNK_CHARS,
        },
    }))
}

fn search_snippet(content: &str, query: &str, max_chars: usize) -> String {
    let trimmed = content.trim();
    let total = trimmed.chars().count();
    if total <= max_chars {
        return trimmed.to_owned();
    }
    let lower = trimmed.to_lowercase();
    let needle = query.to_lowercase();
    let start = lower
        .find(&needle)
        .map(|byte_pos| lower[..byte_pos].chars().count().saturating_sub(30))
        .unwrap_or(0);
    let mut snippet: String = trimmed.chars().skip(start).take(max_chars).collect();
    if start > 0 {
        snippet.insert(0, '…');
    }
    if start + max_chars < total {
        snippet.push('…');
    }
    snippet
}

/// Rewrites legacy Home ids in sidecar attention metadata into the single workspace.
pub fn consolidate_attention_metadata(data_root: &std::path::Path, canonical: &str) -> Result<()> {
    for file in ["attention_deadlines.json", "attention_leases.json"] {
        let path = data_root.join(file);
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let map: serde_json::Map<String, Value> = serde_json::from_slice(&bytes)
            .with_context(|| format!("reading {}", path.display()))?;
        let mut next = serde_json::Map::new();
        for (_, mut value) in map {
            let instruction = value
                .get("instructionId")
                .and_then(Value::as_str)
                .context("attention metadata is missing instructionId")?
                .to_owned();
            if let Some(object) = value.as_object_mut() {
                object.insert("homeId".into(), Value::String(canonical.to_owned()));
            }
            next.insert(format!("{canonical}:{instruction}"), value);
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&Value::Object(next))?)?;
        std::fs::rename(&tmp, &path)?;
    }
    let receipts = data_root.join("attention_receipts.json");
    if let Ok(bytes) = std::fs::read(&receipts) {
        let mut list: Vec<Value> = serde_json::from_slice(&bytes)
            .with_context(|| format!("reading {}", receipts.display()))?;
        let mut seen = std::collections::HashSet::new();
        list.retain_mut(|item| {
            let Some(object) = item.as_object_mut() else {
                return false;
            };
            object.insert("homeId".into(), Value::String(canonical.to_owned()));
            let key = (
                object
                    .get("instructionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                object
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                object.get("version").and_then(Value::as_i64).unwrap_or(0),
            );
            seen.insert(key)
        });
        let tmp = receipts.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&list)?)?;
        std::fs::rename(&tmp, &receipts)?;
    }
    Ok(())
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
        "homes.export" => {
            let home = field(&params, "homeId")?;
            store.get_home(home)?;
            let file = params
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty());
            let out_path = if let Some(path) = file {
                ensure!(
                    std::path::Path::new(path).is_absolute(),
                    "export path must be absolute"
                );
                std::path::PathBuf::from(path)
            } else {
                let dir = store.data_root().join("exports");
                std::fs::create_dir_all(&dir)?;
                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_millis())
                    .unwrap_or(0);
                dir.join(format!("fovea-{home}-{stamp}.fovea.json"))
            };
            let summary = store.export_home(home, &out_path)?;
            return Ok(json!({
                "path": summary.path.display().to_string(),
                "lines": summary.lines,
                "messages": summary.messages,
                "merges": summary.merges,
                "bytes": summary.bytes,
            }));
        }
        _ => {}
    }
    if method == "attention.deadline.put" {
        let home = field(&params, "homeId")?.trim().to_owned();
        let instruction = field(&params, "instructionId")?.trim().to_owned();
        let deadline = params
            .get("deadlineAt")
            .and_then(Value::as_i64)
            .context("deadlineAt must be an integer")?;
        ensure!(
            !home.is_empty() && !instruction.is_empty(),
            "invalid attention deadline"
        );
        let path = store.data_root().join("attention_deadlines.json");
        let mut map: serde_json::Map<String, Value> = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        map.insert(
            format!("{home}:{instruction}"),
            json!({"homeId":home,"instructionId":instruction,"deadlineAt":deadline}),
        );
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&Value::Object(map))?)?;
        std::fs::rename(&tmp, &path)?;
        return Ok(Value::Null);
    }
    if method == "attention.deadline.list" {
        let home = field(&params, "homeId")?.trim();
        let path = store.data_root().join("attention_deadlines.json");
        let map: serde_json::Map<String, Value> = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        return Ok(Value::Array(
            map.into_values()
                .filter(|v| v.get("homeId").and_then(Value::as_str) == Some(home))
                .collect(),
        ));
    }
    if method == "attention.lease.acquire"
        || method == "attention.lease.release"
        || method == "attention.lease.list"
    {
        let path = store.data_root().join("attention_leases.json");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let mut map: serde_json::Map<String, Value> = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        map.retain(|_, v| {
            v.get("expiresAt")
                .and_then(Value::as_i64)
                .is_some_and(|exp| exp > now)
        });
        if method == "attention.lease.list" {
            let home = field(&params, "homeId")?.trim();
            return Ok(Value::Array(
                map.into_values()
                    .filter(|v| v.get("homeId").and_then(Value::as_str) == Some(home))
                    .collect(),
            ));
        }
        let home = field(&params, "homeId")?.trim().to_owned();
        let instruction = field(&params, "instructionId")?.trim().to_owned();
        let client = field(&params, "clientId")?.trim().to_owned();
        ensure!(
            !home.is_empty() && !instruction.is_empty() && !client.is_empty(),
            "invalid attention lease"
        );
        let key = format!("{home}:{instruction}");
        if method == "attention.lease.release" {
            if let Some(value) = map.get(&key) {
                ensure!(
                    value.get("clientId").and_then(Value::as_str) == Some(client.as_str()),
                    "lease belongs to another client"
                );
                map.remove(&key);
                let tmp = path.with_extension("json.tmp");
                std::fs::write(&tmp, serde_json::to_vec(&Value::Object(map))?)?;
                std::fs::rename(&tmp, &path)?;
            }
            return Ok(Value::Null);
        }
        let ttl = params
            .get("ttlMs")
            .and_then(Value::as_i64)
            .unwrap_or(30_000)
            .clamp(1_000, 300_000);
        if let Some(existing) = map.get(&key)
            && existing.get("clientId").and_then(Value::as_str) != Some(client.as_str())
        {
            bail!("attention item is leased by another client");
        }
        let lease = json!({"homeId":home,"instructionId":instruction,"clientId":client,"expiresAt":now + ttl});
        map.insert(key, lease.clone());
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&Value::Object(map))?)?;
        std::fs::rename(&tmp, &path)?;
        return Ok(lease);
    }
    if method == "attention.receipt.put" {
        let home = field(&params, "homeId")?.trim().to_owned();
        let instruction = field(&params, "instructionId")?.trim().to_owned();
        let action = field(&params, "action")?.trim().to_owned();
        let version = params.get("version").and_then(Value::as_i64).unwrap_or(0);
        ensure!(
            !home.is_empty() && !instruction.is_empty() && !action.is_empty(),
            "invalid attention receipt"
        );
        ensure!(
            home.len() <= 200 && instruction.len() <= 200 && action.len() <= 120,
            "attention receipt too long"
        );
        let path = store.data_root().join("attention_receipts.json");
        let mut list: Vec<Value> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        if !list.iter().any(|item| {
            item.get("homeId").and_then(Value::as_str) == Some(home.as_str())
                && item.get("instructionId").and_then(Value::as_str) == Some(instruction.as_str())
                && item.get("action").and_then(Value::as_str) == Some(action.as_str())
                && item.get("version").and_then(Value::as_i64) == Some(version)
        }) {
            list.push(json!({
                "id": uuid::Uuid::new_v4().simple().to_string(),
                "homeId": home,
                "instructionId": instruction,
                "action": action,
                "version": version,
            }));
            if list.len() > 2000 {
                let overflow = list.len() - 2000;
                list.drain(0..overflow);
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec(&list)?)?;
            std::fs::rename(&tmp, &path)?;
        }
        return Ok(Value::Array(list));
    }
    if method == "attention.receipt.list" {
        let home = field(&params, "homeId")?.trim();
        let path = store.data_root().join("attention_receipts.json");
        let list: Vec<Value> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        return Ok(Value::Array(
            list.into_iter()
                .filter(|item| item.get("homeId").and_then(Value::as_str) == Some(home))
                .collect(),
        ));
    }
    if method == "runDiff.put" {
        let run_id = field(&params, "runId")?.trim().to_owned();
        let rev = field(&params, "rev")?.trim().to_owned();
        ensure!(!run_id.is_empty() && run_id.len() <= 200, "invalid run id");
        ensure!(
            !rev.is_empty() && rev.len() <= 80,
            "invalid run snapshot revision"
        );
        let target = params.get("params").cloned().unwrap_or_else(|| json!({}));
        ensure!(target.is_object(), "snapshot target must be an object");
        let path = store.data_root().join("run_snapshots.json");
        let mut map: serde_json::Map<String, Value> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        map.insert(run_id, json!({ "rev": rev, "params": target }));
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&Value::Object(map))?)?;
        std::fs::rename(&tmp, &path)?;
        return Ok(Value::Null);
    }
    if method == "runDiff.get" {
        let run_id = field(&params, "runId")?.trim();
        ensure!(!run_id.is_empty() && run_id.len() <= 200, "invalid run id");
        let path = store.data_root().join("run_snapshots.json");
        let map: serde_json::Map<String, Value> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        return Ok(map.get(run_id).cloned().unwrap_or(Value::Null));
    }
    if method == "homes.import" {
        let path = field(&params, "path")?.trim();
        ensure!(!path.is_empty(), "import path must not be empty");
        ensure!(
            std::path::Path::new(path).is_absolute(),
            "import path must be absolute"
        );
        let summary = store.import_home_into(path)?;
        return Ok(json!({
            "home": {"id": summary.home.id, "name": summary.home.name, "isDefault": summary.became_default},
            "defaultHomeId": summary.default_home_id,
            "becameDefault": summary.became_default,
        }));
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
        "projects.probe" => {
            let project = store.get_project(home, field(&params, "projectId")?)?;
            let exists = std::path::Path::new(&project.path).is_dir();
            Ok(json!({
                "projectId": project.id,
                "name": project.name,
                "path": project.path,
                "exists": exists,
                "ok": exists,
                "detail": if exists { Value::Null } else { json!("project directory not found") },
            }))
        }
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
        "agents.discover" => {
            let path = std::env::var_os("PATH").unwrap_or_default();
            Ok(Value::Array(discover_agents_in(&path)))
        }
        "agents.delete" => {
            store.delete_agent(home, field(&params, "agentId")?)?;
            Ok(Value::Null)
        }
        "conversations.list" => {
            let lines = store.list_lines_with_scopes(home)?;
            let mut values = Vec::with_capacity(lines.len());
            for (line, scope) in lines {
                values.push(line_json_with_scope(&line, scope.as_ref())?);
            }
            Ok(Value::Array(values))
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
        "conversations.rename" => {
            let title = field(&params, "title")?;
            let line = store.rename_line(home, field(&params, "conversationId")?, title)?;
            line_json(store, home, &line)
        }
        "conversations.search" => {
            let query = field(&params, "query")?.trim();
            ensure!(
                !query.is_empty() && query.chars().count() <= 200,
                "query must be 1..200 characters"
            );
            let hits = store.search_messages(home, query, 20)?;
            Ok(Value::Array(
                hits.into_iter()
                    .map(|hit| {
                        json!({
                            "conversationId": hit.conversation_id,
                            "messageId": hit.message_id,
                            "title": hit.line_title,
                            "role": hit.role.as_str(),
                            "snippet": search_snippet(&hit.content, query, 160),
                        })
                    })
                    .collect(),
            ))
        }
        "messages.list" => {
            let conversation_id = field(&params, "conversationId")?;
            let request = history::page_request(&params)?;
            let page =
                store.message_history_page(home, conversation_id, request.before, request.limit)?;
            let mut kept = Vec::new();
            let mut used = 0usize;
            for message in page.items.iter().rev() {
                let item = message_page_item(message)?;
                if !push_page_item(&mut kept, &mut used, item)? {
                    break;
                }
            }
            Ok(page_value(kept, page.items.len(), page.start))
        }
        "messages.content" => {
            let conversation_id = field(&params, "conversationId")?;
            let message_id = field(&params, "messageId")?;
            let request = history::content_request(&params)?;
            let message = store.message_history_message(home, conversation_id, message_id)?;
            let chunk = history::chunk_text(&message.content, request.offset, request.limit);
            Ok(json!({
                "id": message.id,
                "role": message.role.as_str(),
                "text": chunk.text,
                "offset": chunk.offset,
                "nextOffset": chunk.next_offset,
                "totalChars": chunk.total_chars,
            }))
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
            let request = history::page_request(&params)?;
            let page = store.run_history_page(home, line_id, request.before, request.limit)?;
            let mut kept = Vec::new();
            let mut used = 0usize;
            for run in page.items.iter().rev() {
                let item = run_page_item(run)?;
                if !push_page_item(&mut kept, &mut used, item)? {
                    break;
                }
            }
            Ok(page_value(kept, page.items.len(), page.start))
        }
        "runs.content" => {
            let line_id = field(&params, "conversationId")?;
            let run_id = field(&params, "runId")?;
            let request = history::content_request(&params)?;
            let run = store.get_run(home, line_id, run_id)?;
            let full = run_json(&run)?;
            let serialized = serde_json::to_string(&full)?;
            let chunk = history::chunk_text(&serialized, request.offset, request.limit);
            Ok(json!({
                "runId": run.id,
                "text": chunk.text,
                "offset": chunk.offset,
                "nextOffset": chunk.next_offset,
                "totalChars": chunk.total_chars,
            }))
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

#[cfg(test)]
mod tests {
    use super::discover_agents_in;
    use serde_json::json;

    #[test]
    fn discovers_known_acp_adapters_on_path() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("claude-agent-acp.exe");
        std::fs::write(&bin, b"stub").unwrap();
        let opencode = dir.path().join("opencode.exe");
        std::fs::write(&opencode, b"stub").unwrap();
        let path = std::env::join_paths([dir.path()]).unwrap();
        let found = discover_agents_in(&path);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0]["id"], "claude-code");
        assert_eq!(found[0]["name"], "Claude Code");
        assert_eq!(found[0]["executable"], bin.to_string_lossy().as_ref());
        assert_eq!(found[0]["args"], json!([]));
        assert_eq!(found[1]["id"], "opencode");
        assert_eq!(found[1]["name"], "OpenCode");
        assert_eq!(found[1]["args"], json!(["acp"]));

        let empty = tempfile::tempdir().unwrap();
        let none = discover_agents_in(&std::env::join_paths([empty.path()]).unwrap());
        assert!(none.is_empty());
    }
}
