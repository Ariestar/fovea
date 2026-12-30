#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fovea_acp::{Command, Event, PermissionMode};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// Scratch directory that removes itself when the test ends.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("fovea-acp-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&path).expect("create test temp dir");
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Returns the compiled mock ACP agent, compiling it once per test binary.
pub fn mock_agent() -> PathBuf {
    static MOCK: OnceLock<PathBuf> = OnceLock::new();
    MOCK.get_or_init(compile_mock).clone()
}

fn compile_mock() -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_agent.rs");
    let out_dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    std::fs::create_dir_all(&out_dir).expect("create target temp dir");
    let executable = out_dir.join(format!(
        "fovea-acp-mock-agent-{}{}",
        std::process::id(),
        std::env::consts::EXE_SUFFIX
    ));
    let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".to_owned());
    let mut rustc_command = StdCommand::new(rustc);
    rustc_command.arg("--edition=2021");
    // Use the same Windows ABI as the test binary. In particular, an MSVC host
    // rustc may not have MSVC link libraries available when the workspace is
    // built for the GNU target.
    if cfg!(all(windows, target_env = "gnu")) {
        rustc_command
            .arg("--target")
            .arg(format!("{}-pc-windows-gnu", std::env::consts::ARCH));
    }
    let output = rustc_command
        .arg(&source)
        .arg("-o")
        .arg(&executable)
        .output()
        .expect("run rustc for the mock ACP agent");
    if !output.status.success() {
        panic!(
            "failed to compile mock ACP agent\nstatus: {}\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    executable
}

/// Drives one [`fovea_acp::run`] invocation against the mock agent.
pub struct Harness {
    commands: Option<mpsc::Sender<Command>>,
    events: mpsc::Receiver<Event>,
    task: Option<JoinHandle<anyhow::Result<()>>>,
    dir: TempDir,
    notice: Option<mpsc::Receiver<String>>,
}

impl Harness {
    pub fn spawn(scenario: &str) -> Self {
        Self::spawn_inner(scenario, None)
    }

    /// Runs the bridge with an optional stored ACP session id and returns the
    /// session notice channel alongside it.
    pub fn spawn_resume(scenario: &str, session_id: Option<&str>) -> Self {
        Self::spawn_inner(scenario, session_id.map(str::to_owned))
    }

    fn spawn_inner(scenario: &str, resume_session: Option<String>) -> Self {
        let dir = TempDir::new(scenario);
        let executable = mock_agent();
        let args = vec![
            scenario.to_owned(),
            dir.path().to_string_lossy().into_owned(),
        ];
        let cwd = dir.path().to_path_buf();
        let (command_tx, command_rx) = mpsc::channel(16);
        let (event_tx, event_rx) = mpsc::channel(16);
        let (notice_tx, notice_rx) = mpsc::channel::<String>(4);
        let task = tokio::spawn(async move {
            let notice = std::sync::Arc::new(move |session_id: String| {
                let _ = notice_tx.try_send(session_id);
            });
            fovea_acp::run_resume(
                executable,
                args,
                cwd,
                resume_session,
                Some(notice),
                Vec::new(),
                command_rx,
                event_tx,
            )
            .await
        });
        Self {
            commands: Some(command_tx),
            events: event_rx,
            task: Some(task),
            dir,
            notice: Some(notice_rx),
        }
    }

    /// Takes the session id reported by the bridge handshake (created or loaded).
    pub async fn session_notice(&mut self) -> Option<String> {
        let mut rx = self.notice.take()?;
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .ok()
            .flatten()
    }

    pub fn dir(&self) -> &Path {
        self.dir.path()
    }

    fn command_sender(&self) -> &mpsc::Sender<Command> {
        self.commands
            .as_ref()
            .expect("command channel is still open")
    }

    pub async fn send(&self, command: Command) {
        self.command_sender()
            .send(command)
            .await
            .expect("send command to bridge");
    }

    pub async fn prompt(&self, id: &str, text: &str) {
        self.prompt_with_mode(id, text, PermissionMode::Ask).await;
    }

    pub async fn prompt_with_mode(&self, id: &str, text: &str, permission_mode: PermissionMode) {
        self.send(Command::Prompt {
            id: id.to_owned(),
            text: text.to_owned(),
            permission_mode,
            model: None,
            configs: Vec::new(),
            mode: None,
        })
        .await;
    }

    pub async fn prompt_with_model(&self, id: &str, text: &str, model: Option<&str>) {
        self.send(Command::Prompt {
            id: id.to_owned(),
            text: text.to_owned(),
            permission_mode: PermissionMode::Ask,
            model: model.map(str::to_owned),
            configs: Vec::new(),
            mode: None,
        })
        .await;
    }

    pub async fn prompt_with_options(
        &self,
        id: &str,
        text: &str,
        model: Option<&str>,
        configs: &[(&str, &str)],
    ) {
        self.send(Command::Prompt {
            id: id.to_owned(),
            text: text.to_owned(),
            permission_mode: PermissionMode::Ask,
            model: model.map(str::to_owned),
            configs: configs
                .iter()
                .map(|(id, value)| fovea_acp::ConfigValue {
                    id: (*id).to_owned(),
                    value: (*value).to_owned(),
                })
                .collect(),
            mode: None,
        })
        .await;
    }

    pub async fn prompt_with_mode_id(
        &self,
        id: &str,
        text: &str,
        model: Option<&str>,
        configs: &[(&str, &str)],
        mode: Option<&str>,
    ) {
        self.send(Command::Prompt {
            id: id.to_owned(),
            text: text.to_owned(),
            permission_mode: PermissionMode::Ask,
            model: model.map(str::to_owned),
            configs: configs
                .iter()
                .map(|(id, value)| fovea_acp::ConfigValue {
                    id: (*id).to_owned(),
                    value: (*value).to_owned(),
                })
                .collect(),
            mode: mode.map(str::to_owned),
        })
        .await;
    }

    pub async fn cancel(&self, id: &str) {
        self.send(Command::Cancel { id: id.to_owned() }).await;
    }

    pub async fn decide(&self, request_id: &str, option_id: Option<&str>) {
        self.send(Command::PermissionDecision {
            request_id: request_id.to_owned(),
            option_id: option_id.map(str::to_owned),
        })
        .await;
    }

    /// Asserts the bridge emits no event for `wait` (used to prove Ask mode
    /// waits for a decision instead of auto-answering).
    pub async fn expect_no_event(&mut self, wait: Duration) {
        if let Ok(event) = tokio::time::timeout(wait, self.events.recv()).await {
            panic!("unexpected bridge event while waiting: {event:?}");
        }
    }

    pub async fn next_event(&mut self) -> Event {
        tokio::time::timeout(Duration::from_secs(10), self.events.recv())
            .await
            .expect("timed out waiting for a bridge event")
            .expect("bridge event channel closed unexpectedly")
    }

    pub fn close_commands(&mut self) {
        self.commands.take();
    }

    pub async fn wait_for_file(&self, name: &str) -> PathBuf {
        let path = self.dir.path().join(name);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !path.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {}",
                path.display()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        path
    }

    pub async fn wait_ready(&self) {
        self.wait_for_file("ready").await;
    }

    pub async fn pid(&self) -> u32 {
        let path = self.wait_for_file("pid").await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if let Ok(text) = std::fs::read_to_string(&path)
                && let Ok(pid) = text.trim().parse()
            {
                return pid;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "could not read a pid from {}",
                path.display()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Closes the command channel and waits for `run` to return.
    pub async fn finish(&mut self) -> anyhow::Result<()> {
        self.close_commands();
        self.wait().await
    }

    /// Waits for `run` to return while leaving the command channel open.
    pub async fn wait(&mut self) -> anyhow::Result<()> {
        let Some(mut task) = self.task.take() else {
            return Ok(());
        };
        match tokio::time::timeout(Duration::from_secs(12), &mut task).await {
            Ok(joined) => {
                joined.map_err(|error| anyhow::anyhow!("bridge task failed: {error}"))??;
            }
            Err(_) => {
                task.abort();
                anyhow::bail!("bridge task did not stop within 12 seconds");
            }
        }
        Ok(())
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
        self.commands.take();
    }
}

pub fn process_exists(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let filter = format!("PID eq {pid}");
        let output = StdCommand::new("tasklist")
            .args(["/FI", &filter, "/NH", "/FO", "CSV"])
            .output()
            .expect("run tasklist");
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
    }
    #[cfg(not(windows))]
    {
        StdCommand::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}

pub async fn wait_process_gone(pid: u32) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while process_exists(pid) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "agent process {pid} still exists after shutdown"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}
