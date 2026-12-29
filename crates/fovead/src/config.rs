//! Daemon configuration and startup validation.

use std::collections::BTreeMap;
use std::path::PathBuf;

use anyhow::{Result, ensure};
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

/// Parsed `fovead` configuration file.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Config {
    pub(crate) data_dir: PathBuf,
    pub(crate) port: Option<u16>,
    pub(crate) token: String,
    #[serde(default)]
    pub(crate) agents: BTreeMap<String, Profile>,
}

impl Config {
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
}
