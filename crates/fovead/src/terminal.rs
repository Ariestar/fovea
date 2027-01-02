//! Pseudo-terminal sessions scoped to an agent workspace.
//!
//! Input and resize RPCs address a terminal by `(workspaceId, agentId, id)` and are
//! checked against the configured agent so one Home cannot drive another
//! Home's shell. Terminals outlive individual client connections: output is
//! kept in a bounded buffer and `terminal.attach` replays it before streaming
//! live output to the replacement connection. Closing a terminal kills it.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use anyhow::{Context, Result, bail, ensure};
use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

const MAX_DIMENSION: u16 = 500;
const MAX_INPUT_BYTES: usize = 64 * 1024;
const OUTPUT_CHUNK: usize = 8 * 1024;
const MAX_OUTPUT_CHARS: usize = 128 * 1024;
const SEND_CHUNK_CHARS: usize = 8 * 1024;

#[derive(Clone, Default)]
pub struct Terminals {
    inner: Arc<Mutex<Registry>>,
}

#[derive(Default)]
struct Registry {
    next_generation: u64,
    sessions: HashMap<String, Arc<Terminal>>,
}

struct TerminalOutput {
    data: String,
    /// Absolute character offset of the first retained character.
    start: u64,
    /// Absolute character offset just past the last retained character.
    end: u64,
    next_token: u64,
    subscriber: Option<(u64, mpsc::Sender<Value>)>,
}

struct Terminal {
    generation: u64,
    workspace_id: String,
    agent_id: String,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    output: Mutex<TerminalOutput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartParams {
    workspace_id: String,
    agent_id: String,
    terminal_id: String,
    cols: u16,
    rows: u16,
    #[serde(default, rename = "conversationId")]
    _conversation_id: Option<String>,
    #[serde(default, rename = "projectId")]
    _project_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalParams {
    workspace_id: String,
    agent_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteParams {
    workspace_id: String,
    agent_id: String,
    id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResizeParams {
    workspace_id: String,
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

fn append_output(output: &mut TerminalOutput, text: &str) {
    output.data.push_str(text);
    output.end += text.chars().count() as u64;
    let count = output.data.chars().count();
    if count > MAX_OUTPUT_CHARS {
        let drop_count = count - MAX_OUTPUT_CHARS;
        let byte_end = output
            .data
            .char_indices()
            .nth(drop_count)
            .map(|(index, _)| index)
            .unwrap_or(output.data.len());
        output.data.drain(..byte_end);
        output.start += drop_count as u64;
    }
}

fn slice_from(output: &TerminalOutput, after: u64) -> String {
    if after <= output.start {
        return output.data.clone();
    }
    if after >= output.end {
        return String::new();
    }
    let skip = (after - output.start) as usize;
    output.data.chars().skip(skip).collect()
}

fn send_text_frames(
    reply: &mpsc::Sender<Value>,
    id: &str,
    text: &str,
) -> std::result::Result<(), ()> {
    let chars: Vec<char> = text.chars().collect();
    for chunk in chars.chunks(SEND_CHUNK_CHARS) {
        let data: String = chunk.iter().collect();
        if reply
            .try_send(json!({"type":"terminal","id":id,"data":data}))
            .is_err()
        {
            return Err(());
        }
    }
    Ok(())
}

fn broadcast_output(terminal: &Terminal, id: &str, text: String) {
    let subscriber = {
        let mut output = lock(&terminal.output);
        append_output(&mut output, &text);
        output.subscriber.clone()
    };
    if let Some((token, tx)) = subscriber
        && tx
            .blocking_send(json!({"type":"terminal","id":id,"data":text}))
            .is_err()
    {
        let mut output = lock(&terminal.output);
        if output
            .subscriber
            .as_ref()
            .is_some_and(|(current, _)| *current == token)
        {
            output.subscriber = None;
        }
    }
}

/// Starts a shell in `root`. Output is buffered until a connection attaches.
pub fn start(
    terminals: &Terminals,
    workspace_id: &str,
    agent_id: &str,
    root: &std::path::Path,
    interactive: Option<&std::path::Path>,
    params: Value,
) -> Result<(Value, u64)> {
    let params: StartParams =
        serde_json::from_value(params).context("invalid terminal.start params")?;
    ensure!(valid_id(&params.terminal_id), "invalid terminal id");
    ensure!(
        params.workspace_id == workspace_id && params.agent_id == agent_id,
        "terminal target does not match the resolved agent"
    );
    let pty_size = size(params.cols, params.rows)?;
    let root = root
        .canonicalize()
        .with_context(|| format!("workspace directory is not available: {}", root.display()))?;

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
    let mut command = if let Some(path) = interactive {
        portable_pty::CommandBuilder::new(path)
    } else {
        let (program, args) = shell();
        let mut command = portable_pty::CommandBuilder::new(program);
        command.args(args);
        command
    };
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
        workspace_id: params.workspace_id,
        agent_id: params.agent_id,
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
        output: Mutex::new(TerminalOutput {
            data: String::new(),
            start: 0,
            end: 0,
            next_token: 0,
            subscriber: None,
        }),
    });
    registry.sessions.insert(id.clone(), terminal.clone());
    drop(registry);

    let output_id = id.clone();
    let output_terminal = terminal.clone();
    let reader_thread = std::thread::Builder::new()
        .name("fovea-terminal-output".into())
        .spawn(move || read_output(reader, &output_id, &output_terminal))
        .context("failed to start terminal reader")?;

    let wait_id = id.clone();
    let wait_terminals = terminals.clone();
    std::thread::Builder::new()
        .name("fovea-terminal-wait".into())
        .spawn(move || {
            let exit_code = match child.wait() {
                Ok(status) => Some(i64::from(status.exit_code())),
                Err(_) => None,
            };
            let _ = reader_thread.join();
            wait_terminals.emit_exit(&wait_id, generation, exit_code);
            wait_terminals.remove(&wait_id, Some(generation));
        })
        .context("failed to start terminal waiter")?;

    Ok((json!({ "id": id }), generation))
}

fn read_output(mut reader: Box<dyn Read + Send>, id: &str, terminal: &Terminal) {
    let mut buffer = [0u8; OUTPUT_CHUNK];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => return,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return,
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
        if !text.is_empty() {
            broadcast_output(terminal, id, text);
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = lock(&self.killer).kill();
    }
}

impl Terminals {
    /// Snapshot of retained output for `terminal.attach`; activate after the
    /// RPC result is queued so the snapshot always precedes live frames.
    pub fn snapshot(&self, workspace_id: &str, agent_id: &str, id: &str) -> Result<(Value, u64)> {
        let terminal = self.owned(workspace_id, agent_id, id)?;
        let output = lock(&terminal.output);
        Ok((
            json!({
                "id": id,
                "data": output.data,
                "start": output.start,
                "end": output.end,
            }),
            terminal.generation,
        ))
    }

    /// Replays buffered output after `after` and subscribes `reply` atomically.
    pub fn activate(
        &self,
        workspace_id: &str,
        agent_id: &str,
        id: &str,
        generation: u64,
        after: u64,
        reply: &mpsc::Sender<Value>,
    ) -> Result<()> {
        let terminal = self.owned(workspace_id, agent_id, id)?;
        ensure!(
            terminal.generation == generation,
            "terminal generation changed"
        );
        let mut output = lock(&terminal.output);
        let pending = slice_from(&output, after);
        let chunk_count = pending.chars().count().div_ceil(SEND_CHUNK_CHARS);
        if reply.capacity() < chunk_count + 1 {
            bail!("connection is busy; retry terminal attach");
        }
        if send_text_frames(reply, id, &pending).is_err() {
            bail!("connection closed while attaching terminal");
        }
        output.next_token = output.next_token.wrapping_add(1);
        let token = output.next_token;
        output.subscriber = Some((token, reply.clone()));
        Ok(())
    }

    /// Runs `terminal.write`, `terminal.resize`, or `terminal.close`.
    pub fn call(
        &self,
        workspace_id: &str,
        agent_id: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        match method {
            "terminal.write" => {
                let params: WriteParams =
                    serde_json::from_value(params).context("invalid terminal.write params")?;
                ensure!(
                    params.workspace_id == workspace_id && params.agent_id == agent_id,
                    "terminal target does not match the resolved agent"
                );
                ensure!(
                    params.data.len() <= MAX_INPUT_BYTES,
                    "terminal input is too long"
                );
                let terminal = self.owned(workspace_id, agent_id, &params.id)?;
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
                ensure!(
                    params.workspace_id == workspace_id && params.agent_id == agent_id,
                    "terminal target does not match the resolved agent"
                );
                let pty_size = size(params.cols, params.rows)?;
                let terminal = self.owned(workspace_id, agent_id, &params.id)?;
                lock(&terminal.master)
                    .resize(pty_size)
                    .context("failed to resize terminal")?;
                Ok(json!({ "ok": true }))
            }
            "terminal.close" => {
                let params: TerminalParams =
                    serde_json::from_value(params).context("invalid terminal.close params")?;
                ensure!(
                    params.workspace_id == workspace_id && params.agent_id == agent_id,
                    "terminal target does not match the resolved agent"
                );
                let terminal = self.owned(workspace_id, agent_id, &params.id)?;
                self.close(&params.id, Some(terminal.generation));
                Ok(json!({ "closed": true }))
            }
            _ => bail!("unknown terminal method"),
        }
    }

    fn owned(&self, workspace_id: &str, agent_id: &str, id: &str) -> Result<Arc<Terminal>> {
        let registry = lock(&self.inner);
        let terminal = registry
            .sessions
            .get(id)
            .cloned()
            .context("terminal not found")?;
        ensure!(
            terminal.workspace_id == workspace_id && terminal.agent_id == agent_id,
            "terminal belongs to another agent"
        );
        Ok(terminal)
    }

    fn emit_exit(&self, id: &str, generation: u64, exit_code: Option<i64>) {
        let terminal = {
            let registry = lock(&self.inner);
            registry.sessions.get(id).cloned()
        };
        let Some(terminal) = terminal else {
            return;
        };
        if terminal.generation != generation {
            return;
        }
        let subscriber = lock(&terminal.output).subscriber.clone();
        if let Some((_, tx)) = subscriber {
            let _ = tx.blocking_send(json!({
                "type":"terminalExit","id":id,"exitCode":exit_code
            }));
        }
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
    use super::*;

    fn attach(terminals: &Terminals, id: &str) -> mpsc::Receiver<Value> {
        let (tx, rx) = mpsc::channel(64);
        let (snapshot, generation) = terminals.snapshot("home-1", "a", id).unwrap();
        let end = snapshot["end"].as_u64().unwrap();
        terminals
            .activate("home-1", "a", id, generation, end, &tx)
            .unwrap();
        assert!(snapshot["data"].is_string());
        rx
    }

    #[test]
    fn rejects_invalid_ids_sizes_and_foreign_agents() {
        let terminals = Terminals::default();
        let dir = tempfile::tempdir().unwrap();
        assert!(
            start(
                &terminals,
                "home-1",
                "a",
                dir.path(),
                None,
                json!({"workspaceId":"home-1","agentId":"a","terminalId":"../x","cols":80,"rows":24})
            )
            .is_err()
        );
        assert!(
            start(
                &terminals,
                "home-1",
                "a",
                dir.path(),
                None,
                json!({"workspaceId":"home-1","agentId":"a","terminalId":"ok","cols":0,"rows":24})
            )
            .is_err()
        );
        assert!(
            start(
                &terminals,
                "home-1",
                "a",
                dir.path(),
                None,
                json!({"workspaceId":"other","agentId":"a","terminalId":"ok","cols":80,"rows":24})
            )
            .is_err()
        );
        assert!(
            terminals
                .call(
                    "home-1",
                    "a",
                    "terminal.write",
                    json!({"workspaceId":"home-1","agentId":"a","id":"missing","data":"x"})
                )
                .is_err()
        );
    }

    #[test]
    fn spawns_a_shell_buffers_output_and_reattaches() {
        let terminals = Terminals::default();
        let dir = tempfile::tempdir().unwrap();
        let (value, generation) = start(
            &terminals,
            "home-1",
            "a",
            dir.path(),
            None,
            json!({
                "workspaceId":"home-1",
                "agentId":"a",
                "terminalId":"term-1",
                "cols":80,
                "rows":24,
                "conversationId":"line_1"
            }),
        )
        .unwrap();
        assert_eq!(value["id"], "term-1");
        let mut output = attach(&terminals, "term-1");
        let command = if cfg!(windows) {
            "Write-Output fovea-shell-probe\r\n"
        } else {
            "echo fovea-shell-probe\n"
        };
        terminals
            .call(
                "home-1",
                "a",
                "terminal.write",
                json!({"workspaceId":"home-1","agentId":"a","id":"term-1","data":command}),
            )
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
        let mut text = String::new();
        let mut detached = false;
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
            let chunk = frame["data"].as_str().unwrap_or_default().to_owned();
            text.push_str(&chunk);
            // A real terminal emulator answers cursor-position queries; the
            // test harness has to play that role for PSReadLine.
            if chunk.contains("\u{1b}[6n") {
                terminals
                    .call(
                        "home-1",
                        "a",
                        "terminal.write",
                        json!({"workspaceId":"home-1","agentId":"a","id":"term-1","data":"\u{1b}[1;1R"}),
                    )
                    .unwrap();
            }
            if text.contains("fovea-shell-probe") && !detached {
                // Simulate a dropped client connection, then attach again and
                // check the retained output snapshot replays the session.
                drop(output);
                detached = true;
                std::thread::sleep(std::time::Duration::from_millis(80));
                let (snapshot, generation_) = terminals.snapshot("home-1", "a", "term-1").unwrap();
                assert_eq!(generation_, generation);
                let start = snapshot["start"].as_u64().unwrap();
                let end = snapshot["end"].as_u64().unwrap();
                assert!(end >= start);
                let retained = snapshot["data"].as_str().unwrap();
                assert!(
                    retained.contains("fovea-shell-probe"),
                    "retained output: {retained:?}"
                );
                output = attach(&terminals, "term-1");
            }
        }
        assert!(
            text.contains("fovea-shell-probe"),
            "terminal output: {text:?}"
        );

        // A foreign Home/agent cannot attach to or drive the terminal.
        assert!(terminals.snapshot("home-2", "a", "term-1").is_err());
        assert!(terminals.snapshot("home-1", "b", "term-1").is_err());

        terminals.close("term-1", Some(generation));
        assert!(
            terminals
                .call(
                    "home-1",
                    "a",
                    "terminal.resize",
                    json!({"workspaceId":"home-1","agentId":"a","id":"term-1","cols":100,"rows":30})
                )
                .is_err()
        );
    }
}
