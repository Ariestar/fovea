//! Daemon configuration and startup validation.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use anyhow::{Context, Result, ensure};
use fovea_acp::PermissionMode;
use fovea_store::Store;
use serde::Deserialize;

use fovead::wire::deserialize_permission_mode;

/// One configured ACP agent that clients may address by map key.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Profile {
    pub(crate) name: String,
    pub(crate) home_id: String,
    pub(crate) executable: PathBuf,
    #[serde(default)]
    pub(crate) args: Vec<String>,
    pub(crate) cwd: PathBuf,
    #[serde(default)]
    pub(crate) model: Option<String>,
    #[serde(default, deserialize_with = "deserialize_permission_mode")]
    pub(crate) permission_mode: PermissionMode,
}

/// One configured bounded worker (currently only the read-only Git inspector).
///
/// There are deliberately no command, executable, or argument fields: the
/// worker tool is fixed by `capability`, and its only configurable input is the
/// local repository it may observe. Unknown JSON fields are rejected.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct WorkerProfile {
    pub(crate) home_id: String,
    pub(crate) repository: PathBuf,
    pub(crate) capability: String,
    #[serde(default)]
    pub(crate) poll_interval_ms: Option<u64>,
    /// Explicit trusted verification executable for `command.verify`.
    #[serde(default)]
    pub(crate) program: Option<PathBuf>,
    #[serde(default)]
    pub(crate) args: Vec<String>,
    #[serde(default)]
    pub(crate) timeout_ms: Option<u64>,
    /// Explicit `owner/name` context passed to the read-only GitCafe CLI.
    #[serde(default)]
    pub(crate) forge_repository: Option<String>,
    /// Read-only forge CLI provider: `gitcafe` (default) or `github`.
    #[serde(default)]
    pub(crate) forge_provider: Option<String>,
}

/// Parsed `fovead` configuration file.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Config {
    pub(crate) data_dir: PathBuf,
    pub(crate) port: Option<u16>,
    pub(crate) token: String,
    #[serde(default)]
    pub(crate) agents: BTreeMap<String, Profile>,
    #[serde(default)]
    pub(crate) workers: BTreeMap<String, WorkerProfile>,
    /// Explicit, bounded capability grants per Home id. Installed once at
    /// startup through the scheduler's trusted host API; never exposed via RPC.
    #[serde(default)]
    pub(crate) grants: BTreeMap<String, Vec<String>>,
    /// Local desktop service mode; not part of JSON config.
    #[serde(skip)]
    pub(crate) persistent: bool,
}

impl Config {
    /// Local desktop mode: an app-owned daemon with a fresh in-memory token
    /// written to stdout and an ephemeral port. Data persists in the per-user
    /// Fovea data directory.
    pub(crate) fn local() -> Result<Self> {
        Self::local_at(default_local_data_dir()?)
    }

    pub(crate) fn persistent_local() -> Result<Self> {
        Self::persistent_local_at(default_local_data_dir()?)
    }

    pub(crate) fn persistent_local_at(data_dir: PathBuf) -> Result<Self> {
        ensure!(
            data_dir.is_absolute(),
            "local data directory must be absolute"
        );
        Ok(Self {
            data_dir,
            port: None,
            token: crate::credentials::load_or_create()?,
            agents: BTreeMap::new(),
            workers: BTreeMap::new(),
            grants: BTreeMap::new(),
            persistent: true,
        })
    }

    pub(crate) fn local_at(data_dir: PathBuf) -> Result<Self> {
        ensure!(
            data_dir.is_absolute(),
            "local data directory must be absolute"
        );
        Ok(Self {
            data_dir,
            port: Some(0),
            token: local_token(),
            agents: BTreeMap::new(),
            workers: BTreeMap::new(),
            grants: BTreeMap::new(),
            persistent: false,
        })
    }

    pub(crate) fn validate_data_dir(&self) -> Result<()> {
        ensure!(self.data_dir.is_absolute(), "dataDir must be absolute");
        Ok(())
    }

    pub(crate) fn validate_token(&self) -> Result<()> {
        ensure!(
            (32..=256).contains(&self.token.len())
                && self.token.bytes().all(|b| b.is_ascii_graphic()),
            "use a random token of 32–256 printable ASCII characters"
        );
        Ok(())
    }

    /// Validates every configured agent profile against the store and the filesystem.
    pub(crate) fn validate_agents(&self, store: &Store) -> Result<()> {
        for profile in self.agents.values() {
            store.get_home(&profile.home_id)?;
            ensure!(
                profile.cwd.is_absolute() && profile.cwd.is_dir(),
                "invalid agent cwd"
            );
            ensure!(
                profile.executable.is_absolute() && profile.executable.is_file(),
                "invalid agent executable"
            );
        }
        Ok(())
    }

    /// Validates worker profiles and explicit capability grants before any
    /// worker or grant is installed. Capabilities are restricted to the
    /// bounded tools implemented by the daemon; there is no wildcard or
    /// arbitrary command capability.
    pub(crate) fn validate_workers(&self, store: &Store) -> Result<()> {
        let mut seen_workers = BTreeSet::new();
        for (id, profile) in &self.workers {
            ensure!(!id.trim().is_empty(), "worker id must not be empty");
            store.get_home(&profile.home_id)?;
            ensure!(
                crate::worker::is_supported_capability(&profile.capability),
                "worker '{id}' requests unsupported capability '{}'",
                profile.capability
            );
            ensure!(
                profile.repository.is_absolute() && profile.repository.is_dir(),
                "worker '{id}' repository must be an existing absolute directory"
            );
            if let Some(interval) = profile.poll_interval_ms {
                ensure!(
                    (10..=60_000).contains(&interval),
                    "worker '{id}' pollIntervalMs must be between 10 and 60000"
                );
            }
            match profile.capability.as_str() {
                "command.verify" => {
                    ensure!(
                        profile.forge_repository.is_none() && profile.forge_provider.is_none(),
                        "worker '{id}' forgeRepository/forgeProvider is only valid for forge.inspect"
                    );
                    let program = profile
                        .program
                        .as_ref()
                        .context("command.verify worker requires an absolute program")?;
                    ensure!(
                        program.is_absolute() && program.is_file(),
                        "worker '{id}' program must be an existing absolute file"
                    );
                    ensure!(
                        profile.args.len() <= 64
                            && profile.args.iter().map(String::len).sum::<usize>() <= 4096,
                        "worker '{id}' arguments exceed the configured bound"
                    );
                    if let Some(timeout) = profile.timeout_ms {
                        ensure!(
                            (1_000..=300_000).contains(&timeout),
                            "worker '{id}' timeoutMs must be between 1000 and 300000"
                        );
                    }
                }
                "forge.inspect" => {
                    ensure!(
                        profile.program.is_none()
                            && profile.args.is_empty()
                            && profile.timeout_ms.is_none(),
                        "worker '{id}' program, args and timeoutMs are only valid for command.verify"
                    );
                    let name = profile
                        .forge_repository
                        .as_deref()
                        .context("forge.inspect worker requires forgeRepository (owner/name)")?;
                    ensure!(
                        !name.starts_with('-')
                            && !name.ends_with('-')
                            && name.split('/').count() == 2
                            && name.split('/').all(|part| !part.is_empty()
                                && part.bytes().all(|byte| byte.is_ascii_alphanumeric()
                                    || matches!(byte, b'.' | b'-' | b'_'))
                                && part != "."
                                && part != ".."),
                        "worker '{id}' forgeRepository must be owner/name"
                    );
                    if let Some(provider) = profile.forge_provider.as_deref() {
                        ensure!(
                            matches!(provider, "gitcafe" | "github"),
                            "worker '{id}' forgeProvider must be gitcafe or github"
                        );
                    }
                }
                "git.inspect" => ensure!(
                    profile.program.is_none()
                        && profile.args.is_empty()
                        && profile.timeout_ms.is_none()
                        && profile.forge_repository.is_none(),
                    "worker '{id}' has fields unsupported by git.inspect"
                ),
                _ => {}
            }
            ensure!(
                seen_workers.insert((profile.home_id.clone(), profile.capability.clone())),
                "duplicate worker for home '{}' and capability '{}'",
                profile.home_id,
                profile.capability
            );
        }
        for (home_id, capabilities) in &self.grants {
            store.get_home(home_id)?;
            let mut seen_capabilities = BTreeSet::new();
            for capability in capabilities {
                ensure!(
                    crate::worker::is_supported_capability(capability),
                    "grant for home '{home_id}' requests unsupported capability '{capability}'"
                );
                ensure!(
                    seen_capabilities.insert(capability.as_str()),
                    "duplicate grant of capability '{capability}' for home '{home_id}'"
                );
            }
        }
        Ok(())
    }

    /// Installs configured explicit capability grants through the scheduler's
    /// trusted host API. No other daemon path grants worker capabilities.
    pub(crate) fn apply_grants(&self, scheduler: &mut fovea_scheduler::Scheduler) -> Result<()> {
        // Scheduler grants survive restarts. A removed config grant must not keep a worker authorized.
        for worker in self.workers.values() {
            if !self
                .grants
                .get(&worker.home_id)
                .is_some_and(|items| items.contains(&worker.capability))
            {
                scheduler.revoke_permission(&worker.home_id, &worker.capability)?;
            }
        }
        for (home_id, capabilities) in &self.grants {
            for capability in capabilities {
                scheduler
                    .grant_permission(home_id, capability)
                    .with_context(|| {
                        format!("granting capability '{capability}' for home '{home_id}'")
                    })?;
            }
        }
        Ok(())
    }
}

pub(crate) fn local_token() -> String {
    // Two UUIDv4 values give 64 hex characters (256 bits of OS randomness).
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn default_local_data_dir() -> Result<PathBuf> {
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|home| PathBuf::from(home).join("AppData").join("Local"))
        })
        .context("LOCALAPPDATA or USERPROFILE is not set")?;
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
        })
        .context("HOME is not set")?;
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share"))
        })
        .context("XDG_DATA_HOME or HOME is not set")?;
    Ok(base.join("Fovea").join("daemon"))
}

/// Seeds agent profiles from the JSON config into each Home's store once.
///
/// Existing stored agents with the same id are left untouched: after the first
/// run the store is authoritative and the UI can create/edit/delete profiles.
pub(crate) fn seed_agents(store: &mut Store, agents: &BTreeMap<String, Profile>) -> Result<()> {
    for (id, profile) in agents {
        if store.get_agent(&profile.home_id, id).is_ok() {
            continue;
        }
        let cwd = profile.cwd.to_string_lossy().into_owned();
        let project_id = match store
            .list_projects(&profile.home_id)?
            .into_iter()
            .find(|project| project.path == cwd)
        {
            Some(project) => project.id,
            None => {
                let name = profile
                    .cwd
                    .file_name()
                    .and_then(|name| name.to_str())
                    .filter(|name| !name.is_empty())
                    .unwrap_or("workspace");
                store.create_project(&profile.home_id, name, &cwd)?.id
            }
        };
        let executable = profile.executable.to_string_lossy().into_owned();
        store.create_agent(
            &profile.home_id,
            Some(id),
            &profile.name,
            &executable,
            &profile.args,
            Some(&project_id),
            profile.model.as_deref(),
            profile.permission_mode.as_str(),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile_defaults_to_ask_and_rejects_invalid_permission_modes() {
        let base = json!({
            "name": "Agent",
            "homeId": "home_1",
            "executable": "/bin/agent",
            "cwd": "/tmp"
        });
        let profile: Profile = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(profile.model, None);
        assert_eq!(profile.permission_mode, PermissionMode::Ask);

        let mut full = base.clone();
        full["model"] = json!("claude-opus-5-6");
        full["permissionMode"] = json!("full_access");
        let profile: Profile = serde_json::from_value(full).unwrap();
        assert_eq!(profile.model.as_deref(), Some("claude-opus-5-6"));
        assert_eq!(profile.permission_mode, PermissionMode::FullAccess);

        let mut bad = base;
        bad["permissionMode"] = json!("fullAccess");
        assert!(serde_json::from_value::<Profile>(bad).is_err());
    }

    #[test]
    fn local_config_uses_ephemeral_port_and_strong_token() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("Fovea").join("daemon");
        let config = Config::local_at(data_dir.clone()).unwrap();
        assert_eq!(config.data_dir, data_dir);
        assert_eq!(config.port, Some(0));
        assert!(config.agents.is_empty());
        config.validate_data_dir().unwrap();
        config.validate_token().unwrap();
        assert_eq!(config.token.len(), 64);
        assert!(config.token.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(local_token(), local_token());
        assert!(Config::local_at(PathBuf::from("relative")).is_err());
    }

    #[test]
    fn token_and_data_dir_validation_reject_unsafe_values() {
        let mut config: Config = serde_json::from_value(json!({
            "dataDir": "relative/path",
            "token": "short"
        }))
        .unwrap();
        assert!(config.validate_data_dir().is_err());
        assert!(config.validate_token().is_err());

        config.data_dir = std::env::temp_dir();
        config.token = "a".repeat(32);
        assert!(config.validate_data_dir().is_ok());
        assert!(config.validate_token().is_ok());
        config.token = format!("{}\n", "a".repeat(32));
        assert!(config.validate_token().is_err());
        config.token = "a".repeat(257);
        assert!(config.validate_token().is_err());
    }

    #[test]
    fn agents_must_reference_known_homes_and_existing_absolute_paths() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let store = Store::open(&data).unwrap();
        let home = store.default_home().unwrap();
        let script = dir.path().join("agent");
        std::fs::write(&script, b"#!/bin/sh\n").unwrap();

        let mut config: Config = serde_json::from_value(json!({
            "dataDir": data,
            "token": "a".repeat(64),
            "agents": {
                "ok": {
                    "name": "Agent",
                    "homeId": home.id,
                    "executable": script,
                    "cwd": dir.path()
                }
            }
        }))
        .unwrap();
        assert!(config.validate_agents(&store).is_ok());

        config.agents.get_mut("ok").unwrap().home_id = "home_missing".to_owned();
        assert!(config.validate_agents(&store).is_err());
        config.agents.get_mut("ok").unwrap().home_id = home.id.clone();
        config.agents.get_mut("ok").unwrap().cwd = "relative".into();
        assert!(config.validate_agents(&store).is_err());
        config.agents.get_mut("ok").unwrap().cwd = dir.path().to_path_buf();
        config.agents.get_mut("ok").unwrap().executable = dir.path().join("missing");
        assert!(config.validate_agents(&store).is_err());
    }

    #[test]
    fn worker_profiles_are_bounded_and_reject_unknown_execution_fields() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let store = Store::open(&data).unwrap();
        let home = store.default_home().unwrap();

        let mut config: Config = serde_json::from_value(json!({
            "dataDir": data,
            "token": "a".repeat(64),
            "workers": {
                "repo": {
                    "homeId": home.id,
                    "repository": repo,
                    "capability": "git.inspect",
                    "pollIntervalMs": 250
                }
            },
            "grants": {}
        }))
        .unwrap();
        let local = Config::local_at(dir.path().join("local")).unwrap();
        assert!(local.workers.is_empty());
        assert!(local.grants.is_empty());
        assert!(config.validate_workers(&store).is_ok());

        // Unknown fields that could smuggle an arbitrary command are rejected.
        let forged = json!({
            "homeId": home.id,
            "repository": repo,
            "capability": "git.inspect",
            "command": "rm -rf /"
        });
        assert!(serde_json::from_value::<WorkerProfile>(forged).is_err());

        config.workers.get_mut("repo").unwrap().capability = "shell.exec".into();
        assert!(config.validate_workers(&store).is_err());
        config.workers.get_mut("repo").unwrap().capability = "git.inspect".into();

        config.workers.get_mut("repo").unwrap().repository = "relative".into();
        assert!(config.validate_workers(&store).is_err());
        config.workers.get_mut("repo").unwrap().repository = dir.path().join("missing");
        assert!(config.validate_workers(&store).is_err());
        config.workers.get_mut("repo").unwrap().repository = repo.clone();

        config.workers.get_mut("repo").unwrap().poll_interval_ms = Some(5);
        assert!(config.validate_workers(&store).is_err());
        config.workers.get_mut("repo").unwrap().poll_interval_ms = Some(250);

        config.workers.get_mut("repo").unwrap().home_id = "home_missing".into();
        assert!(config.validate_workers(&store).is_err());
        config.workers.get_mut("repo").unwrap().home_id = home.id.clone();

        let duplicate = config.workers["repo"].clone();
        config.workers.insert("duplicate".into(), duplicate);
        assert!(config.validate_workers(&store).is_err());
        config.workers.remove("duplicate");

        config
            .grants
            .insert(home.id.clone(), vec!["shell.exec".into()]);
        assert!(config.validate_workers(&store).is_err());
        config.grants.insert(
            home.id.clone(),
            vec!["git.inspect".into(), "git.inspect".into()],
        );
        assert!(config.validate_workers(&store).is_err());
        config
            .grants
            .insert("home_missing".into(), vec!["git.inspect".into()]);
        assert!(config.validate_workers(&store).is_err());
        config.grants.clear();
    }

    #[test]
    fn apply_grants_only_grants_explicitly_configured_capabilities() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let store = Store::open(&data).unwrap();
        let home = store.default_home().unwrap();
        let mut config: Config = serde_json::from_value(json!({
            "dataDir": data,
            "token": "a".repeat(64),
            "workers": {},
            "grants": {}
        }))
        .unwrap();
        config
            .grants
            .insert(home.id.clone(), vec!["git.inspect".into()]);

        let mut scheduler = fovea_scheduler::Scheduler::open(":memory:").unwrap();
        config.apply_grants(&mut scheduler).unwrap();

        let granted = scheduler
            .rpc(
                &home.id,
                "instructions.create",
                json!({
                    "title": "Allowed read-only inspection",
                    "requiredCapability": "git.inspect",
                    "acceptanceCriteria": [{ "id": "head", "description": "head matches" }]
                }),
            )
            .unwrap();
        assert_eq!(granted["instruction"]["status"], "ready");

        let denied = scheduler
            .rpc(
                &home.id,
                "instructions.create",
                json!({
                    "title": "Unlisted capability",
                    "requiredCapability": "shell.exec",
                    "acceptanceCriteria": [{ "id": "head", "description": "head matches" }]
                }),
            )
            .unwrap();
        assert_eq!(denied["instruction"]["status"], "needsHuman");
        assert_eq!(denied["instruction"]["reason"], "permissionRequired");
        assert_eq!(denied["instruction"]["neededCapability"], "shell.exec");
    }
    #[test]
    fn worker_modes_validate_explicit_bounded_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let store = Store::open(&data).unwrap();
        let home = store.default_home().unwrap();
        let program = dir.path().join("check.cmd");
        std::fs::write(&program, b"").unwrap();
        let make = |worker: serde_json::Value| -> Config {
            serde_json::from_value(json!({
                "dataDir": data,
                "token": "a".repeat(64),
                "workers": {"worker": worker}
            }))
            .unwrap()
        };
        let base = json!({"homeId": home.id, "repository": dir.path()});
        let mut command = base.clone();
        command["capability"] = json!("command.verify");
        command["program"] = json!(program);
        command["args"] = json!(["--check"]);
        command["timeoutMs"] = json!(5000);
        assert!(make(command.clone()).validate_workers(&store).is_ok());
        command["program"] = json!("relative/check");
        assert!(make(command.clone()).validate_workers(&store).is_err());
        command["program"] = json!(program);
        command["timeoutMs"] = json!(0);
        assert!(make(command.clone()).validate_workers(&store).is_err());

        let mut forge = base.clone();
        forge["capability"] = json!("forge.inspect");
        forge["forgeRepository"] = json!("Ariestar/fovea");
        assert!(make(forge.clone()).validate_workers(&store).is_ok());
        forge["forgeRepository"] = json!("../../escape");
        assert!(make(forge.clone()).validate_workers(&store).is_err());
        forge["forgeRepository"] = json!("Ariestar/fovea");
        forge["program"] = json!(program);
        assert!(make(forge).validate_workers(&store).is_err());
    }
}
