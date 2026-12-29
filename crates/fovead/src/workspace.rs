//! Read-only workspace inspection for a configured ACP agent.
//!
//! Every operation resolves the workspace from the daemon's own agent
//! configuration. Clients never pass filesystem roots; relative paths are
//! confined to that canonical directory.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_ENTRIES: usize = 1000;
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_WRITE_BYTES: usize = 512 * 1024;
const MAX_DIFF_BYTES: usize = 512 * 1024;
const SKIPPED_DIRS: [&str; 3] = [".git", "node_modules", "target"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteParams {
    path: String,
    text: String,
    base_revision: String,
}

/// Runs one workspace RPC against the already-resolved workspace directory.
pub(crate) fn call(root: &Path, method: &str, params: Value) -> Result<Value> {
    let root = root
        .canonicalize()
        .with_context(|| format!("workspace directory is not available: {}", root.display()))?;
    let Value::Object(mut fields) = params else {
        bail!("invalid workspace params");
    };
    // Routing fields were resolved to `root` by the dispatcher; drop them before
    // each method validates its own parameters.
    for key in ["homeId", "agentId", "conversationId", "projectId"] {
        fields.remove(key);
    }
    match method {
        "workspace.files" => {
            let path = take_path(&mut fields)?;
            let relative = path.unwrap_or_default();
            let dir = resolve_existing(&root, &relative)?;
            ensure!(dir.is_dir(), "path is not a directory");
            ensure!(fields.is_empty(), "unexpected workspace.files params");
            let entries = list_dir(&dir, &relative)?;
            Ok(json!({
                "path": relative,
                "entries": entries.entries,
                "truncated": entries.truncated,
            }))
        }
        "workspace.read" => {
            let path = take_path(&mut fields)?.context("path must not be empty")?;
            ensure!(fields.is_empty(), "unexpected workspace.read params");
            validate_relative(&path)?;
            ensure!(!path.is_empty(), "path must not be empty");
            let file = resolve_existing(&root, &path)?;
            ensure!(file.is_file(), "path is not a regular file");
            let content = read_text_file(&file)?;
            Ok(json!({
                "path": path,
                "text": content.text,
                "truncated": content.truncated,
                "revision": content.revision,
            }))
        }
        "workspace.write" => {
            let params: WriteParams = serde_json::from_value(Value::Object(fields))
                .context("invalid workspace.write params")?;
            write_text_file(&root, &params.path, &params.text, &params.base_revision)
        }
        "git.status" => {
            ensure!(fields.is_empty(), "unexpected git.status params");
            git_status(&root)
        }
        "git.diff" => {
            let relative = take_path(&mut fields)?;
            let relative = relative.filter(|path| !path.is_empty());
            ensure!(fields.is_empty(), "unexpected git.diff params");
            if let Some(path) = &relative {
                validate_relative(path)?;
            }
            git_diff(&root, relative.as_deref())
        }
        _ => bail!("unknown workspace method"),
    }
}

fn take_path(fields: &mut serde_json::Map<String, Value>) -> Result<Option<String>> {
    match fields.remove("path") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(path)) => Ok(Some(path)),
        Some(_) => bail!("invalid workspace path"),
    }
}

fn validate_relative(relative: &str) -> Result<()> {
    if relative.is_empty() {
        return Ok(());
    }
    let path = Path::new(relative);
    ensure!(!path.is_absolute(), "absolute paths are not allowed");
    ensure!(
        path.components()
            .all(|part| matches!(part, Component::Normal(_))),
        "path must stay inside the workspace"
    );
    Ok(())
}

fn resolve_existing(root: &Path, relative: &str) -> Result<PathBuf> {
    validate_relative(relative)?;
    let candidate = if relative.is_empty() {
        root.to_path_buf()
    } else {
        root.join(relative)
    };
    let resolved = candidate
        .canonicalize()
        .with_context(|| format!("path is not available: {relative}"))?;
    ensure!(resolved.starts_with(root), "path escapes the workspace");
    Ok(resolved)
}

struct Entries {
    entries: Vec<Value>,
    truncated: bool,
}

fn list_dir(dir: &Path, relative: &str) -> Result<Entries> {
    let mut items = Vec::new();
    let mut truncated = false;
    for entry in fs::read_dir(dir).with_context(|| format!("reading directory: {relative}"))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if SKIPPED_DIRS.contains(&name.as_str()) {
            continue;
        }
        let file_type = entry.file_type()?;
        if !file_type.is_dir() && !file_type.is_file() {
            continue;
        }
        if items.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        items.push((file_type.is_dir(), name, path));
    }
    items.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
    });
    Ok(Entries {
        entries: items
            .into_iter()
            .map(|(is_dir, name, path)| {
                json!({
                    "name": name,
                    "path": path,
                    "kind": if is_dir { "dir" } else { "file" },
                })
            })
            .collect(),
        truncated,
    })
}

struct TextFile {
    text: String,
    truncated: bool,
    revision: String,
}

fn read_text_file(path: &Path) -> Result<TextFile> {
    let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut bytes = Vec::new();
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .with_context(|| format!("reading {}", path.display()))?;
    let truncated = bytes.len() > MAX_FILE_BYTES;
    if truncated {
        bytes.truncate(MAX_FILE_BYTES);
        while std::str::from_utf8(&bytes).is_err() && !bytes.is_empty() {
            bytes.pop();
        }
    }
    ensure!(!bytes.contains(&0), "binary files are not shown as text");
    let revision = revision(&bytes);
    let text = String::from_utf8(bytes).context("file is not UTF-8 text")?;
    Ok(TextFile {
        text,
        truncated,
        revision,
    })
}

fn revision(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}:{}", bytes.len())
}

fn write_text_file(root: &Path, relative: &str, text: &str, base_revision: &str) -> Result<Value> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    validate_relative(relative)?;
    ensure!(!relative.is_empty(), "path must not be empty");
    ensure!(text.len() <= MAX_WRITE_BYTES, "file is too large to save");
    ensure!(!text.contains('\0'), "binary text is not allowed");
    let file = resolve_existing(root, relative)?;
    ensure!(file.is_file(), "path is not a regular file");
    let current = read_text_file(&file)?;
    ensure!(!current.truncated, "file is too large to edit");
    ensure!(
        current.revision == base_revision,
        "file changed on disk since it was opened"
    );
    let parent = file.parent().context("file has no parent directory")?;
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .context("invalid file name")?;
    let temp = parent.join(format!(
        ".{name}.fovea-{}-{}.tmp",
        std::process::id(),
        NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    let result = (|| -> Result<()> {
        let mut handle = options
            .open(&temp)
            .with_context(|| format!("creating temporary file for {relative}"))?;
        handle
            .write_all(text.as_bytes())
            .with_context(|| format!("writing {relative}"))?;
        handle
            .sync_all()
            .with_context(|| format!("syncing {relative}"))?;
        if let Ok(metadata) = fs::metadata(&file) {
            let _ = fs::set_permissions(&temp, metadata.permissions());
        }
        fs::rename(&temp, &file).with_context(|| format!("replacing {relative}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result?;
    Ok(json!({
        "path": relative,
        "text": text,
        "truncated": false,
        "revision": revision(text.as_bytes()),
    }))
}

fn run_git(root: &Path, args: &[&str]) -> Result<std::process::Output> {
    Command::new("git")
        .arg("-C")
        .arg(root)
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .output()
        .context("failed to run git")
}

fn git_repo(root: &Path) -> Result<bool> {
    let output = run_git(root, &["rev-parse", "--is-inside-work-tree"])?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim() == "true");
    }
    Ok(false)
}

fn git_status(root: &Path) -> Result<Value> {
    if !git_repo(root)? {
        return Ok(json!({
            "isGit": false,
            "branch": Value::Null,
            "ahead": 0,
            "behind": 0,
            "files": [],
        }));
    }
    let output = run_git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "--branch",
            "--untracked-files=all",
        ],
    )?;
    if !output.status.success() {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut branch: Option<String> = None;
    let mut ahead = 0u64;
    let mut behind = 0u64;
    let mut files = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("## ") {
            if let Some((head, tail)) = rest.split_once("...") {
                branch = Some(head.to_string());
                if let Some(meta) = tail.find('[').and_then(|at| tail[at..].strip_suffix(']')) {
                    for part in meta.split(',') {
                        let mut words = part.split_whitespace();
                        match (words.next(), words.next()) {
                            (Some("ahead"), Some(value)) => ahead = value.parse().unwrap_or(0),
                            (Some("behind"), Some(value)) => behind = value.parse().unwrap_or(0),
                            _ => {}
                        }
                    }
                }
            } else if let Some(head) = rest.strip_prefix("No commits yet on ") {
                branch = Some(head.to_string());
            } else if rest == "HEAD (no branch)" {
                branch = Some("HEAD".to_string());
            } else {
                branch = rest.split_whitespace().next().map(str::to_string);
            }
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let status = line[..2].trim();
        let path = line[3..].to_string();
        // Renames appear as "old -> new"; show the new path.
        let path = path
            .rsplit_once(" -> ")
            .map(|(_, new)| new)
            .unwrap_or(&path)
            .to_string();
        if files.len() >= MAX_ENTRIES {
            break;
        }
        files.push(json!({ "path": path, "status": status }));
    }
    Ok(json!({
        "isGit": true,
        "branch": branch,
        "ahead": ahead,
        "behind": behind,
        "files": files,
    }))
}

fn git_diff(root: &Path, path: Option<&str>) -> Result<Value> {
    if !git_repo(root)? {
        bail!("workspace is not a git repository");
    }
    let has_head = run_git(root, &["rev-parse", "--verify", "HEAD"])?
        .status
        .success();
    let mut args: Vec<&str> = vec!["diff", "--no-ext-diff", "--no-color"];
    if has_head {
        args.push("HEAD");
    }
    args.push("--");
    if let Some(path) = path {
        args.push(path);
    }
    let mut output = run_git(root, &args)?;
    // `git diff` omits untracked files; synthesize their patch with --no-index.
    if let Some(path) = path {
        let tracked = run_git(root, &["ls-files", "--error-unmatch", "--", path])
            .map(|output| output.status.success())
            .unwrap_or(false);
        if !tracked {
            let untracked = run_git(
                root,
                &[
                    "diff",
                    "--no-index",
                    "--no-ext-diff",
                    "--no-color",
                    "--",
                    "/dev/null",
                    path,
                ],
            )?;
            if untracked.status.success() || untracked.status.code() == Some(1) {
                output = untracked;
            }
        }
    }
    if !output.status.success() && output.status.code() != Some(1) {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    let mut bytes = output.stdout;
    let truncated = bytes.len() > MAX_DIFF_BYTES;
    if truncated {
        bytes.truncate(MAX_DIFF_BYTES);
        while std::str::from_utf8(&bytes).is_err() && !bytes.is_empty() {
            bytes.pop();
        }
    }
    Ok(json!({
        "path": path,
        "patch": String::from_utf8_lossy(&bytes),
        "truncated": truncated,
    }))
}

/// Canonical data-directory location of a conversation's Fovea worktree.
pub(crate) fn worktree_path(data_root: &Path, home_id: &str, conversation_id: &str) -> PathBuf {
    data_root
        .join("worktrees")
        .join(home_id)
        .join(conversation_id)
}

/// Creates an isolated Git worktree for one conversation.
pub(crate) fn create_worktree(
    project_path: &Path,
    worktree_path: &Path,
    branch: &str,
) -> Result<()> {
    let project = project_path.canonicalize().with_context(|| {
        format!(
            "project directory is not available: {}",
            project_path.display()
        )
    })?;
    ensure!(git_repo(&project)?, "project is not a Git repository");
    ensure!(
        branch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_')),
        "invalid worktree branch"
    );
    ensure!(
        !worktree_path.exists(),
        "worktree directory already exists: {}",
        worktree_path.display()
    );
    if let Some(parent) = worktree_path.parent() {
        fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
    }
    let path_text = worktree_path
        .to_str()
        .context("worktree path is not UTF-8")?;
    let output = run_git(
        &project,
        &["worktree", "add", "-b", branch, path_text, "HEAD"],
    )?;
    if !output.status.success() {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

/// Removes a Fovea-created worktree and its branch; retries on Windows while
/// a just-closed agent process releases its working directory handle.
pub(crate) fn remove_worktree(
    project_path: &Path,
    worktree_path: &Path,
    branch: &str,
) -> Result<()> {
    let project = project_path.canonicalize().with_context(|| {
        format!(
            "project directory is not available: {}",
            project_path.display()
        )
    })?;
    ensure!(git_repo(&project)?, "project is not a Git repository");
    let path_text = worktree_path
        .to_str()
        .context("worktree path is not UTF-8")?;
    let mut last_error = String::new();
    let mut removed = false;
    for attempt in 0..40 {
        let output = run_git(&project, &["worktree", "remove", "--force", path_text])?;
        if output.status.success() || !worktree_path.exists() {
            removed = true;
            break;
        }
        last_error = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if attempt < 39 {
            std::thread::sleep(std::time::Duration::from_millis(75));
        }
    }
    if !removed {
        bail!("{last_error}");
    }
    let _ = run_git(&project, &["worktree", "prune"]);
    if !branch.is_empty() {
        let _ = run_git(&project, &["branch", "-D", branch]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn list_and_read_are_confined_to_the_workspace() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("node_modules")).unwrap();
        fs::write(dir.path().join("src/main.ts"), "export const x = 1;\n").unwrap();
        fs::write(dir.path().join("notes.md"), "# hi\n").unwrap();
        let root = dir.path();
        let listed = call(
            root,
            "workspace.files",
            json!({"homeId":"home-1","agentId":"a","path":""}),
        )
        .unwrap();
        let names: Vec<&str> = listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["src", "notes.md"]);
        let read = call(
            root,
            "workspace.read",
            json!({"homeId":"home-1","agentId":"a","path":"src/main.ts"}),
        )
        .unwrap();
        assert_eq!(read["text"], "export const x = 1;\n");
        for path in ["../outside", "/etc/passwd", "src/../../outside"] {
            let result = call(
                root,
                "workspace.read",
                json!({"homeId":"home-1","agentId":"a","path":path}),
            );
            assert!(result.is_err(), "path {path} must be rejected");
        }
    }

    #[test]
    fn binary_files_are_rejected() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("bin.dat"), [0u8, 1, 2]).unwrap();
        let root = dir.path();
        assert!(
            call(
                root,
                "workspace.read",
                json!({"homeId":"home-1","agentId":"a","path":"bin.dat"})
            )
            .is_err()
        );
    }

    #[test]
    fn git_status_and_diff_read_the_workspace_repository() {
        let dir = tempdir().unwrap();
        let run = |args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init", "-q"]);
        fs::write(dir.path().join("a.txt"), "old\n").unwrap();
        run(&["add", "a.txt"]);
        run(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "init",
        ]);
        fs::write(dir.path().join("a.txt"), "new\n").unwrap();
        let root = dir.path();
        let status = call(root, "git.status", json!({"homeId":"home-1","agentId":"a"})).unwrap();
        assert_eq!(status["isGit"], true);
        assert!(status["branch"].as_str().is_some());
        assert_eq!(status["files"][0]["path"], "a.txt");
        let diff = call(
            root,
            "git.diff",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        assert!(diff["patch"].as_str().unwrap().contains("-old"));
        assert!(diff["patch"].as_str().unwrap().contains("+new"));
        fs::write(dir.path().join("new.txt"), "fresh\n").unwrap();
        let untracked = call(
            root,
            "git.diff",
            json!({"homeId":"home-1","agentId":"a","path":"new.txt"}),
        )
        .unwrap();
        assert!(
            untracked["patch"].as_str().unwrap().contains("+fresh"),
            "untracked patch: {untracked}"
        );
    }
    #[test]
    fn writes_existing_text_files_with_revision_guard() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("notes.md"), "v1\n").unwrap();
        let root = dir.path();
        let loaded = call(
            root,
            "workspace.read",
            json!({"homeId":"home-1","agentId":"a","path":"notes.md"}),
        )
        .unwrap();
        let rev = loaded["revision"].as_str().unwrap();
        let saved = call(
            root,
            "workspace.write",
            json!({
                "homeId":"home-1",
                "agentId":"a",
                "path":"notes.md",
                "text":"v2\n",
                "baseRevision":rev
            }),
        )
        .unwrap();
        assert_eq!(saved["text"], "v2\n");
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.md")).unwrap(),
            "v2\n"
        );
        let stale = call(
            root,
            "workspace.write",
            json!({
                "homeId":"home-1",
                "agentId":"a",
                "path":"notes.md",
                "text":"v3\n",
                "baseRevision":rev
            }),
        );
        assert!(stale.is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join("notes.md")).unwrap(),
            "v2\n"
        );
        let escaped = call(
            root,
            "workspace.write",
            json!({
                "homeId":"home-1",
                "agentId":"a",
                "path":"../escape.txt",
                "text":"x",
                "baseRevision":"any"
            }),
        );
        assert!(escaped.is_err());
    }
}
