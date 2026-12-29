use anyhow::{Context, Result, bail, ensure};
use fovea_store::{MessageRole, Store};
use serde_json::{Value, json};

fn field<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("missing {key}"))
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
    let home = field(&params, "homeId")?;
    store.get_home(home)?;
    match method {
        "homes.setDefault" => {
            store.set_default_home(home)?;
            Ok(Value::Null)
        }
        "conversations.list" => Ok(serde_json::to_value(store.list_lines(home)?)?),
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
            Ok(serde_json::to_value(line)?)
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
        _ => bail!("unknown method"),
    }
}
