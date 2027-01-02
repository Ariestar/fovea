//! The daemon owns ACP discovery and interactive launch capabilities.
use std::path::Path;

use serde_json::{Value, json};

#[cfg(unix)]
fn installed_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn installed_file(path: &Path) -> bool {
    path.metadata().is_ok_and(|metadata| metadata.is_file())
}

struct Preset {
    id: &'static str,
    name: &'static str,
    binaries: &'static [&'static str],
    args: &'static [&'static str],
    interactive: &'static str,
}
const PRESETS: &[Preset] = &[
    Preset {
        id: "claude-code",
        interactive: "claude",
        name: "Claude Code",
        binaries: &[
            "claude-agent-acp.exe",
            "claude-agent-acp",
            "claude-code-acp.exe",
            "claude-code-acp",
        ],
        args: &[],
    },
    Preset {
        id: "codex",
        interactive: "codex",
        name: "Codex",
        binaries: &["codex.exe", "codex"],
        args: &["app-server"],
    },
    Preset {
        id: "opencode",
        interactive: "opencode",
        name: "OpenCode",
        binaries: &["opencode.exe", "opencode"],
        args: &["acp"],
    },
    Preset {
        id: "gemini",
        interactive: "gemini",
        name: "Gemini CLI",
        binaries: &["gemini.exe", "gemini"],
        args: &["--experimental-acp"],
    },
    Preset {
        id: "qwen",
        interactive: "qwen",
        name: "Qwen Code",
        binaries: &["qwen.exe", "qwen", "qwen-code.exe", "qwen-code"],
        args: &["--experimental-acp"],
    },
    Preset {
        id: "copilot",
        interactive: "copilot",
        name: "GitHub Copilot",
        binaries: &["copilot.exe", "copilot"],
        args: &["--acp"],
    },
    Preset {
        id: "cursor",
        interactive: "cursor-agent",
        name: "Cursor Agent",
        binaries: &["cursor-agent.exe", "cursor-agent"],
        args: &["acp"],
    },
    Preset {
        id: "goose",
        interactive: "goose",
        name: "Goose",
        binaries: &["goose.exe", "goose"],
        args: &["acp"],
    },
];
/// Resolves a stored agent profile to the known adapter preset that owns its
/// native system configuration layout.
pub fn preset_id_for(executable: &Path) -> Option<&'static str> {
    let name = executable.file_name()?.to_str()?;
    PRESETS
        .iter()
        .find(|preset| {
            preset
                .binaries
                .iter()
                .any(|binary| name.eq_ignore_ascii_case(binary))
        })
        .map(|preset| preset.id)
}

/// Resolve the interactive CLI on the daemon host. The client can only request this capability,
/// never provide program paths or shell text.
pub fn interactive_program(adapter: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    interactive_in(adapter, &path)
}

fn interactive_in(adapter: &str, path: &std::ffi::OsStr) -> Option<std::path::PathBuf> {
    let name = std::path::Path::new(adapter).file_name()?.to_str()?;
    let preset = PRESETS.iter().find(|item| {
        item.binaries
            .iter()
            .any(|bin| name.eq_ignore_ascii_case(bin))
    })?;
    let program = format!("{}{}", preset.interactive, std::env::consts::EXE_SUFFIX);
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&program))
        .find(|p| installed_file(p))
}

pub(crate) fn discover_agents_in(path: &std::ffi::OsStr) -> Vec<Value> {
    let dirs: Vec<_> = std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .collect();
    let mut found = Vec::new();
    for preset in PRESETS {
        let mut executable: Option<std::path::PathBuf> = None;
        for dir in &dirs {
            for binary in preset.binaries {
                let candidate = dir.join(binary);
                if installed_file(&candidate) {
                    executable = Some(candidate);
                    break;
                }
            }
            if executable.is_some() {
                break;
            }
        }
        if let Some(executable) = executable {
            found.push(json!({
                "id": preset.id,
                "name": preset.name,
                "executable": executable.to_string_lossy(),
                "args": preset.args,
            }));
        }
    }
    #[derive(serde::Deserialize)]
    struct RegistryEntry {
        id: String,
        name: String,
        bin: String,
        args: Vec<String>,
    }
    let entries: Vec<RegistryEntry> = serde_json::from_str(include_str!("acp-registry.json"))
        .expect("checked-in ACP discovery catalog must be valid");
    for entry in entries {
        let binary = format!("{}{}", entry.bin, std::env::consts::EXE_SUFFIX);
        if let Some(path) = dirs
            .iter()
            .map(|dir| dir.join(&binary))
            .find(|p| installed_file(p))
        {
            found
                .push(json!({"id":entry.id,"name":entry.name,"executable":path,"args":entry.args}));
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::interactive_in;

    #[test]
    fn native_codex_and_registry_agents_use_their_own_arguments() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["codex", "cline"] {
            let binary = dir
                .path()
                .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
            std::fs::write(&binary, []).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(binary, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let found = super::discover_agents_in(&std::env::join_paths([dir.path()]).unwrap());
        assert_eq!(found.len(), 2);
        assert_eq!(found[0]["args"], serde_json::json!(["app-server"]));
        assert_eq!(found[1]["args"], serde_json::json!(["--acp"]));
    }

    #[test]
    fn interactive_launch_requires_a_known_adapter_and_installed_native_cli() {
        let dir = tempfile::tempdir().unwrap();
        let path = std::env::join_paths([dir.path()]).unwrap();
        assert!(interactive_in("claude-agent-acp", &path).is_none());
        let binary = dir
            .path()
            .join(format!("claude{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&binary, []).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(interactive_in("claude-agent-acp", &path), Some(binary));
        assert!(interactive_in("unknown", &path).is_none());
    }
}
