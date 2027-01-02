//! Read-only user configuration inventory. Agent processes own loading, trust and authentication.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};

pub(crate) fn inventory(adapter: Option<&str>) -> Result<Value> {
    let Some(adapter) = adapter else {
        return Ok(json!({"mcpServers":[],"skills":[]}));
    };
    let home = std::env::home_dir().context("user home unavailable")?;
    let configured = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let config = configured("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
    let mut skills = Vec::new();
    let (path, key) = match adapter {
        "claude-code" => {
            let custom = configured("CLAUDE_CONFIG_DIR");
            skills.push(
                custom
                    .clone()
                    .unwrap_or_else(|| home.join(".claude"))
                    .join("skills"),
            );
            (
                custom.unwrap_or_else(|| home.clone()).join(".claude.json"),
                "mcpServers",
            )
        }
        "codex" => {
            let dir = configured("CODEX_HOME").unwrap_or_else(|| home.join(".codex"));
            skills.extend([
                dir.join("skills"),
                dir.join("skills/.system"),
                home.join(".agents/skills"),
            ]);
            (dir.join("config.toml"), "mcp_servers")
        }
        "goose" => {
            skills.push(config.join("goose/skills"));
            (config.join("goose/config.yaml"), "extensions")
        }
        "cursor" | "gemini" | "qwen" | "copilot" => {
            let dir = home.join(format!(".{adapter}"));
            skills.extend([dir.join("skills"), home.join(".agents/skills")]);
            let file = match adapter {
                "cursor" => "mcp.json",
                "copilot" => "mcp-config.json",
                _ => "settings.json",
            };
            (dir.join(file), "mcpServers")
        }
        _ => anyhow::bail!("unknown configuration adapter"),
    };
    scan(&path, key, &skills)
}

fn scan(path: &Path, key: &str, roots: &[PathBuf]) -> Result<Value> {
    let mut servers = BTreeSet::new();
    match fs::File::open(path) {
        Ok(file) => {
            const LIMIT: u64 = 4 * 1024 * 1024;
            ensure!(
                file.metadata()?.is_file(),
                "expected a user configuration file"
            );
            let mut text = String::new();
            file.take(LIMIT + 1).read_to_string(&mut text)?;
            ensure!(
                text.len() as u64 <= LIMIT,
                "user configuration exceeds 4 MiB"
            );
            // Parser errors can include complete source lines containing credentials.
            let config: Value = match key {
                "mcp_servers" => toml::from_str(&text)
                    .map_err(|_| anyhow::anyhow!("invalid Codex configuration"))?,
                "extensions" => serde_yaml_ng::from_str(&text)
                    .map_err(|_| anyhow::anyhow!("invalid Goose configuration"))?,
                "mcp" => json5::from_str(&text)
                    .map_err(|_| anyhow::anyhow!("invalid OpenCode configuration"))?,
                _ => serde_json::from_str(&text)
                    .map_err(|_| anyhow::anyhow!("invalid agent configuration"))?,
            };
            ensure!(config.is_object(), "invalid user configuration");
            if let Some(entries) = config.get(key) {
                for (name, entry) in entries.as_object().context("invalid server directory")? {
                    ensure!(entry.is_object(), "invalid server configuration");
                    if entry.get("enabled") == Some(&Value::Bool(false))
                        || entry["type"] == "builtin"
                    {
                        continue;
                    }
                    ensure!(
                        name.len() <= 128 && !name.chars().any(char::is_control),
                        "invalid server name"
                    );
                    servers.insert(name.clone());
                }
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut skills = BTreeSet::new();
    for root in roots {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        for entry in entries {
            let entry = entry?;
            if entry.path().join("SKILL.md").is_file() {
                skills.insert(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    ensure!(
        skills.len() <= 2048 && servers.len() <= 512,
        "agent inventory exceeds limits"
    );
    Ok(json!({"skills":skills,"mcpServers":servers}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exposes_only_user_names_without_resolving_credentials() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.toml");
        fs::write(&path,"[mcp_servers.local]\ncommand='sensitive'\ncwd='/custom'\n[mcp_servers.off]\nenabled=false").unwrap();
        let skills = tmp.path().join("skills");
        fs::create_dir_all(skills.join("review")).unwrap();
        fs::write(skills.join("review/SKILL.md"), "private instructions").unwrap();
        assert_eq!(
            scan(&path, "mcp_servers", &[skills]).unwrap(),
            json!({"skills":["review"],"mcpServers":["local"]})
        );
        fs::write(&path, "credential='sensitive").unwrap();
        let error = scan(&path, "mcp_servers", &[]).unwrap_err();
        assert!(!format!("{error:#}").contains("sensitive"));
    }
    #[test]
    fn excludes_project_servers_and_builtin_extensions() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("user");
        for (key, text) in [
            (
                "mcpServers",
                r#"{"mcpServers":{"local":{}},"projects":{"repo":{"mcpServers":{"untrusted":{}}}}}"#,
            ),
            ("mcp", "{mcp:{local:{type:'remote'},off:{enabled:false}}}"),
            (
                "extensions",
                "extensions:\n  local: { type: stdio }\n  dev: { type: builtin }",
            ),
        ] {
            fs::write(&path, text).unwrap();
            assert_eq!(
                scan(&path, key, &[]).unwrap()["mcpServers"],
                json!(["local"])
            );
        }
    }
}
