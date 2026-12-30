//! Reads each supported agent's own system-level configuration and maps its
//! MCP servers and skills into the ACP session. Each adapter follows the
//! native layout and precedence of the agent it launches; there is no
//! project-only generic config path.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use fovea_store::AgentProfile;
use serde_json::{Value, json};

type Env = HashMap<String, String>;
pub(crate) type Skill = (String, String, String);

const MAX_CONFIG_BYTES: u64 = 512 * 1024;
const MAX_SERVERS: usize = 64;
const MAX_SKILLS: usize = 256;

pub(crate) fn mcp_servers_for_agent(agent: &AgentProfile, cwd: &Path) -> Result<Vec<Value>> {
    let env: Env = std::env::vars().collect();
    let home = home_dir(&env)?;
    mcp_servers_with(
        &agent.id,
        Path::new(&agent.executable),
        Some(cwd),
        &home,
        &env,
    )
}

pub(crate) fn skills_for_agent(agent: &AgentProfile, cwd: &Path) -> Result<Vec<Skill>> {
    let env: Env = std::env::vars().collect();
    let home = home_dir(&env)?;
    skills_with(
        &agent.id,
        Path::new(&agent.executable),
        Some(cwd),
        &home,
        &env,
    )
}

/// Returns the adapter id and the system/project integrations discovered for
/// one stored agent. `cwd` is optional so settings can inspect an unbound agent.
pub(crate) fn integrations_for_agent(
    agent: &AgentProfile,
    cwd: Option<&Path>,
) -> Result<(Option<&'static str>, Vec<Value>, Vec<Skill>)> {
    let env: Env = std::env::vars().collect();
    let home = home_dir(&env)?;
    let executable = Path::new(&agent.executable);
    let adapter = adapter_for(&agent.id, executable);
    let servers = mcp_servers_with(&agent.id, executable, cwd, &home, &env)?;
    let skills = skills_with(&agent.id, executable, cwd, &home, &env)?;
    Ok((adapter, servers, skills))
}

fn home_dir(env: &Env) -> Result<PathBuf> {
    let value = if cfg!(windows) {
        env.get("USERPROFILE").or_else(|| env.get("HOME"))
    } else {
        env.get("HOME").or_else(|| env.get("USERPROFILE"))
    };
    value
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .context("cannot resolve the home directory for agent configuration")
}

fn env_path(env: &Env, key: &str) -> Option<PathBuf> {
    env.get(key)
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
}

fn adapter_for(profile_id: &str, executable: &Path) -> Option<&'static str> {
    fovead::adapters::preset_id_for(profile_id, executable)
}

fn mcp_servers_with(
    profile_id: &str,
    executable: &Path,
    cwd: Option<&Path>,
    home: &Path,
    env: &Env,
) -> Result<Vec<Value>> {
    let Some(kind) = adapter_for(profile_id, executable) else {
        return Ok(Vec::new());
    };
    let mut servers = BTreeMap::new();
    match kind {
        "claude-code" => claude_servers(&mut servers, cwd, home, env)?,
        "codex" => codex_servers(&mut servers, home, env)?,
        "opencode" => opencode_servers(&mut servers, cwd, home, env)?,
        "gemini" => {
            gemini_style_servers(&mut servers, &home.join(".gemini").join("settings.json"))?;
            if let Some(cwd) = cwd {
                let project = cwd.join(".gemini").join("settings.json");
                if project != home.join(".gemini").join("settings.json") {
                    gemini_style_servers(&mut servers, &project)?;
                }
            }
        }
        "qwen" => {
            gemini_style_servers(&mut servers, &home.join(".qwen").join("settings.json"))?;
            if let Some(cwd) = cwd {
                let project = cwd.join(".qwen").join("settings.json");
                if project != home.join(".qwen").join("settings.json") {
                    gemini_style_servers(&mut servers, &project)?;
                }
            }
        }
        "cursor" => {
            let global = home.join(".cursor").join("mcp.json");
            cursor_servers(&mut servers, &global)?;
            if let Some(cwd) = cwd {
                let project = cwd.join(".cursor").join("mcp.json");
                if project != global {
                    cursor_servers(&mut servers, &project)?;
                }
            }
        }
        "copilot" => copilot_servers(&mut servers, &home.join(".copilot").join("mcp-config.json"))?,
        "goose" => goose_servers(
            &mut servers,
            &goose_config_dir(home, env).join("config.yaml"),
        )?,
        other => bail!("unsupported agent adapter: {other}"),
    }
    ensure!(servers.len() <= MAX_SERVERS, "too many MCP servers");
    Ok(servers.into_values().collect())
}

fn skills_with(
    profile_id: &str,
    executable: &Path,
    cwd: Option<&Path>,
    home: &Path,
    env: &Env,
) -> Result<Vec<Skill>> {
    let Some(kind) = adapter_for(profile_id, executable) else {
        return Ok(Vec::new());
    };
    let mut roots = vec![home.join(".agents").join("skills")];
    match kind {
        "claude-code" => roots.push(claude_config_dir(home, env).join("skills")),
        "codex" => roots.push(codex_home(home, env).join("skills")),
        "opencode" => roots.push(opencode_config_dir(home, env).join("skills")),
        "gemini" => roots.push(home.join(".gemini").join("skills")),
        "qwen" => roots.push(home.join(".qwen").join("skills")),
        "cursor" => roots.push(home.join(".cursor").join("skills")),
        "copilot" => roots.push(home.join(".copilot").join("skills")),
        "goose" => roots.push(goose_config_dir(home, env).join("skills")),
        other => bail!("unsupported agent adapter: {other}"),
    }
    if let Some(cwd) = cwd {
        roots.push(cwd.join(".agents").join("skills"));
        match kind {
            "claude-code" => roots.push(cwd.join(".claude").join("skills")),
            "codex" => roots.push(cwd.join(".codex").join("skills")),
            "opencode" => roots.push(cwd.join(".opencode").join("skills")),
            "gemini" => roots.push(cwd.join(".gemini").join("skills")),
            "qwen" => roots.push(cwd.join(".qwen").join("skills")),
            "cursor" => roots.push(cwd.join(".cursor").join("skills")),
            "copilot" => roots.push(cwd.join(".github").join("skills")),
            _ => {}
        }
    }
    let mut found = BTreeMap::new();
    for root in roots {
        collect_skills(&root, 0, &mut found)?;
    }
    Ok(found
        .into_iter()
        .take(MAX_SKILLS)
        .map(|(name, (description, path))| (name, description, path))
        .collect())
}

fn claude_config_dir(home: &Path, env: &Env) -> PathBuf {
    env_path(env, "CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude"))
}

fn codex_home(home: &Path, env: &Env) -> PathBuf {
    env_path(env, "CODEX_HOME").unwrap_or_else(|| home.join(".codex"))
}

fn opencode_config_dir(home: &Path, env: &Env) -> PathBuf {
    env_path(env, "XDG_CONFIG_HOME")
        .map(|dir| dir.join("opencode"))
        .unwrap_or_else(|| home.join(".config").join("opencode"))
}

fn goose_config_dir(home: &Path, env: &Env) -> PathBuf {
    env_path(env, "XDG_CONFIG_HOME")
        .map(|dir| dir.join("goose"))
        .unwrap_or_else(|| home.join(".config").join("goose"))
}

fn read_text(path: &Path, limit: u64) -> Result<Option<String>> {
    if !path.is_file() {
        return Ok(None);
    }
    let metadata =
        std::fs::metadata(path).with_context(|| format!("failed to inspect {}", path.display()))?;
    ensure!(
        metadata.len() <= limit,
        "{} exceeds {} KiB",
        path.display(),
        limit / 1024
    );
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read {}", path.display()))?;
    Ok(Some(text))
}

fn read_json(path: &Path) -> Result<Option<Value>> {
    let Some(text) = read_text(path, MAX_CONFIG_BYTES)? else {
        return Ok(None);
    };
    let value = serde_json::from_str(&text)
        .with_context(|| format!("invalid JSON in {}", path.display()))?;
    Ok(Some(value))
}

fn read_json5(path: &Path) -> Result<Option<Value>> {
    let Some(text) = read_text(path, MAX_CONFIG_BYTES)? else {
        return Ok(None);
    };
    let value =
        json5::from_str(&text).with_context(|| format!("invalid JSON in {}", path.display()))?;
    Ok(Some(value))
}

fn valid_server_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty() && name.len() <= 100 && !name.chars().any(|ch| ch.is_control()),
        "invalid MCP server name"
    );
    Ok(())
}

fn valid_map_key(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 128
            && !name.chars().any(|ch| ch.is_control() || ch == '='),
        "invalid MCP env/header name"
    );
    Ok(())
}

fn valid_url(url: &str) -> Result<()> {
    ensure!(
        !url.is_empty()
            && url.len() <= 4096
            && !url.chars().any(|ch| ch.is_control() || ch.is_whitespace()),
        "invalid MCP url"
    );
    let local_http = url.strip_prefix("http://").is_some_and(|rest| {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        let host_port = authority.rsplit('@').next().unwrap_or(authority);
        let host = if host_port.starts_with('[') {
            host_port.split(']').next().map(|value| format!("{value}]"))
        } else {
            host_port.split(':').next().map(str::to_owned)
        };
        matches!(
            host.as_deref(),
            Some("127.0.0.1") | Some("localhost") | Some("[::1]")
        )
    });
    ensure!(
        url.starts_with("https://") || local_http,
        "MCP url must be https (or http on loopback)"
    );
    Ok(())
}

fn stdio_server(
    name: &str,
    command: &str,
    args: Vec<String>,
    env: Vec<(String, String)>,
) -> Result<Value> {
    valid_server_name(name)?;
    ensure!(
        !command.trim().is_empty() && !command.chars().any(char::is_control),
        "invalid MCP command for server {name}"
    );
    ensure!(args.len() <= 128, "too many MCP args for server {name}");
    ensure!(
        args.iter()
            .all(|arg| arg.len() <= 8192 && !arg.contains('\0')),
        "invalid MCP arg for server {name}"
    );
    let mut entry = json!({"name": name, "command": command, "args": args});
    if !env.is_empty() {
        entry["env"] = json!(named_entries(env));
    }
    Ok(entry)
}

fn remote_server(
    name: &str,
    kind: &str,
    url: &str,
    headers: Vec<(String, String)>,
) -> Result<Value> {
    valid_server_name(name)?;
    ensure!(
        matches!(kind, "http" | "sse"),
        "unsupported MCP transport {kind} for server {name}"
    );
    valid_url(url)?;
    let mut entry = json!({"type": kind, "name": name, "url": url});
    if !headers.is_empty() {
        entry["headers"] = json!(named_entries(headers));
    }
    Ok(entry)
}

fn named_entries(pairs: Vec<(String, String)>) -> Vec<Value> {
    pairs
        .into_iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect()
}

fn string_array(raw: Option<&Value>, what: &str) -> Result<Vec<String>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let array = raw
        .as_array()
        .with_context(|| format!("MCP {what} must be an array of strings"))?;
    ensure!(array.len() <= 128, "too many MCP {what}");
    array
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .with_context(|| format!("MCP {what} must be an array of strings"))
        })
        .collect()
}

fn map_entries(raw: Option<&Value>, what: &str) -> Result<Vec<(String, String)>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let object = raw
        .as_object()
        .with_context(|| format!("MCP {what} must be an object"))?;
    ensure!(object.len() <= 64, "too many MCP {what} entries");
    let mut entries = Vec::with_capacity(object.len());
    for (name, value) in object {
        valid_map_key(name)?;
        let value = value
            .as_str()
            .with_context(|| format!("MCP {what} values must be strings"))?;
        ensure!(
            value.len() <= 16 * 1024 && !value.contains('\0'),
            "invalid MCP {what} value"
        );
        entries.push((name.clone(), value.to_owned()));
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(entries)
}

fn ensure_no_cwd(object: &serde_json::Map<String, Value>, name: &str, source: &Path) -> Result<()> {
    ensure!(
        !object.contains_key("cwd"),
        "MCP server {name} in {}: cwd is not supported by ACP",
        source.display()
    );
    Ok(())
}

fn claude_servers(
    servers: &mut BTreeMap<String, Value>,
    cwd: Option<&Path>,
    home: &Path,
    env: &Env,
) -> Result<()> {
    let config_dir = claude_config_dir(home, env);
    let main = home.join(".claude.json");
    add_claude_config(servers, &main, cwd)?;
    let account = config_dir.join(".claude.json");
    if env_path(env, "CLAUDE_CONFIG_DIR").is_some() && account != main {
        add_claude_config(servers, &account, cwd)?;
    }
    let Some(cwd) = cwd else {
        return Ok(());
    };
    let project = cwd.join(".mcp.json");
    if let Some(value) = read_json(&project)? {
        let map = value
            .get("mcpServers")
            .with_context(|| format!("{} must contain mcpServers object", project.display()))?;
        add_claude_map(servers, map, &project)?;
    }
    Ok(())
}

fn add_claude_config(
    servers: &mut BTreeMap<String, Value>,
    path: &Path,
    cwd: Option<&Path>,
) -> Result<()> {
    let Some(value) = read_json(path)? else {
        return Ok(());
    };
    if let Some(map) = value.get("mcpServers") {
        add_claude_map(servers, map, path)?;
    }
    if let Some(cwd) = cwd
        && let Some(projects) = value.get("projects").and_then(Value::as_object)
    {
        for (key, project) in projects {
            if same_path(Path::new(key), cwd)
                && let Some(map) = project.get("mcpServers")
            {
                add_claude_map(servers, map, path)?;
            }
        }
    }
    Ok(())
}

fn add_claude_map(servers: &mut BTreeMap<String, Value>, map: &Value, source: &Path) -> Result<()> {
    let map = map
        .as_object()
        .with_context(|| format!("mcpServers in {} must be an object", source.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        source.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        servers.insert(name.clone(), parse_claude_entry(name, raw, source)?);
    }
    Ok(())
}

fn parse_claude_entry(name: &str, raw: &Value, source: &Path) -> Result<Value> {
    let object = raw.as_object().with_context(|| {
        format!(
            "MCP server {name} in {} must be an object",
            source.display()
        )
    })?;
    if let Some(url) = object.get("url").and_then(Value::as_str) {
        let kind = match object.get("type").and_then(Value::as_str).unwrap_or("http") {
            "http" | "streamable-http" => "http",
            "sse" => "sse",
            other => bail!(
                "unsupported MCP transport {other} for server {name} in {}",
                source.display()
            ),
        };
        let headers = map_entries(object.get("headers"), "headers")?;
        return remote_server(name, kind, url, headers);
    }
    let command = object
        .get("command")
        .and_then(Value::as_str)
        .with_context(|| {
            format!(
                "MCP server {name} in {} needs command or url",
                source.display()
            )
        })?;
    let args = string_array(object.get("args"), "args")?;
    let env = map_entries(object.get("env"), "env")?;
    stdio_server(name, command, args, env)
}

fn same_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn codex_servers(servers: &mut BTreeMap<String, Value>, home: &Path, env: &Env) -> Result<()> {
    let path = codex_home(home, env).join("config.toml");
    let Some(text) = read_text(&path, MAX_CONFIG_BYTES)? else {
        return Ok(());
    };
    let value: toml::Value =
        toml::from_str(&text).with_context(|| format!("invalid TOML in {}", path.display()))?;
    let Some(raw) = value.get("mcp_servers") else {
        return Ok(());
    };
    let table = raw
        .as_table()
        .with_context(|| format!("mcp_servers in {} must be a table", path.display()))?;
    ensure!(
        table.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        path.display()
    );
    for (name, entry) in table {
        valid_server_name(name)?;
        if let Some(entry) = parse_codex_entry(name, entry, &path, env)? {
            servers.insert(name.clone(), entry);
        }
    }
    Ok(())
}

fn toml_string_array(raw: Option<&toml::Value>, what: &str) -> Result<Vec<String>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let array = raw
        .as_array()
        .with_context(|| format!("MCP {what} must be an array of strings"))?;
    ensure!(array.len() <= 128, "too many MCP {what}");
    array
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .with_context(|| format!("MCP {what} must be an array of strings"))
        })
        .collect()
}

fn toml_string_table(raw: Option<&toml::Value>, what: &str) -> Result<Vec<(String, String)>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let table = raw
        .as_table()
        .with_context(|| format!("MCP {what} must be a table"))?;
    ensure!(table.len() <= 64, "too many MCP {what} entries");
    let mut entries = Vec::with_capacity(table.len());
    for (name, value) in table {
        valid_map_key(name)?;
        let value = value
            .as_str()
            .with_context(|| format!("MCP {what} values must be strings"))?;
        ensure!(
            value.len() <= 16 * 1024 && !value.contains('\0'),
            "invalid MCP {what} value"
        );
        entries.push((name.clone(), value.to_owned()));
    }
    Ok(entries)
}

fn parse_codex_entry(
    name: &str,
    raw: &toml::Value,
    source: &Path,
    env: &Env,
) -> Result<Option<Value>> {
    let table = raw
        .as_table()
        .with_context(|| format!("MCP server {name} in {} must be a table", source.display()))?;
    if table.get("enabled").and_then(toml::Value::as_bool) == Some(false) {
        return Ok(None);
    }
    ensure!(
        !table.contains_key("cwd"),
        "MCP server {name} in {}: cwd is not supported by ACP",
        source.display()
    );
    let url = table
        .get("url")
        .or_else(|| table.get("http_url"))
        .and_then(toml::Value::as_str);
    if let Some(url) = url {
        let mut headers: BTreeMap<String, String> = toml_string_table(
            table.get("http_headers"),
            &format!("http_headers for {name} in {}", source.display()),
        )?
        .into_iter()
        .collect();
        for (header, variable) in toml_string_table(
            table.get("env_http_headers"),
            &format!("env_http_headers for {name} in {}", source.display()),
        )? {
            let value = env.get(&variable).with_context(|| {
                format!(
                    "MCP server {name} in {}: environment variable {variable} for header {header} is not set",
                    source.display()
                )
            })?;
            headers.insert(header, value.clone());
        }
        if let Some(variable) = table
            .get("bearer_token_env_var")
            .and_then(toml::Value::as_str)
        {
            let value = env.get(variable).with_context(|| {
                format!(
                    "MCP server {name} in {}: environment variable {variable} is not set",
                    source.display()
                )
            })?;
            headers.insert("Authorization".to_owned(), format!("Bearer {value}"));
        }
        return Ok(Some(remote_server(
            name,
            "http",
            url,
            headers.into_iter().collect(),
        )?));
    }
    let command = table
        .get("command")
        .and_then(toml::Value::as_str)
        .with_context(|| {
            format!(
                "MCP server {name} in {} needs command or url",
                source.display()
            )
        })?;
    let args = toml_string_array(table.get("args"), &format!("args for {name}"))?;
    let mut values: BTreeMap<String, String> = toml_string_table(
        table.get("env"),
        &format!("env for {name} in {}", source.display()),
    )?
    .into_iter()
    .collect();
    for variable in toml_string_array(table.get("env_vars"), &format!("env_vars for {name}"))? {
        let value = env.get(&variable).with_context(|| {
            format!(
                "MCP server {name} in {}: environment variable {variable} is not set",
                source.display()
            )
        })?;
        values.insert(variable, value.clone());
    }
    Ok(Some(stdio_server(
        name,
        command,
        args,
        values.into_iter().collect(),
    )?))
}

fn opencode_servers(
    servers: &mut BTreeMap<String, Value>,
    cwd: Option<&Path>,
    home: &Path,
    env: &Env,
) -> Result<()> {
    let global = opencode_config_dir(home, env).join("opencode.json");
    add_opencode_file(servers, &global)?;
    if let Some(cwd) = cwd {
        let project = cwd.join("opencode.json");
        if project != global {
            add_opencode_file(servers, &project)?;
        }
    }
    Ok(())
}

fn add_opencode_file(servers: &mut BTreeMap<String, Value>, path: &Path) -> Result<()> {
    let Some(value) = read_json5(path)? else {
        return Ok(());
    };
    let Some(mcp) = value.get("mcp") else {
        return Ok(());
    };
    let map = mcp
        .as_object()
        .with_context(|| format!("mcp in {} must be an object", path.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        path.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        if let Some(entry) = parse_opencode_entry(name, raw, path)? {
            servers.insert(name.clone(), entry);
        }
    }
    Ok(())
}

fn parse_opencode_entry(name: &str, raw: &Value, source: &Path) -> Result<Option<Value>> {
    let object = raw.as_object().with_context(|| {
        format!(
            "MCP server {name} in {} must be an object",
            source.display()
        )
    })?;
    if object.get("enabled").and_then(Value::as_bool) == Some(false) {
        return Ok(None);
    }
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .with_context(|| format!("MCP server {name} in {} needs type", source.display()))?;
    match kind {
        "local" => {
            let command = object
                .get("command")
                .and_then(Value::as_array)
                .with_context(|| {
                    format!(
                        "MCP server {name} in {} needs command array",
                        source.display()
                    )
                })?;
            ensure!(
                !command.is_empty(),
                "MCP server {name} in {} has an empty command",
                source.display()
            );
            let parts: Vec<String> = command
                .iter()
                .map(|part| {
                    part.as_str().map(str::to_owned).with_context(|| {
                        format!(
                            "MCP server {name} in {} command must contain strings",
                            source.display()
                        )
                    })
                })
                .collect::<Result<_>>()?;
            let env = map_entries(
                object.get("environment").or_else(|| object.get("env")),
                "environment",
            )?;
            Ok(Some(stdio_server(
                name,
                &parts[0],
                parts[1..].to_vec(),
                env,
            )?))
        }
        "remote" => {
            let url = object
                .get("url")
                .and_then(Value::as_str)
                .with_context(|| format!("MCP server {name} in {} needs url", source.display()))?;
            let headers = map_entries(object.get("headers"), "headers")?;
            Ok(Some(remote_server(name, "http", url, headers)?))
        }
        other => bail!(
            "unsupported OpenCode MCP type {other} for server {name} in {}",
            source.display()
        ),
    }
}

fn gemini_style_servers(servers: &mut BTreeMap<String, Value>, path: &Path) -> Result<()> {
    let Some(value) = read_json(path)? else {
        return Ok(());
    };
    let Some(mcp) = value.get("mcpServers") else {
        return Ok(());
    };
    let map = mcp
        .as_object()
        .with_context(|| format!("mcpServers in {} must be an object", path.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        path.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        servers.insert(name.clone(), parse_gemini_entry(name, raw, path)?);
    }
    Ok(())
}

fn parse_gemini_entry(name: &str, raw: &Value, source: &Path) -> Result<Value> {
    let object = raw.as_object().with_context(|| {
        format!(
            "MCP server {name} in {} must be an object",
            source.display()
        )
    })?;
    if let Some(url) = object.get("httpUrl").and_then(Value::as_str) {
        let headers = map_entries(object.get("headers"), "headers")?;
        return remote_server(name, "http", url, headers);
    }
    if let Some(url) = object.get("url").and_then(Value::as_str) {
        let headers = map_entries(object.get("headers"), "headers")?;
        return remote_server(name, "sse", url, headers);
    }
    ensure_no_cwd(object, name, source)?;
    let command = object
        .get("command")
        .and_then(Value::as_str)
        .with_context(|| {
            format!(
                "MCP server {name} in {} needs command or url",
                source.display()
            )
        })?;
    let args = string_array(object.get("args"), "args")?;
    let env = map_entries(object.get("env"), "env")?;
    stdio_server(name, command, args, env)
}

fn cursor_servers(servers: &mut BTreeMap<String, Value>, path: &Path) -> Result<()> {
    let Some(value) = read_json(path)? else {
        return Ok(());
    };
    let Some(mcp) = value.get("mcpServers") else {
        return Ok(());
    };
    let map = mcp
        .as_object()
        .with_context(|| format!("mcpServers in {} must be an object", path.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        path.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        let object = raw.as_object().with_context(|| {
            format!("MCP server {name} in {} must be an object", path.display())
        })?;
        if let Some(url) = object.get("url").and_then(Value::as_str) {
            let kind = match object.get("type").and_then(Value::as_str) {
                Some("http") | Some("streamable-http") => "http",
                Some("sse") => "sse",
                Some(other) => bail!(
                    "unsupported MCP transport {other} for server {name} in {}",
                    path.display()
                ),
                None if url.ends_with("/sse") => "sse",
                None => "http",
            };
            let headers = map_entries(object.get("headers"), "headers")?;
            servers.insert(name.clone(), remote_server(name, kind, url, headers)?);
        } else {
            let command = object
                .get("command")
                .and_then(Value::as_str)
                .with_context(|| {
                    format!(
                        "MCP server {name} in {} needs command or url",
                        path.display()
                    )
                })?;
            let args = string_array(object.get("args"), "args")?;
            let env = map_entries(object.get("env"), "env")?;
            servers.insert(name.clone(), stdio_server(name, command, args, env)?);
        }
    }
    Ok(())
}

fn copilot_servers(servers: &mut BTreeMap<String, Value>, path: &Path) -> Result<()> {
    let Some(value) = read_json(path)? else {
        return Ok(());
    };
    let Some(mcp) = value.get("mcpServers") else {
        return Ok(());
    };
    let map = mcp
        .as_object()
        .with_context(|| format!("mcpServers in {} must be an object", path.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many MCP servers in {}",
        path.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        let object = raw.as_object().with_context(|| {
            format!("MCP server {name} in {} must be an object", path.display())
        })?;
        let kind = object.get("type").and_then(Value::as_str);
        if let Some(url) = object.get("url").and_then(Value::as_str) {
            let kind = match kind {
                Some("http") | Some("streamable-http") => "http",
                Some("sse") => "sse",
                Some("local") | Some("stdio") => bail!(
                    "MCP server {name} in {} mixes type {kind:?} with url",
                    path.display()
                ),
                Some(other) => bail!(
                    "unsupported MCP transport {other} for server {name} in {}",
                    path.display()
                ),
                None => "http",
            };
            let headers = map_entries(object.get("headers"), "headers")?;
            servers.insert(name.clone(), remote_server(name, kind, url, headers)?);
        } else {
            match kind {
                None | Some("local") | Some("stdio") => {}
                Some(other) => bail!(
                    "unsupported MCP transport {other} for server {name} in {}",
                    path.display()
                ),
            }
            let command = object
                .get("command")
                .and_then(Value::as_str)
                .with_context(|| {
                    format!(
                        "MCP server {name} in {} needs command or url",
                        path.display()
                    )
                })?;
            let args = string_array(object.get("args"), "args")?;
            let env = map_entries(object.get("env"), "env")?;
            servers.insert(name.clone(), stdio_server(name, command, args, env)?);
        }
    }
    Ok(())
}

fn goose_servers(servers: &mut BTreeMap<String, Value>, path: &Path) -> Result<()> {
    let Some(text) = read_text(path, MAX_CONFIG_BYTES)? else {
        return Ok(());
    };
    let value: Value = serde_yaml_ng::from_str(&text)
        .with_context(|| format!("invalid YAML in {}", path.display()))?;
    let Some(extensions) = value.get("extensions") else {
        return Ok(());
    };
    let map = extensions
        .as_object()
        .with_context(|| format!("extensions in {} must be a mapping", path.display()))?;
    ensure!(
        map.len() <= MAX_SERVERS,
        "too many extensions in {}",
        path.display()
    );
    for (name, raw) in map {
        valid_server_name(name)?;
        let object = raw
            .as_object()
            .with_context(|| format!("extension {name} in {} must be a mapping", path.display()))?;
        if object.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        match object
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("stdio")
        {
            "builtin" => continue,
            "stdio" => {
                let command = object
                    .get("cmd")
                    .or_else(|| object.get("command"))
                    .and_then(Value::as_str)
                    .with_context(|| format!("extension {name} in {} needs cmd", path.display()))?;
                let args = string_array(object.get("args"), "args")?;
                let env = map_entries(object.get("envs").or_else(|| object.get("env")), "envs")?;
                servers.insert(name.clone(), stdio_server(name, command, args, env)?);
            }
            kind @ ("sse" | "streamable_http" | "http") => {
                let url = object
                    .get("uri")
                    .or_else(|| object.get("url"))
                    .and_then(Value::as_str)
                    .with_context(|| format!("extension {name} in {} needs uri", path.display()))?;
                let headers = map_entries(object.get("headers"), "headers")?;
                let transport = if kind == "sse" { "sse" } else { "http" };
                servers.insert(name.clone(), remote_server(name, transport, url, headers)?);
            }
            other => bail!(
                "unsupported Goose extension type {other} for {name} in {}",
                path.display()
            ),
        }
    }
    Ok(())
}

fn collect_skills(
    root: &Path,
    depth: usize,
    found: &mut BTreeMap<String, (String, String)>,
) -> Result<()> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Ok(());
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries.into_iter().take(256) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let is_symlink = file_type.is_symlink();
        if is_symlink {
            let Ok(metadata) = std::fs::metadata(entry.path()) else {
                continue;
            };
            if !metadata.is_dir() {
                continue;
            }
        } else if !file_type.is_dir() {
            continue;
        }
        let path = entry.path();
        let skill_file = path.join("SKILL.md");
        if skill_file.is_file() {
            let Ok(metadata) = std::fs::metadata(&skill_file) else {
                continue;
            };
            if metadata.len() > 128 * 1024 {
                continue;
            }
            let text = std::fs::read_to_string(&skill_file)
                .with_context(|| format!("failed to read {}", skill_file.display()))?;
            let fallback = entry.file_name().to_string_lossy().into_owned();
            let (name, description) = parse_skill(&text, &fallback);
            if name.is_empty() {
                continue;
            }
            found.insert(
                name,
                (
                    truncate_description(&description),
                    skill_file.display().to_string(),
                ),
            );
        } else if depth < 2 && !is_symlink {
            collect_skills(&path, depth + 1, found)?;
        }
    }
    Ok(())
}

fn parse_skill(text: &str, fallback: &str) -> (String, String) {
    let mut name = fallback.to_owned();
    let mut description = String::new();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if let Some(rest) = text.strip_prefix("---") {
        let rest = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
            .unwrap_or(rest);
        if let Some(end) = rest.find("\n---") {
            let front = &rest[..end];
            let mut lines = front.lines();
            while let Some(line) = lines.next() {
                let line = line.trim_end_matches('\r');
                if let Some(value) = line.strip_prefix("name:") {
                    let value = unquote(value.trim());
                    if !value.is_empty() {
                        name = value;
                    }
                } else if let Some(value) = line.strip_prefix("description:") {
                    let value = value.trim();
                    if matches!(value, ">" | "|" | ">-" | "|-") {
                        let mut parts = Vec::new();
                        for continuation in lines.by_ref() {
                            if continuation.starts_with(' ') || continuation.starts_with('\t') {
                                let part = continuation.trim();
                                if !part.is_empty() {
                                    parts.push(part.to_owned());
                                }
                            } else {
                                break;
                            }
                        }
                        description = parts.join(" ");
                    } else {
                        description = unquote(value);
                    }
                }
            }
        }
    }
    (name, description)
}

fn unquote(value: &str) -> String {
    if value.len() >= 2 {
        let bytes = value.as_bytes();
        if (bytes[0] == b'"' && bytes[value.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[value.len() - 1] == b'\'')
        {
            return value[1..value.len() - 1].to_owned();
        }
    }
    value.to_owned()
}

fn truncate_description(description: &str) -> String {
    let trimmed = description.trim();
    if trimmed.chars().count() <= 240 {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(239).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, text).unwrap();
    }

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn claude_reads_system_mcp_and_skills_and_merges_project_override() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".claude.json"),
            &format!(
                r#"{{"mcpServers":{{"shared":{{"command":"node","args":["system.js"],"env":{{"A":"1"}}}},"remote":{{"type":"http","url":"https://example.com/mcp","headers":{{"Authorization":"Bearer x"}}}}}},"projects":{{{}:{{"mcpServers":{{"local":{{"command":"python","args":["-m","srv"]}}}}}}}}}}"#,
                serde_json::to_string(cwd.path().to_str().unwrap()).unwrap()
            ),
        );
        write(
            &cwd.path().join(".mcp.json"),
            r#"{"mcpServers":{"shared":{"command":"node","args":["project.js"]},"extra":{"command":"uvx","args":["tool"]}}}"#,
        );
        write(
            &home.path().join(".claude/skills/system-skill/SKILL.md"),
            "---\nname: system-skill\ndescription: System skill\n---\nbody\n",
        );
        write(
            &cwd.path().join(".claude/skills/project-skill/SKILL.md"),
            "---\nname: project-skill\ndescription: Project skill\n---\nbody\n",
        );
        let e = env(&[]);
        let servers = mcp_servers_with(
            "claude-code",
            Path::new("/bin/claude"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        let names: Vec<_> = servers
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["extra", "local", "remote", "shared"]);
        let shared = servers.iter().find(|s| s["name"] == "shared").unwrap();
        assert_eq!(shared["args"][0], "project.js");
        let remote = servers.iter().find(|s| s["name"] == "remote").unwrap();
        assert_eq!(remote["type"], "http");
        assert_eq!(remote["headers"][0]["name"], "Authorization");
        let skills = skills_with(
            "claude-code",
            Path::new("/bin/claude"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        let names: Vec<_> = skills.iter().map(|s| s.0.as_str()).collect();
        assert_eq!(names, ["project-skill", "system-skill"]);
    }

    #[test]
    fn codex_reads_toml_system_mcp_and_nested_skills() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".codex/config.toml"),
            r#"
[mcp_servers.local]
command = "node"
args = ["server.js"]
env = { MODE = "strict" }
env_vars = ["PASSED"]

[mcp_servers.remote]
url = "https://example.com/mcp"
http_headers = { "X-Team" = "core" }
bearer_token_env_var = "MCP_TOKEN"

[mcp_servers.disabled]
command = "false"
enabled = false
"#,
        );
        write(
            &home.path().join(".codex/skills/.system/builtin/SKILL.md"),
            "---\nname: builtin\ndescription: Built in\n---\nbody\n",
        );
        write(
            &home.path().join(".codex/skills/custom/SKILL.md"),
            "---\nname: custom\ndescription: Custom\n---\nbody\n",
        );
        let e = env(&[("PASSED", "yes"), ("MCP_TOKEN", "secret-token")]);
        let servers = mcp_servers_with(
            "codex",
            Path::new("/bin/codex-acp"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        let names: Vec<_> = servers
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["local", "remote"]);
        let local = &servers[0];
        assert_eq!(local["command"], "node");
        assert_eq!(local["env"][0]["value"], "strict");
        let remote = &servers[1];
        assert_eq!(remote["type"], "http");
        let headers: BTreeMap<_, _> = remote["headers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| (h["name"].as_str().unwrap(), h["value"].as_str().unwrap()))
            .collect();
        assert_eq!(headers.get("X-Team"), Some(&"core"));
        assert_eq!(headers.get("Authorization"), Some(&"Bearer secret-token"));
        let skills = skills_with(
            "codex",
            Path::new("/bin/codex-acp"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        let names: Vec<_> = skills.iter().map(|s| s.0.as_str()).collect();
        assert_eq!(names, ["builtin", "custom"]);
    }

    #[test]
    fn opencode_reads_jsonc_system_mcp_and_maps_local_and_remote() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".config/opencode/opencode.json"),
            r#"{
              // system config may contain comments
              "mcp": {
                "local": {"type": "local", "command": ["node", "server.js"], "environment": {"A": "1"}},
                "remote": {"type": "remote", "url": "http://127.0.0.1:3425/mcp", "headers": {"X-Key": "v"},},
                "off": {"type": "local", "command": ["noop"], "enabled": false},
              }
            }"#,
        );
        let e = env(&[]);
        let servers = mcp_servers_with(
            "opencode",
            Path::new("/bin/opencode"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0]["name"], "local");
        assert_eq!(servers[0]["args"][0], "server.js");
        assert_eq!(servers[0]["env"][0]["value"], "1");
        assert_eq!(servers[1]["name"], "remote");
        assert_eq!(servers[1]["url"], "http://127.0.0.1:3425/mcp");
    }

    #[test]
    fn gemini_and_cursor_map_native_transports() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".gemini/settings.json"),
            r#"{"mcpServers":{"http":{"httpUrl":"https://example.com/mcp"},"sse":{"url":"https://example.com/sse"},"stdio":{"command":"node","args":["s.js"]}}}"#,
        );
        let e = env(&[]);
        let servers = mcp_servers_with(
            "gemini",
            Path::new("/bin/gemini"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        assert_eq!(servers.len(), 3);
        assert_eq!(servers[0]["name"], "http");
        assert_eq!(servers[0]["type"], "http");
        assert_eq!(servers[1]["name"], "sse");
        assert_eq!(servers[1]["type"], "sse");
        write(
            &home.path().join(".cursor/mcp.json"),
            r#"{"mcpServers":{"remote":{"url":"https://example.com/sse"},"local":{"command":"uvx","args":["tool"]}}}"#,
        );
        let servers = mcp_servers_with(
            "cursor",
            Path::new("/bin/cursor-agent"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap();
        assert_eq!(servers[0]["name"], "local");
        assert_eq!(servers[1]["name"], "remote");
        assert_eq!(servers[1]["type"], "sse");
    }

    #[test]
    fn rejects_remote_plain_http_and_never_echoes_values() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".claude.json"),
            r#"{"mcpServers":{"bad":{"type":"http","url":"http://localhost.evil.test/mcp","headers":{"Authorization":"Bearer super-secret"}}}}"#,
        );
        let e = env(&[]);
        let error = mcp_servers_with(
            "claude-code",
            Path::new("/bin/claude"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("https"), "{error}");
        assert!(!error.contains("super-secret"), "{error}");
    }

    #[test]
    fn rejects_codex_cwd_explicitly() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".codex/config.toml"),
            "[mcp_servers.local]\ncommand = \"node\"\ncwd = \"/tmp\"\n",
        );
        let e = env(&[]);
        let error = mcp_servers_with(
            "codex",
            Path::new("/bin/codex-acp"),
            Some(cwd.path()),
            home.path(),
            &e,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("cwd is not supported by ACP"), "{error}");
    }

    #[test]
    fn unknown_adapter_reads_no_generic_config() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(
            &cwd.path().join(".mcp.json"),
            r#"{"mcpServers":{"project":{"command":"node"}}}"#,
        );
        write(
            &cwd.path().join(".agents/skills/demo/SKILL.md"),
            "---\nname: demo\ndescription: Demo\n---\n",
        );
        let e = env(&[]);
        assert!(
            mcp_servers_with(
                "custom-agent",
                Path::new("/bin/custom"),
                Some(cwd.path()),
                home.path(),
                &e
            )
            .unwrap()
            .is_empty()
        );
        assert!(
            skills_with(
                "custom-agent",
                Path::new("/bin/custom"),
                Some(cwd.path()),
                home.path(),
                &e
            )
            .unwrap()
            .is_empty()
        );
    }
}
