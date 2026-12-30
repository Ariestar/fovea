//! Controlled execution of external workspace CLIs (`git`, `cafe`).
//!
//! Every command runs with stdin closed, captures stdout/stderr concurrently
//! with a hard per-stream byte budget, enforces a deadline, and can be
//! cooperatively cancelled. The child is killed and reaped on timeout or
//! cancellation so a wedged command cannot hold the daemon request forever.

use std::ffi::OsString;
use std::io::{self, Read};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

const POLL_INTERVAL: Duration = Duration::from_millis(10);
const PIPE_DRAIN_GRACE: Duration = Duration::from_secs(2);
const READ_CHUNK_BYTES: usize = 8 * 1024;
const INITIAL_BUFFER_BYTES: usize = 64 * 1024;

/// A shared cancellation flag that can be set from another thread.
#[derive(Clone, Default)]
pub(crate) struct CancelToken {
    cancelled: Arc<AtomicBool>,
}

// Cooperative cancellation is part of the controlled runner contract. The
// workspace RPC layer currently relies on deadlines, while callers and tests
// can pass a token to stop an in-flight command.
#[allow(dead_code)]
impl CancelToken {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// One controlled process invocation.
pub(crate) struct ExecRequest<'a> {
    pub program: &'a str,
    pub args: Vec<OsString>,
    pub cwd: Option<&'a Path>,
    pub env: &'a [(&'a str, &'a str)],
    /// Maximum retained bytes for each of stdout and stderr. Bytes past the
    /// budget are drained and discarded, never buffered.
    pub output_limit: usize,
    pub timeout: Duration,
    pub cancel: Option<&'a CancelToken>,
    pub label: &'a str,
}

/// Captured result of a controlled command.
pub(crate) struct CommandOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub timed_out: bool,
    pub cancelled: bool,
}

impl CommandOutput {
    pub(crate) fn success(&self) -> bool {
        !self.cancelled && !self.timed_out && self.status.success()
    }

    pub(crate) fn exit_code(&self) -> Option<i32> {
        self.status.code()
    }

    pub(crate) fn truncated(&self) -> bool {
        self.stdout_truncated || self.stderr_truncated
    }

    /// Human-readable failure including termination reason, exit code and
    /// captured diagnostics.
    pub(crate) fn failure_message(&self, label: &str) -> String {
        if self.cancelled {
            return format!("{label} was cancelled");
        }
        if self.timed_out {
            return format!("{label} timed out");
        }
        let detail = {
            let stderr = String::from_utf8_lossy(&self.stderr);
            let trimmed = stderr.trim();
            if trimmed.is_empty() {
                String::from_utf8_lossy(&self.stdout).trim().to_owned()
            } else {
                trimmed.to_owned()
            }
        };
        let status = match self.exit_code() {
            Some(code) => format!("exit code {code}"),
            None => "terminated by signal".to_owned(),
        };
        let truncated = if self.truncated() {
            " (output truncated)"
        } else {
            ""
        };
        if detail.is_empty() {
            format!("{label} failed with {status}{truncated}")
        } else {
            format!("{label} failed with {status}{truncated}: {detail}")
        }
    }
}

/// Runs one command under the output budget, deadline and cancellation rules.
pub(crate) fn run(request: ExecRequest<'_>) -> Result<CommandOutput> {
    if request.cancel.is_some_and(CancelToken::is_cancelled) {
        bail!("{} was cancelled before starting", request.label);
    }
    let mut command = Command::new(request.program);
    command.args(&request.args);
    if let Some(cwd) = request.cwd {
        command.current_dir(cwd);
    }
    for (key, value) in request.env {
        command.env(key, value);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        // A console child can spawn grandchildren. Own a process group so
        // timeout/cancellation cannot leave those grandchildren running.
        command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .with_context(|| format!("failed to run {}", request.label))?;
    let stdout = child.stdout.take().context("capturing command stdout")?;
    let stderr = child.stderr.take().context("capturing command stderr")?;
    let stdout_reader = spawn_reader(stdout, request.output_limit);
    let stderr_reader = spawn_reader(stderr, request.output_limit);

    let deadline = Instant::now() + request.timeout;
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        if request.cancel.is_some_and(CancelToken::is_cancelled) {
            cancelled = true;
            terminate(&mut child);
            break child
                .wait()
                .with_context(|| format!("waiting for {}", request.label))?;
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                terminate(&mut child);
                let _ = child.wait();
                return Err(error).with_context(|| format!("waiting for {}", request.label));
            }
        }
        let now = Instant::now();
        if now >= deadline {
            timed_out = true;
            terminate(&mut child);
            break child
                .wait()
                .with_context(|| format!("waiting for {}", request.label))?;
        }
        thread::sleep((deadline - now).min(POLL_INTERVAL));
    };
    let (stdout, stdout_truncated) = collect_reader(stdout_reader)?;
    let (stderr, stderr_truncated) = collect_reader(stderr_reader)?;
    Ok(CommandOutput {
        status,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        timed_out,
        cancelled,
    })
}

fn terminate(child: &mut Child) {
    terminate_tree(child.id());
    let _ = child.kill();
}

#[cfg(unix)]
fn terminate_tree(pid: u32) {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    if let Ok(pid) = i32::try_from(pid) {
        // SAFETY: negative pid addresses only the process group created above.
        unsafe {
            kill(-pid, 9);
        }
    }
}

#[cfg(windows)]
fn terminate_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // joblib would be preferable, but the tree rooted at this exact pid can
    // be reaped without affecting unrelated processes. The process exits
    // asynchronously; the pipes are drained in bounded time below.
    let Some(system_root) = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
    else {
        return;
    };
    let system_taskkill = system_root.join("System32").join("taskkill.exe");
    let _ = Command::new(system_taskkill)
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

type ReaderResult = io::Result<(Vec<u8>, bool)>;

fn spawn_reader<R>(mut pipe: R, limit: usize) -> mpsc::Receiver<ReaderResult>
where
    R: Read + Send + 'static,
{
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(read_limited(&mut pipe, limit));
    });
    receiver
}

/// Reads a pipe to EOF, retaining at most `limit` bytes while still draining
/// the rest so the child never blocks on a full pipe.
fn read_limited(reader: &mut impl Read, limit: usize) -> ReaderResult {
    let mut bytes = Vec::with_capacity(limit.min(INITIAL_BUFFER_BYTES));
    let mut truncated = false;
    let mut chunk = [0u8; READ_CHUNK_BYTES];
    loop {
        let read = match reader.read(&mut chunk) {
            Ok(0) => return Ok((bytes, truncated)),
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if bytes.len() >= limit {
            truncated = true;
            continue;
        }
        let take = (limit - bytes.len()).min(read);
        let needed = bytes.len() + take;
        if bytes.capacity() < needed {
            let target = (bytes.capacity().max(READ_CHUNK_BYTES) * 2).clamp(needed, limit);
            bytes.reserve_exact(target - bytes.len());
        }
        bytes.extend_from_slice(&chunk[..take]);
        if take < read {
            truncated = true;
        }
    }
}

fn collect_reader(receiver: mpsc::Receiver<ReaderResult>) -> Result<(Vec<u8>, bool)> {
    match receiver.recv_timeout(PIPE_DRAIN_GRACE) {
        Ok(result) => result.context("reading command output"),
        Err(_) => Ok((Vec::new(), true)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Instant;

    use tempfile::tempdir;

    fn git_request<'a>(
        root: &'a Path,
        args: Vec<OsString>,
        output_limit: usize,
        timeout: Duration,
        cancel: Option<&'a CancelToken>,
    ) -> ExecRequest<'a> {
        ExecRequest {
            program: "git",
            args,
            cwd: Some(root),
            env: &[("GIT_TERMINAL_PROMPT", "0")],
            output_limit,
            timeout,
            cancel,
            label: "git",
        }
    }

    #[test]
    fn captures_output_and_preserves_exit_code() {
        let dir = tempdir().unwrap();
        let output = run(ExecRequest {
            program: "git",
            args: vec!["--version".into()],
            cwd: None,
            env: &[],
            output_limit: 4096,
            timeout: Duration::from_secs(10),
            cancel: None,
            label: "git",
        })
        .unwrap();
        assert!(output.success());
        assert_eq!(output.exit_code(), Some(0));
        assert!(!output.truncated());
        assert!(String::from_utf8_lossy(&output.stdout).contains("git version"));

        let failed = run(git_request(
            dir.path(),
            vec!["rev-parse".into(), "--verify".into(), "HEAD".into()],
            4096,
            Duration::from_secs(10),
            None,
        ))
        .unwrap();
        assert!(!failed.success());
        assert_eq!(failed.exit_code(), Some(128));
        assert!(!failed.stderr.is_empty());
        assert!(failed.failure_message("git").contains("exit code 128"));
    }

    #[test]
    fn respects_working_directory() {
        let dir = tempdir().unwrap();
        let output = run(git_request(
            dir.path(),
            vec!["init".into(), "-q".into(), ".".into()],
            4096,
            Duration::from_secs(10),
            None,
        ))
        .unwrap();
        assert!(output.success(), "{}", output.failure_message("git"));
        assert!(dir.path().join(".git").is_dir());
    }

    #[test]
    fn output_limit_caps_memory_but_drains_and_keeps_exit_code() {
        let dir = tempdir().unwrap();
        let big = dir.path().join("big.txt");
        let contents = "x".repeat(64 * 1024);
        fs::write(&big, contents).unwrap();
        let output = run(ExecRequest {
            program: "git",
            args: vec![
                "diff".into(),
                "--no-index".into(),
                "--no-ext-diff".into(),
                "--no-color".into(),
                "--".into(),
                "/dev/null".into(),
                big.into_os_string(),
            ],
            cwd: None,
            env: &[("GIT_TERMINAL_PROMPT", "0")],
            output_limit: 1024,
            timeout: Duration::from_secs(10),
            cancel: None,
            label: "git",
        })
        .unwrap();
        assert_eq!(output.stdout.len(), 1024);
        assert!(output.stdout_truncated);
        assert!(output.truncated());
        assert_eq!(output.exit_code(), Some(1));
        assert!(!output.timed_out);
    }

    #[cfg(windows)]
    fn blocking_command() -> (&'static str, Vec<OsString>) {
        (
            "cmd",
            vec!["/C".into(), "ping -n 10 127.0.0.1 >nul 2>nul".into()],
        )
    }

    #[cfg(not(windows))]
    fn blocking_command() -> (&'static str, Vec<OsString>) {
        ("sh", vec!["-c".into(), "sleep 10".into()])
    }

    #[test]
    fn times_out_and_kills_the_child() {
        let (program, args) = blocking_command();
        let started = Instant::now();
        let output = run(ExecRequest {
            program,
            args,
            cwd: None,
            env: &[],
            output_limit: 1024,
            timeout: Duration::from_millis(150),
            cancel: None,
            label: "slow",
        })
        .unwrap();
        assert!(output.timed_out);
        assert!(!output.success());
        assert!(output.failure_message("slow").contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn cancellation_stops_a_running_child() {
        let (program, args) = blocking_command();
        let token = CancelToken::new();
        let cancel = token.clone();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            cancel.cancel();
        });
        let started = Instant::now();
        let output = run(ExecRequest {
            program,
            args,
            cwd: None,
            env: &[],
            output_limit: 1024,
            timeout: Duration::from_secs(10),
            cancel: Some(&token),
            label: "slow",
        })
        .unwrap();
        canceller.join().unwrap();
        assert!(output.cancelled);
        assert!(!output.success());
        assert!(output.failure_message("slow").contains("cancelled"));
        assert!(started.elapsed() < Duration::from_secs(5));

        let cancelled_first = run(ExecRequest {
            program,
            args: blocking_command().1,
            cwd: None,
            env: &[],
            output_limit: 1024,
            timeout: Duration::from_secs(10),
            cancel: Some(&token),
            label: "slow",
        });
        assert!(cancelled_first.is_err());
    }
}
