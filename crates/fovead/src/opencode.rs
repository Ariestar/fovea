//! Read OpenCode v2 catalogs without creating a session.

use std::{path::Path, process::Stdio, time::Duration};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use tokio::{process::Command, time};

pub(crate) async fn inspect(executable: &Path, cwd: Option<&Path>) -> Result<Value> {
    let list = |resource| fetch_catalog(executable, cwd, resource);
    // A cold server returns 200 with empty catalogs until built-in agents load.
    let mut agents = list("agent").await?;
    for delay in [250, 500, 1000] {
        if !matches!(&agents, Some(rows) if rows.is_empty()) {
            break;
        }
        time::sleep(Duration::from_millis(delay)).await;
        agents = list("agent").await?;
    }
    let (commands, models, servers, skills) =
        tokio::try_join!(list("command"), list("model"), list("mcp"), list("skill"))?;
    let mut result = json!({});
    for (field, rows) in [
        ("commands", commands),
        ("models", models),
        ("modes", agents),
        ("mcpServers", servers),
        ("skills", skills),
    ] {
        if let Some(rows) = rows {
            result[field] = Value::Array(rows);
        }
    }
    ensure!(result != json!({}), "OpenCode v2 catalogs unavailable");
    Ok(result)
}

async fn fetch_catalog(
    executable: &Path,
    cwd: Option<&Path>,
    resource: &'static str,
) -> Result<Option<Vec<Value>>> {
    let mut command = Command::new(executable);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    command
        .args(["api", "GET"])
        .arg(format!("/api/{resource}"))
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = time::timeout(Duration::from_secs(10), command.output())
        .await
        .with_context(|| format!("OpenCode {resource} request timed out"))??;
    if !output.status.success() && output.stderr.starts_with(b"HTTP 404 ") {
        return Ok(None);
    }
    ensure!(
        output.status.success(),
        "OpenCode {resource} request failed ({})",
        output.status
    );
    let response: Value = serde_json::from_slice(&output.stdout)
        .with_context(|| format!("invalid OpenCode {resource} response"))?;
    let rows = response["data"]
        .as_array()
        .with_context(|| format!("missing OpenCode {resource} list"))?;
    Ok(Some(
        rows.iter()
            .filter_map(|row| metadata(resource, row))
            .collect(),
    ))
}

// Never forward raw records: models may include auth headers and skills contain full text.
fn metadata(resource: &str, row: &Value) -> Option<Value> {
    let name = row["name"].as_str()?;
    let description = row["description"].as_str().unwrap_or_default();
    match resource {
        "command" => Some(json!({"name": name, "description": description})),
        "model" if row["enabled"] == true => {
            let provider = row["providerID"].as_str()?;
            let id = row["id"].as_str()?;
            Some(json!({"value": format!("{provider}/{id}"), "name": name}))
        }
        "agent"
            if row["hidden"] == false
                && matches!(row["mode"].as_str(), Some("primary" | "all")) =>
        {
            let id = row["id"].as_str()?;
            Some(json!({"id": id, "name": name, "description": description}))
        }
        "mcp" | "skill" => Some(json!(name)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_only_selectable_metadata() {
        let model = json!({"providerID":"p", "id":"alias", "modelID":"base", "name":"Model", "enabled":true, "headers":{"Authorization":"private"}});
        assert_eq!(
            metadata("model", &model),
            Some(json!({"value":"p/alias", "name":"Model"}))
        );
        let skill = json!({"name":"review", "content":"private"});
        assert_eq!(metadata("skill", &skill), Some(json!("review")));
        let agent = json!({"id":"explore", "name":"Explore", "mode":"subagent", "hidden":false});
        assert_eq!(metadata("agent", &agent), None);
    }
}
