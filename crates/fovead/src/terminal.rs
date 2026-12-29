//! Per-connection pseudo-terminal sessions scoped to an agent workspace.
//!
//! Input and resize RPCs address a terminal by `(homeId, agentId, id)` and are
//! checked against the configured agent so one Home cannot drive another
//! Home's shell. Output is pushed to the owning connection as `terminal`
//! frames; a terminal is killed when its connection closes or it is closed.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::{Context, Result, bail, ensure};
use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::config::Profile;

const MAX_DIMENSION: u16 = 500;
const MAX_INPUT_BYTES: usize = 64 * 1024;
const OUTPUT_CHUNK: usize = 8 * 1024;

#[derive(Clone, Default)]
pub struct Terminals {
    inner: Arc<Mutex<Registry>>,
}

#[derive(Default)]
struct Registry {
    next_generation: u64,
    sessions: HashMap<String, Arc<Terminal>>,
}

struct Terminal {
    generation: u64,
    home_id: String,
    agent_id: String,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartParams {
    home_id: String,
    agent_id: String,
    terminal_id: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalParams {
    home_id: String,
    agent_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteParams {
    home_id: String,
    agent_id: String,
    id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResizeParams {
    home_id: String,
    agent_id: String,
    id: String,
    cols: u16,
    rows: u16,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn size(cols: u16, rows: u16) -> Result<PtySize> {
    ensure!(
        (1..=MAX_DIMENSION).contains(&cols) && (1..=MAX_DIMENSION).contains(&rows),
        "terminal size must be between 1 and {MAX_DIMENSION}"
    );
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

#[cfg(windows)]
fn shell() -> (String, Vec<String>) {
    ("powershell.exe".to_string(), vec!["-NoLogo".to_string()])
}

#[cfg(not(windows))]
fn shell() -> (String, Vec<String>) {
    let program = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
    (program, Vec::new())
}

/// Starts a shell and forwards its output to `reply` until exit or disconnect.
///
/// Returns the RPC value plus the generation used to close this exact terminal
/// when the connection's reply channel closes.
pub fn start(
    terminals: &Terminals,
    profile: &Profile,
    params: Value,
    reply: mpsc::Sender<Value>,
) -> Result<(Value, u64)> {
    let params: StartParams =
        serde_json::from_value(params).context("invalid terminal.start params")?;
    ensure!(valid_id(&params.terminal_id), "invalid terminal id");
    ensure!(
        profile.home_id == params.home_id,
        "agent does not belong to this Home"
    );
    let pty_size = size(params.cols, params.rows)?;
    let root = profile.cwd.canonicalize().with_context(|| {
        format!(
            "workspace directory is not available: {}",
            profile.cwd.display()
        )
    })?;

    ensure!(
        !lock(&terminals.inner)
            .sessions
            .contains_key(&params.terminal_id),
        "terminal already exists"
    );
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(pty_size)
        .context("failed to open a terminal")?;
    let (program, args) = shell();
    let mut command = portable_pty::CommandBuilder::new(program);
    command.args(args);
    command.cwd(root);
    #[cfg(not(windows))]
    command.env("TERM", "xterm-256color");
    let mut child = pair
        .slave
        .spawn_command(command)
        .context("failed to start shell")?;
    drop(pair.slave);
    let reader = pair
        .master
        .try_clone_reader()
        .context("failed to read terminal output")?;
    let writer = pair
        .master
        .take_writer()
        .context("failed to write terminal input")?;
    let killer = child.clone_killer();

    let id = params.terminal_id;
    let mut registry = lock(&terminals.inner);
    if registry.sessions.contains_key(&id) {
        drop(registry);
        let _ = child.kill();
        bail!("terminal already exists");
    }
    registry.next_generation = registry.next_generation.wrapping_add(1);
    let generation = registry.next_generation;
    let terminal = Arc::new(Terminal {
        generation,
        home_id: params.home_id,
        agent_id: params.agent_id,
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
    });
    registry.sessions.insert(id.clone(), terminal);
    drop(registry);

    let output_id = id.clone();
    let output_terminals = terminals.clone();
    let output_reply = reply.clone();
    std::thread::Builder::new()
        .name("fovea-terminal-output".into())
        .spawn(move || {
            read_output(
                reader,
                &output_id,
                generation,
                &output_terminals,
                &output_reply,
            );
        })
        .context("failed to start terminal reader")?;

    let wait_id = id.clone();
    let wait_reply = reply;
    let wait_terminals = terminals.clone();
    std::thread::Builder::new()
        .name("fovea-terminal-wait".into())
        .spawn(move || {
            let exit_code = match child.wait() {
                Ok(status) => Some(i64::from(status.exit_code())),
                Err(_) => None,
            };
            wait_terminals.remove(&wait_id, Some(generation));
            let _ = wait_reply.blocking_send(json!({
                "type":"terminalExit","id":wait_id,"exitCode":exit_code
            }));
        })
        .context("failed to start terminal waiter")?;

    Ok((json!({ "id": id }), generation))
}

fn read_output(
    mut reader: Box<dyn Read + Send>,
    id: &str,
    generation: u64,
    terminals: &Terminals,
    reply: &mpsc::Sender<Value>,
) {
    let mut buffer = [0u8; OUTPUT_CHUNK];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => return,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                terminals.close(id, Some(generation));
                return;
            }
        };
        pending.extend_from_slice(&buffer[..read]);
        let text = match std::str::from_utf8(&pending) {
            Ok(text) => {
                let owned = text.to_string();
                pending.clear();
                owned
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if error.error_len().is_none() {
                    let owned = std::str::from_utf8(&pending[..valid])
                        .unwrap_or_default()
                        .to_string();
                    pending.drain(..valid);
                    owned
                } else {
                    let owned = String::from_utf8_lossy(&pending).into_owned();
                    pending.clear();
                    owned
                }
            }
        };
        if text.is_empty() {
            continue;
        }
        // The connection is gone: kill the shell and let the waiter finish.
        if reply
            .blocking_send(json!({"type":"terminal","id":id,"data":text}))
            .is_err()
        {
            terminals.close(id, Some(generation));
            return;
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = lock(&self.killer).kill();
    }
}

impl Terminals {
    /// Runs `terminal.write`, `terminal.resize`, or `terminal.close`.
    pub fn call(&self, profile: &Profile, method: &str, params: Value) -> Result<Value> {
        match method {
            "terminal.write" => {
                let params: WriteParams =
                    serde_json::from_value(params).context("invalid terminal.write params")?;
                ensure!(
                    params.data.len() <= MAX_INPUT_BYTES,
                    "terminal input is too long"
                );
                let terminal =
                    self.owned(profile, &params.home_id, &params.agent_id, &params.id)?;
                let mut writer = lock(&terminal.writer);
                writer
                    .write_all(params.data.as_bytes())
                    .context("failed to write terminal input")?;
                writer.flush().context("failed to flush terminal input")?;
                Ok(json!({ "written": params.data.len() }))
            }
            "terminal.resize" => {
                let params: ResizeParams =
                    serde_json::from_value(params).context("invalid terminal.resize params")?;
                let pty_size = size(params.cols, params.rows)?;
                let terminal =
                    self.owned(profile, &params.home_id, &params.agent_id, &params.id)?;
                lock(&terminal.master)
                    .resize(pty_size)
                    .context("failed to resize terminal")?;
                Ok(json!({ "ok": true }))
            }
            "terminal.close" => {
                let params: TerminalParams =
                    serde_json::from_value(params).context("invalid terminal.close params")?;
                let terminal =
                    self.owned(profile, &params.home_id, &params.agent_id, &params.id)?;
                self.close(&params.id, Some(terminal.generation));
                Ok(json!({ "closed": true }))
            }
            _ => bail!("unknown terminal method"),
        }
    }

    fn owned(
        &self,
        profile: &Profile,
        home_id: &str,
        agent_id: &str,
        id: &str,
    ) -> Result<Arc<Terminal>> {
        ensure!(
            profile.home_id == home_id,
            "agent does not belong to this Home"
        );
        let registry = lock(&self.inner);
        let terminal = registry
            .sessions
            .get(id)
            .cloned()
            .context("terminal not found")?;
        ensure!(
            terminal.home_id == home_id && terminal.agent_id == agent_id,
            "terminal belongs to another agent"
        );
        Ok(terminal)
    }

    /// Kills and removes the terminal `id`, optionally only for one generation.
    pub fn close(&self, id: &str, generation: Option<u64>) {
        let terminal = {
            let mut registry = lock(&self.inner);
            match registry.sessions.get(id) {
                Some(terminal) if generation.is_none_or(|want| terminal.generation == want) => {
                    registry.sessions.remove(id)
                }
                _ => None,
            }
        };
        if let Some(terminal) = terminal {
            let _ = lock(&terminal.killer).kill();
        }
    }

    fn remove(&self, id: &str, generation: Option<u64>) {
        let mut registry = lock(&self.inner);
        if registry
            .sessions
            .get(id)
            .is_some_and(|terminal| generation.is_none_or(|want| terminal.generation == want))
        {
            registry.sessions.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn profile(cwd: &std::path::Path) -> Profile {
        Profile {
            name: "Test".into(),
            home_id: "home-1".into(),
            executable: PathBuf::from("/bin/true"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            model: None,
            permission_mode: fovea_acp::PermissionMode::Ask,
        }
    }

    #[test]
    fn rejects_invalid_ids_sizes_and_foreign_agents() {
        let terminals = Terminals::default();
        let dir = tempfile::tempdir().unwrap();
        let profile = profile(dir.path());
        let reply = mpsc::channel(8).0;
        assert!(
            start(
                &terminals,
                &profile,
                json!({"homeId":"home-1","agentId":"a","terminalId":"../x","cols":80,"rows":24}),
                reply.clone()
            )
            .is_err()
        );
        assert!(
            start(
                &terminals,
                &profile,
                json!({"homeId":"home-1","agentId":"a","terminalId":"ok","cols":0,"rows":24}),
                reply.clone()
            )
            .is_err()
        );
        assert!(
            start(
                &terminals,
                &profile,
                json!({"homeId":"other","agentId":"a","terminalId":"ok","cols":80,"rows":24}),
                reply.clone()
            )
            .is_err()
        );
        assert!(
            terminals
                .call(
                    &profile,
                    "terminal.write",
                    json!({"homeId":"home-1","agentId":"a","id":"missing","data":"x"})
                )
                .is_err()
        );
    }

    #[test]
    fn spawns_a_shell_and_streams_output() {
        let terminals = Terminals::default();
        let dir = tempfile::tempdir().unwrap();
        let profile = profile(dir.path());
        let (reply, mut output) = mpsc::channel(64);
        let (value, generation) = start(
            &terminals,
            &profile,
            json!({"homeId":"home-1","agentId":"a","terminalId":"term-1","cols":80,"rows":24}),
            reply,
        )
        .unwrap();
        assert_eq!(value["id"], "term-1");
        let command = if cfg!(windows) {
            "Write-Output fovea-shell-probe\r\n"
        } else {
            "echo fovea-shell-probe\n"
        };
        terminals
            .call(
                &profile,
                "terminal.write",
                json!({"homeId":"home-1","agentId":"a","id":"term-1","data":command}),
            )
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
        let mut text = String::new();
        while !text.contains("fovea-shell-probe") && std::time::Instant::now() < deadline {
            let Ok(Some(frame)) = output.try_recv().map(Some).or_else(|error| match error {
                mpsc::error::TryRecvError::Empty => Ok(None),
                mpsc::error::TryRecvError::Disconnected => Err(error),
            }) else {
                std::thread::sleep(std::time::Duration::from_millis(20));
                continue;
            };
            if frame["type"] != "terminal" {
                continue;
            }
            let chunk = frame["data"].as_str().unwrap_or_default();
            text.push_str(chunk);
            // A real terminal emulator answers cursor-position queries; the
            // test harness has to play that role for PSReadLine.
            if chunk.contains("\u{1b}[6n") {
                terminals
                    .call(
                        &profile,
                        "terminal.write",
                        json!({"homeId":"home-1","agentId":"a","id":"term-1","data":"\u{1b}[1;1R"}),
                    )
                    .unwrap();
            }
        }
        assert!(
            text.contains("fovea-shell-probe"),
            "terminal output: {text:?}"
        );
        terminals.close("term-1", Some(generation));
        assert!(
            terminals
                .call(
                    &profile,
                    "terminal.resize",
                    json!({"homeId":"home-1","agentId":"a","id":"term-1","cols":100,"rows":30})
                )
                .is_err()
        );
    }
}
