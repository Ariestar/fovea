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
const MAX_COMMIT_MESSAGE_BYTES: usize = 4000;
const SKIPPED_DIRS: [&str; 3] = [".git", "node_modules", "target"];
fn is_skipped_dir(name: &str) -> bool {
    name.starts_with('.') || SKIPPED_DIRS.contains(&name)
}
const MAX_INDEX_FILES: usize = 2000;
const MAX_INDEX_DEPTH: usize = 32;
const MAX_SEARCH_RESULTS: usize = 50;
const MAX_SEARCH_FILE_BYTES: u64 = 256 * 1024;
const MAX_SEARCH_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SEARCH_LINE_CHARS: usize = 240;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteParams {
    path: String,
    text: String,
    base_revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitParams {
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrCreateParams {
    title: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    submission_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogParams {
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BranchCreateParams {
    name: String,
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
        "workspace.index" => {
            ensure!(fields.is_empty(), "unexpected workspace.index params");
            workspace_index(&root)
        }
        "workspace.stamp" => {
            ensure!(fields.is_empty(), "unexpected workspace.stamp params");
            Ok(json!({ "stamp": workspace_stamp(&root) }))
        }
        "workspace.search" => {
            let query = fields
                .remove("query")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("query must be a string")?;
            ensure!(fields.is_empty(), "unexpected workspace.search params");
            let query = query.trim();
            ensure!(
                !query.is_empty() && query.chars().count() <= 200,
                "query must be 1..200 characters"
            );
            workspace_search(&root, query)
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
        "workspace.create" => {
            let path = take_path(&mut fields)?.context("path must not be empty")?;
            ensure!(fields.is_empty(), "unexpected workspace.create params");
            validate_relative(&path)?;
            ensure!(!path.is_empty(), "path must not be empty");
            create_text_file(&root, &path)
        }
        "workspace.rename" => {
            let from = fields
                .remove("from")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("from must be a string")?;
            let to = fields
                .remove("to")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("to must be a string")?;
            ensure!(fields.is_empty(), "unexpected workspace.rename params");
            rename_workspace_entry(&root, &from, &to)
        }
        "workspace.delete" => {
            let path = take_path(&mut fields)?.context("path must not be empty")?;
            ensure!(fields.is_empty(), "unexpected workspace.delete params");
            delete_workspace_entry(&root, &path)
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
        "git.stage" => {
            let path = take_path(&mut fields)?.context("path must not be empty")?;
            ensure!(fields.is_empty(), "unexpected git.stage params");
            validate_relative(&path)?;
            ensure!(!path.is_empty(), "path must not be empty");
            git_stage(&root, &path)
        }
        "git.unstage" => {
            let path = take_path(&mut fields)?.context("path must not be empty")?;
            ensure!(fields.is_empty(), "unexpected git.unstage params");
            validate_relative(&path)?;
            ensure!(!path.is_empty(), "path must not be empty");
            git_unstage(&root, &path)
        }
        "git.stageAll" => {
            ensure!(fields.is_empty(), "unexpected git.stageAll params");
            git_stage_all(&root)
        }
        "git.unstageAll" => {
            ensure!(fields.is_empty(), "unexpected git.unstageAll params");
            git_unstage_all(&root)
        }
        "git.commit" => {
            let params: CommitParams = serde_json::from_value(Value::Object(fields))
                .context("invalid git.commit params")?;
            ensure!(
                params.message.len() <= MAX_COMMIT_MESSAGE_BYTES,
                "commit message is too long"
            );
            let message = params.message.trim();
            ensure!(!message.is_empty(), "commit message must not be empty");
            git_commit(&root, message)
        }
        "git.push" => {
            ensure!(fields.is_empty(), "unexpected git.push params");
            git_push(&root)
        }
        "git.pr.create" => {
            let params: PrCreateParams = serde_json::from_value(Value::Object(fields))
                .context("invalid git.pr.create params")?;
            let title = params.title.trim();
            ensure!(!title.is_empty(), "pull request title must not be empty");
            ensure!(
                title.chars().count() <= 240,
                "pull request title is too long"
            );
            let body = params.body.unwrap_or_default();
            ensure!(body.len() <= 100_000, "pull request body is too long");
            let mut command = Command::new("cafe");
            command.current_dir(&root);
            command.args([
                "pr",
                "create",
                "--title",
                title,
                "--body",
                &body,
                "--no-input",
                "--yes",
                "--no-browser",
                "--no-update-check",
                "--format",
                "json",
            ]);
            if let Some(base) = params
                .base
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                command.args(["--base", base]);
            }
            if params.draft {
                command.arg("--draft");
            }
            if let Some(key) = params
                .submission_key
                .as_deref()
                .map(str::trim)
                .filter(|key| !key.is_empty())
            {
                ensure!(key.len() <= 200, "submission key is too long");
                command.args(["--submission-key", key]);
            }
            let output = command.output().context(
                "failed to run the cafe CLI; install GitCafe CLI to create pull requests",
            )?;
            ensure!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr).trim()
            );
            let stdout = String::from_utf8_lossy(&output.stdout);
            let parsed: Value = serde_json::from_str(&stdout).unwrap_or(Value::Null);
            let url = parsed
                .get("url")
                .and_then(Value::as_str)
                .or_else(|| parsed.get("html_url").and_then(Value::as_str))
                .or_else(|| parsed.pointer("/pr/url").and_then(Value::as_str))
                .map(str::to_owned);
            Ok(json!({ "url": url, "output": stdout.trim() }))
        }
        "git.log" => {
            let params: LogParams =
                serde_json::from_value(Value::Object(fields)).context("invalid git.log params")?;
            git_log(&root, params.limit.unwrap_or(20).clamp(1, 50))
        }
        "git.show" => {
            let hash = fields
                .remove("hash")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("hash must be a string")?;
            ensure!(fields.is_empty(), "unexpected git.show params");
            git_show(&root, &hash)
        }
        "git.branch.create" => {
            let params: BranchCreateParams = serde_json::from_value(Value::Object(fields))
                .context("invalid git.branch.create params")?;
            let name = params.name.trim();
            ensure!(!name.is_empty(), "branch name must not be empty");
            ensure!(name.chars().count() <= 200, "branch name is too long");
            let check = run_git(&root, &["check-ref-format", "--branch", name])?;
            ensure!(check.status.success(), "invalid branch name '{}'", name);
            let switched = run_git(&root, &["switch", "-c", name])?;
            ensure!(
                switched.status.success(),
                "{}",
                String::from_utf8_lossy(&switched.stderr).trim()
            );
            Ok(json!({ "branch": name }))
        }
        "git.branches" => {
            ensure!(fields.is_empty(), "unexpected git.branches params");
            git_branches(&root)
        }
        "git.switch" => {
            let branch = fields
                .remove("branch")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("branch must be a string")?;
            ensure!(fields.is_empty(), "unexpected git.switch params");
            git_switch(&root, &branch)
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

fn workspace_stamp(root: &Path) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    use std::time::UNIX_EPOCH;

    fn walk(dir: &Path, depth: usize, hasher: &mut DefaultHasher, count: &mut usize) {
        if depth > MAX_INDEX_DEPTH || *count >= MAX_INDEX_FILES {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            if *count >= MAX_INDEX_FILES {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                if is_skipped_dir(&name) {
                    continue;
                }
                path.to_string_lossy().hash(hasher);
                metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .hash(hasher);
                walk(&path, depth + 1, hasher, count);
            } else if metadata.is_file() {
                *count += 1;
                path.to_string_lossy().hash(hasher);
                metadata.len().hash(hasher);
                metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .hash(hasher);
            }
        }
    }

    let mut hasher = DefaultHasher::new();
    let mut count = 0;
    walk(root, 0, &mut hasher, &mut count);
    for name in [".git/index", ".git/HEAD"] {
        if let Ok(metadata) = fs::metadata(root.join(name)) {
            name.hash(&mut hasher);
            metadata.len().hash(&mut hasher);
            metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .hash(&mut hasher);
        }
    }
    format!("{:016x}", hasher.finish())
}

fn list_dir(dir: &Path, relative: &str) -> Result<Entries> {
    let mut items = Vec::new();
    let mut truncated = false;
    for entry in fs::read_dir(dir).with_context(|| format!("reading directory: {relative}"))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if is_skipped_dir(&name) {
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

fn workspace_search(root: &Path, query: &str) -> Result<Value> {
    let needle = query.to_lowercase();
    let mut results = Vec::new();
    let mut truncated = false;
    let mut scanned_bytes = 0u64;
    search_dir(
        root,
        "",
        0,
        &needle,
        &mut scanned_bytes,
        &mut results,
        &mut truncated,
    )?;
    Ok(json!({ "results": results, "truncated": truncated }))
}

#[allow(clippy::too_many_arguments)]
fn search_dir(
    dir: &Path,
    relative: &str,
    depth: usize,
    needle: &str,
    scanned_bytes: &mut u64,
    results: &mut Vec<Value>,
    truncated: &mut bool,
) -> Result<()> {
    if depth >= MAX_INDEX_DEPTH {
        *truncated = true;
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("reading directory: {relative}"))?
        .filter_map(std::result::Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if results.len() >= MAX_SEARCH_RESULTS || *scanned_bytes >= MAX_SEARCH_TOTAL_BYTES {
            *truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_skipped_dir(&name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            let _ = search_dir(
                &entry.path(),
                &path,
                depth + 1,
                needle,
                scanned_bytes,
                results,
                truncated,
            );
        } else if file_type.is_file() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            *scanned_bytes += metadata.len();
            let Ok(text) = fs::read_to_string(entry.path()) else {
                continue;
            };
            if text.as_bytes().contains(&0) {
                continue;
            }
            for (index, line) in text.lines().enumerate() {
                if !line.to_lowercase().contains(needle) {
                    continue;
                }
                if results.len() >= MAX_SEARCH_RESULTS {
                    *truncated = true;
                    break;
                }
                let snippet: String = line.trim().chars().take(MAX_SEARCH_LINE_CHARS).collect();
                results.push(json!({
                    "path": path,
                    "name": name,
                    "line": index + 1,
                    "text": snippet,
                }));
            }
        }
    }
    Ok(())
}

fn workspace_index(root: &Path) -> Result<Value> {
    let mut files = Vec::new();
    let mut truncated = false;
    index_dir(root, "", 0, &mut files, &mut truncated)?;
    Ok(json!({ "files": files, "truncated": truncated }))
}

fn index_dir(
    dir: &Path,
    relative: &str,
    depth: usize,
    files: &mut Vec<Value>,
    truncated: &mut bool,
) -> Result<()> {
    if depth >= MAX_INDEX_DEPTH {
        *truncated = true;
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("reading directory: {relative}"))?
        .filter_map(std::result::Result::ok)
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if *truncated {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_skipped_dir(&name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            let _ = index_dir(&entry.path(), &path, depth + 1, files, truncated);
        } else if file_type.is_file() {
            if files.len() >= MAX_INDEX_FILES {
                *truncated = true;
                break;
            }
            files.push(json!({ "name": name, "path": path, "kind": "file" }));
        }
    }
    Ok(())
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

fn create_text_file(root: &Path, relative: &str) -> Result<Value> {
    validate_relative(relative)?;
    ensure!(!relative.is_empty(), "path must not be empty");
    let file = root.join(relative);
    ensure!(
        fs::symlink_metadata(&file).is_err(),
        "path already exists: {relative}"
    );
    let mut ancestor = file.as_path();
    while fs::symlink_metadata(ancestor).is_err() {
        ancestor = ancestor.parent().context("path has no parent directory")?;
    }
    let resolved = ancestor
        .canonicalize()
        .with_context(|| format!("resolving parent of {relative}"))?;
    ensure!(resolved.starts_with(root), "path escapes the workspace");
    let parent = file.parent().context("path has no parent directory")?;
    fs::create_dir_all(parent).with_context(|| format!("creating directory for {relative}"))?;
    let resolved_parent = parent
        .canonicalize()
        .with_context(|| format!("resolving parent of {relative}"))?;
    ensure!(
        resolved_parent.starts_with(root),
        "path escapes the workspace"
    );
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    options
        .open(&file)
        .with_context(|| format!("creating {relative}"))?;
    let content = read_text_file(&file)?;
    Ok(json!({
        "path": relative,
        "text": content.text,
        "truncated": content.truncated,
        "revision": content.revision,
    }))
}

fn run_git(root: &Path, args: &[&str]) -> Result<std::process::Output> {
    Command::new("git")
        .arg("-C")
        .arg(root)
        .arg("-c")
        .arg("core.quotepath=false")
        .env("GIT_TERMINAL_PROMPT", "0")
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

fn git_error(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !stdout.is_empty() {
        return stdout;
    }
    format!("git failed with {}", output.status)
}

fn rename_workspace_entry(root: &Path, from: &str, to: &str) -> Result<Value> {
    validate_relative(from)?;
    validate_relative(to)?;
    ensure!(
        !from.is_empty() && !to.is_empty(),
        "paths must not be empty"
    );
    ensure!(from != to, "source and destination are the same");
    ensure!(
        !to.ends_with('/') && !to.ends_with('\\'),
        "destination must not end with a separator"
    );
    let source = resolve_existing(root, from)?;
    ensure!(source != root, "workspace root cannot be renamed");
    let destination = root.join(to);
    ensure!(
        fs::symlink_metadata(&destination).is_err(),
        "destination already exists: {to}"
    );
    let mut ancestor = destination.as_path();
    while fs::symlink_metadata(ancestor).is_err() {
        ancestor = ancestor
            .parent()
            .context("destination has no existing parent directory")?;
    }
    let resolved_ancestor = ancestor
        .canonicalize()
        .with_context(|| format!("resolving destination parent for {to}"))?;
    ensure!(
        resolved_ancestor.starts_with(root),
        "destination escapes the workspace"
    );
    if let Some(parent) = destination.parent()
        && !parent.exists()
    {
        fs::create_dir_all(parent)
            .with_context(|| format!("creating destination directory for {to}"))?;
    }
    let resolved_parent = destination
        .parent()
        .context("destination has no parent directory")?
        .canonicalize()
        .with_context(|| format!("resolving destination parent for {to}"))?;
    ensure!(
        resolved_parent.starts_with(root),
        "destination escapes the workspace"
    );
    ensure!(
        !destination.starts_with(&source),
        "cannot move a path inside itself"
    );
    fs::rename(&source, &destination).with_context(|| format!("renaming {from} to {to}"))?;
    Ok(json!({ "from": from, "to": to }))
}

fn delete_workspace_entry(root: &Path, relative: &str) -> Result<Value> {
    validate_relative(relative)?;
    ensure!(!relative.is_empty(), "path must not be empty");
    let target = resolve_existing(root, relative)?;
    ensure!(target != root, "workspace root cannot be deleted");
    let metadata = fs::symlink_metadata(&target)
        .with_context(|| format!("reading metadata for {relative}"))?;
    if metadata.is_dir() {
        ensure!(
            fs::read_dir(&target)
                .with_context(|| format!("reading directory {relative}"))?
                .next()
                .is_none(),
            "directory is not empty: {relative}"
        );
        fs::remove_dir(&target).with_context(|| format!("deleting empty directory {relative}"))?;
    } else {
        fs::remove_file(&target).with_context(|| format!("deleting {relative}"))?;
    }
    Ok(json!({ "path": relative }))
}

fn git_stage_all(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["add", "-A", "--", "."])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    git_status(root)
}

fn git_unstage_all(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let restore = run_git(root, &["restore", "--staged", "--", "."])?;
    if !restore.status.success() {
        let cached = run_git(root, &["rm", "--cached", "-r", "-q", "--", "."])?;
        if !cached.status.success() {
            bail!("{}", git_error(&cached));
        }
    }
    git_status(root)
}

fn git_stage(root: &Path, path: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["add", "--", path])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    git_status(root)
}

fn git_unstage(root: &Path, path: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let restore = run_git(root, &["restore", "--staged", "--", path])?;
    if !restore.status.success() {
        let cached = run_git(root, &["rm", "--cached", "-q", "--", path])?;
        if !cached.status.success() {
            bail!("{}", git_error(&cached));
        }
    }
    git_status(root)
}

fn git_commit(root: &Path, message: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["commit", "-m", message])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    git_status(root)
}

fn git_push(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["push"])?;
    if output.status.success() {
        return git_status(root);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
    let needs_upstream = stderr.contains("no upstream branch")
        || stderr.contains("no configured push destination")
        || stderr.contains("set-upstream");
    if needs_upstream {
        let branch_output = run_git(root, &["symbolic-ref", "--short", "-q", "HEAD"])?;
        let branch = String::from_utf8_lossy(&branch_output.stdout)
            .trim()
            .to_owned();
        if branch_output.status.success() && !branch.is_empty() {
            validate_branch_name(root, &branch)?;
            let origin = run_git(root, &["remote", "get-url", "origin"])?;
            if origin.status.success() {
                let pushed = run_git(root, &["push", "--set-upstream", "origin", &branch])?;
                if !pushed.status.success() {
                    bail!("{}", git_error(&pushed));
                }
                return git_status(root);
            }
        }
    }
    bail!("{}", git_error(&output))
}

fn validate_branch_name(root: &Path, branch: &str) -> Result<()> {
    ensure!(
        !branch.is_empty() && branch.len() <= 255,
        "invalid branch name"
    );
    ensure!(
        !branch.starts_with('-')
            && !branch
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace()),
        "invalid branch name"
    );
    let check = run_git(root, &["check-ref-format", "--branch", branch])?;
    ensure!(check.status.success(), "invalid branch name");
    Ok(())
}

fn git_branches(root: &Path) -> Result<Value> {
    if !git_repo(root)? {
        return Ok(json!({ "branches": [] }));
    }
    let output = run_git(
        root,
        &[
            "for-each-ref",
            "--format=%(HEAD)%1f%(refname:short)",
            "refs/heads",
        ],
    )?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    let mut branches = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Some((head, name)) = line.split_once('\x1f') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        branches.push(json!({
            "name": name,
            "current": head.trim() == "*",
        }));
    }
    Ok(json!({ "branches": branches }))
}

fn git_switch(root: &Path, branch: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    validate_branch_name(root, branch)?;
    let status = run_git(root, &["status", "--porcelain", "--untracked-files=no"])?;
    if !status.status.success() {
        bail!("{}", git_error(&status));
    }
    ensure!(
        status.stdout.is_empty(),
        "working tree has uncommitted changes; commit them before switching branches"
    );
    let output = run_git(root, &["switch", "--no-guess", branch])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    git_status(root)
}

fn git_log(root: &Path, limit: u32) -> Result<Value> {
    if !git_repo(root)? {
        return Ok(json!({ "commits": [] }));
    }
    let max_count = format!("--max-count={limit}");
    let output = run_git(
        root,
        &[
            "log",
            "--no-color",
            &max_count,
            "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
        ],
    )?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        let lowered = message.to_lowercase();
        if lowered.contains("does not have any commits")
            || lowered.contains("unknown revision or path")
            || lowered.contains("bad default revision")
        {
            return Ok(json!({ "commits": [] }));
        }
        bail!("{}", message.trim());
    }
    let mut commits = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() != 5 {
            continue;
        }
        commits.push(json!({
            "hash": parts[0],
            "short": parts[1],
            "subject": parts[2],
            "author": parts[3],
            "date": parts[4],
        }));
    }
    Ok(json!({ "commits": commits }))
}

fn git_show(root: &Path, hash: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    ensure!(
        !hash.is_empty() && hash.len() <= 40 && hash.chars().all(|ch| ch.is_ascii_hexdigit()),
        "invalid commit hash"
    );
    let output = run_git(
        root,
        &[
            "show",
            "--no-ext-diff",
            "--no-color",
            "--format=",
            "--patch",
            hash,
        ],
    )?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    let mut bytes = output.stdout;
    let truncated = bytes.len() > MAX_DIFF_BYTES;
    if truncated {
        bytes.truncate(MAX_DIFF_BYTES);
        while std::str::from_utf8(&bytes).is_err() && !bytes.is_empty() {
            bytes.pop();
        }
    }
    let patch = String::from_utf8_lossy(&bytes);
    let patch = patch.trim_start_matches(['\r', '\n']).to_owned();
    Ok(json!({
        "hash": hash,
        "patch": patch,
        "truncated": truncated,
    }))
}

fn git_status(root: &Path) -> Result<Value> {
    if !git_repo(root)? {
        return Ok(json!({
            "isGit": false,
            "branch": Value::Null,
            "hasUpstream": false,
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
    let mut has_upstream = false;
    let mut ahead = 0u64;
    let mut behind = 0u64;
    let mut files = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("## ") {
            if let Some((head, tail)) = rest.split_once("...") {
                branch = Some(head.to_string());
                has_upstream = true;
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
        let x = line.as_bytes()[0] as char;
        let y = line.as_bytes()[1] as char;
        let staged = x != ' ' && x != '?';
        let unstaged = y != ' ' || x == '?';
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
        files.push(json!({
            "path": path,
            "status": status,
            "staged": staged,
            "unstaged": unstaged,
        }));
    }
    Ok(json!({
        "isGit": true,
        "branch": branch,
        "hasUpstream": has_upstream,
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

    fn git(root: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init_repo(root: &Path) {
        git(root, &["init", "-q"]);
        git(root, &["config", "user.name", "Test"]);
        git(root, &["config", "user.email", "test@example.com"]);
    }

    fn file_entry<'a>(status: &'a Value, path: &str) -> &'a Value {
        status["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["path"] == path)
            .unwrap_or_else(|| panic!("missing status entry for {path}: {status}"))
    }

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
        assert_eq!(status["files"][0]["status"], "M");
        assert_eq!(status["files"][0]["staged"], false);
        assert_eq!(status["files"][0]["unstaged"], true);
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
    fn workspace_search_matches_text_lines_and_skips_vendor_and_binary_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "first line\nFind the Needle here\n").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/b.rs"), "let needle = 1;\n").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "needle\n").unwrap();
        fs::write(root.join("binary.bin"), b"needle\0rest").unwrap();
        let found = call(
            root,
            "workspace.search",
            json!({"homeId":"home-1","agentId":"a","query":"needle"}),
        )
        .unwrap();
        assert_eq!(found["truncated"], false);
        let results = found["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["path"], "a.txt");
        assert_eq!(results[0]["line"], 2);
        assert_eq!(results[0]["text"], "Find the Needle here");
        assert_eq!(results[1]["path"], "src/b.rs");
        assert_eq!(results[1]["line"], 1);
        assert!(call(root, "workspace.search", json!({"query":"  "})).is_err());
        assert!(call(root, "workspace.search", json!({"query":"x".repeat(201)})).is_err());
        assert!(call(root, "workspace.search", json!({"query":"x","extra":1})).is_err());
    }

    #[test]
    fn creates_a_git_branch_and_rejects_invalid_names() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        fs::write(root.join("a.txt"), "hello\n").unwrap();
        git(root, &["add", "a.txt"]);
        git(
            root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-qm",
                "init",
            ],
        );
        let created = call(
            root,
            "git.branch.create",
            json!({"homeId":"home-1","agentId":"a","name":"feature/review"}),
        )
        .unwrap();
        assert_eq!(created["branch"], "feature/review");
        let status = call(root, "git.status", json!({"homeId":"home-1","agentId":"a"})).unwrap();
        assert_eq!(status["branch"], "feature/review");
        assert!(
            call(
                root,
                "git.branch.create",
                json!({"homeId":"home-1","agentId":"a","name":"-bad"})
            )
            .is_err()
        );
    }

    #[test]
    fn pr_creation_validates_inputs_before_running_the_cli() {
        let dir = tempdir().unwrap();
        assert!(call(dir.path(), "git.pr.create", json!({"title": "  "})).is_err());
        assert!(
            call(
                dir.path(),
                "git.pr.create",
                json!({"title": "Valid", "submissionKey": "k".repeat(201)})
            )
            .is_err()
        );
    }

    #[test]
    fn stamp_changes_when_workspace_files_change() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "one").unwrap();
        let first = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        fs::write(root.join("a.txt"), "two longer contents").unwrap();
        let second = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        assert_ne!(first, second);
    }

    #[test]
    fn workspace_index_lists_files_and_skips_vendor_directories() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "a").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/b.rs"), "b").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();
        fs::create_dir_all(root.join("target/debug")).unwrap();
        fs::write(root.join("target/debug/out.exe"), "x").unwrap();
        fs::create_dir_all(root.join(".github")).unwrap();
        fs::write(root.join(".github/ci.yml"), "x").unwrap();
        let index = call(
            root,
            "workspace.index",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        assert_eq!(index["truncated"], false);
        let paths: Vec<&str> = index["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, vec!["a.txt", "src/b.rs"]);
        assert!(call(root, "workspace.index", json!({"extra":1})).is_err());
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

    #[test]
    fn create_refuses_overwrites_and_escapes_then_writes_text() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("existing_dir")).unwrap();
        fs::write(dir.path().join("exists.txt"), "keep\n").unwrap();
        let root = dir.path();
        let created = call(
            root,
            "workspace.create",
            json!({
                "homeId":"home-1",
                "agentId":"a",
                "conversationId":"c",
                "projectId":"p",
                "path":"nested/new.md"
            }),
        )
        .unwrap();
        assert_eq!(created["path"], "nested/new.md");
        assert_eq!(created["text"], "");
        assert_eq!(created["truncated"], false);
        assert_eq!(
            fs::read_to_string(dir.path().join("nested/new.md")).unwrap(),
            ""
        );
        let read = call(
            root,
            "workspace.read",
            json!({"homeId":"home-1","agentId":"a","path":"nested/new.md"}),
        )
        .unwrap();
        assert_eq!(created["revision"], read["revision"]);
        let written = call(
            root,
            "workspace.write",
            json!({
                "homeId":"home-1",
                "agentId":"a",
                "path":"nested/new.md",
                "text":"hello\n",
                "baseRevision":created["revision"]
            }),
        )
        .unwrap();
        assert_eq!(written["text"], "hello\n");
        assert_eq!(
            fs::read_to_string(dir.path().join("nested/new.md")).unwrap(),
            "hello\n"
        );
        for path in ["../escape.txt", "/absolute.txt", "a/../../escape.txt"] {
            let result = call(
                root,
                "workspace.create",
                json!({"homeId":"home-1","agentId":"a","path":path}),
            );
            assert!(result.is_err(), "path {path} must be rejected");
        }
        for path in ["exists.txt", "existing_dir"] {
            let result = call(
                root,
                "workspace.create",
                json!({"homeId":"home-1","agentId":"a","path":path}),
            );
            assert!(result.is_err(), "existing path {path} must be rejected");
        }
        assert_eq!(
            fs::read_to_string(dir.path().join("exists.txt")).unwrap(),
            "keep\n"
        );
        assert!(
            call(
                root,
                "workspace.create",
                json!({"homeId":"home-1","agentId":"a","path":""})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "workspace.create",
                json!({"homeId":"home-1","agentId":"a"})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "workspace.create",
                json!({"homeId":"home-1","agentId":"a","path":"x.txt","extra":1})
            )
            .is_err()
        );
        assert!(!dir.path().join("x.txt").exists());
    }

    #[test]
    fn git_stage_and_unstage_track_porcelain_flags() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("a.txt"), "old\n").unwrap();
        git(root, &["add", "a.txt"]);
        git(root, &["commit", "-qm", "init"]);

        fs::write(root.join("new.txt"), "fresh\n").unwrap();
        let untracked = call(root, "git.status", json!({"homeId":"home-1","agentId":"a"})).unwrap();
        assert_eq!(untracked.as_object().unwrap().len(), 6);
        assert_eq!(untracked["isGit"], true);
        assert_eq!(untracked["ahead"], 0);
        assert_eq!(untracked["behind"], 0);
        let entry = file_entry(&untracked, "new.txt");
        assert_eq!(entry.as_object().unwrap().len(), 4);
        assert_eq!(entry["status"], "??");
        assert_eq!(entry["staged"], false);
        assert_eq!(entry["unstaged"], true);

        let staged = call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"new.txt"}),
        )
        .unwrap();
        assert_eq!(staged["isGit"], true);
        let entry = file_entry(&staged, "new.txt");
        assert_eq!(entry["status"], "A");
        assert_eq!(entry["staged"], true);
        assert_eq!(entry["unstaged"], false);

        fs::write(root.join("a.txt"), "new\n").unwrap();
        let modified = call(root, "git.status", json!({"homeId":"home-1","agentId":"a"})).unwrap();
        let entry = file_entry(&modified, "a.txt");
        assert_eq!(entry["status"], "M");
        assert_eq!(entry["staged"], false);
        assert_eq!(entry["unstaged"], true);

        let staged = call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        let entry = file_entry(&staged, "a.txt");
        assert_eq!(entry["status"], "M");
        assert_eq!(entry["staged"], true);
        assert_eq!(entry["unstaged"], false);

        fs::write(root.join("a.txt"), "newer\n").unwrap();
        let both = call(root, "git.status", json!({"homeId":"home-1","agentId":"a"})).unwrap();
        let entry = file_entry(&both, "a.txt");
        assert_eq!(entry["status"], "MM");
        assert_eq!(entry["staged"], true);
        assert_eq!(entry["unstaged"], true);

        let unstaged = call(
            root,
            "git.unstage",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        let entry = file_entry(&unstaged, "a.txt");
        assert_eq!(entry["status"], "M");
        assert_eq!(entry["staged"], false);
        assert_eq!(entry["unstaged"], true);

        let unstaged = call(
            root,
            "git.unstage",
            json!({"homeId":"home-1","agentId":"a","path":"new.txt"}),
        )
        .unwrap();
        let entry = file_entry(&unstaged, "new.txt");
        assert_eq!(entry["status"], "??");
        assert_eq!(entry["staged"], false);
        assert_eq!(entry["unstaged"], true);

        for method in ["git.stage", "git.unstage"] {
            for path in ["", "../escape.txt", "/absolute.txt"] {
                assert!(
                    call(
                        root,
                        method,
                        json!({"homeId":"home-1","agentId":"a","path":path})
                    )
                    .is_err(),
                    "{method} must reject path {path}"
                );
            }
            assert!(
                call(
                    root,
                    method,
                    json!({"homeId":"home-1","agentId":"a","path":"missing.txt"})
                )
                .is_err()
            );
            assert!(
                call(
                    root,
                    method,
                    json!({"homeId":"home-1","agentId":"a","path":"a.txt","extra":true})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn git_stage_all_and_unstage_all_handle_untracked_and_modified_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("a.txt"), "v1\n").unwrap();
        git(root, &["add", "a.txt"]);
        git(root, &["commit", "-m", "base"]);
        fs::write(root.join("a.txt"), "v2\n").unwrap();
        fs::write(root.join("new.txt"), "new\n").unwrap();
        let staged = call(
            root,
            "git.stageAll",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        let files = staged["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().all(|file| file["staged"] == true));
        let unstaged = call(
            root,
            "git.unstageAll",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        let files = unstaged["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().all(|file| file["staged"] == false));
        assert!(call(root, "git.stageAll", json!({"extra":1})).is_err());
        assert!(call(root, "git.unstageAll", json!({"extra":1})).is_err());
    }

    #[test]
    fn git_unstage_falls_back_without_head() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("first.txt"), "first\n").unwrap();
        let staged = call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"first.txt"}),
        )
        .unwrap();
        let entry = file_entry(&staged, "first.txt");
        assert_eq!(entry["status"], "A");
        assert_eq!(entry["staged"], true);
        assert_eq!(entry["unstaged"], false);

        let unstaged = call(
            root,
            "git.unstage",
            json!({"homeId":"home-1","agentId":"a","path":"first.txt"}),
        )
        .unwrap();
        let entry = file_entry(&unstaged, "first.txt");
        assert_eq!(entry["status"], "??");
        assert_eq!(entry["staged"], false);
        assert_eq!(entry["unstaged"], true);
        assert_eq!(
            fs::read_to_string(root.join("first.txt")).unwrap(),
            "first\n"
        );
    }

    #[test]
    fn git_commit_commits_staged_files_and_reports_failures() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("a.txt"), "v1\n").unwrap();
        call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        let committed = call(
            root,
            "git.commit",
            json!({"homeId":"home-1","agentId":"a","message":"first commit"}),
        )
        .unwrap();
        assert_eq!(committed.as_object().unwrap().len(), 6);
        assert_eq!(committed["isGit"], true);
        assert!(committed["branch"].as_str().is_some());
        assert_eq!(committed["files"].as_array().unwrap().len(), 0);
        assert_eq!(git(root, &["log", "-1", "--pretty=%s"]), "first commit");
        assert_eq!(git(root, &["rev-list", "--count", "HEAD"]), "1");

        let clean = call(
            root,
            "git.commit",
            json!({"homeId":"home-1","agentId":"a","message":"nothing staged"}),
        );
        let error = clean.unwrap_err().to_string();
        assert!(
            error.contains("nothing to commit") || error.contains("no changes added"),
            "commit failure should include git output: {error}"
        );
        assert_eq!(git(root, &["rev-list", "--count", "HEAD"]), "1");

        for message in ["", "   \n\t "] {
            assert!(
                call(
                    root,
                    "git.commit",
                    json!({"homeId":"home-1","agentId":"a","message":message})
                )
                .is_err()
            );
        }
        let long = "x".repeat(MAX_COMMIT_MESSAGE_BYTES + 1);
        assert!(
            call(
                root,
                "git.commit",
                json!({"homeId":"home-1","agentId":"a","message":long})
            )
            .is_err()
        );
        assert!(call(root, "git.commit", json!({"homeId":"home-1","agentId":"a"})).is_err());
        assert!(
            call(
                root,
                "git.commit",
                json!({"homeId":"home-1","agentId":"a","message":"ok","extra":1})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "git.commit",
                json!({"homeId":"home-1","agentId":"a","message":42})
            )
            .is_err()
        );
        assert_eq!(git(root, &["rev-list", "--count", "HEAD"]), "1");
    }

    #[test]
    fn git_log_and_show_read_commit_history() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        assert_eq!(
            call(root, "git.log", json!({"homeId":"home-1","agentId":"a"})).unwrap()["commits"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        fs::write(root.join("a.txt"), "v1\n").unwrap();
        call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        call(
            root,
            "git.commit",
            json!({"homeId":"home-1","agentId":"a","message":"first commit"}),
        )
        .unwrap();
        let log = call(
            root,
            "git.log",
            json!({"homeId":"home-1","agentId":"a","limit":5}),
        )
        .unwrap();
        let commits = log["commits"].as_array().unwrap();
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0]["subject"], "first commit");
        assert_eq!(commits[0]["author"], "Test");
        assert_eq!(commits[0]["hash"].as_str().unwrap().len(), 40);
        let hash = commits[0]["hash"].as_str().unwrap().to_owned();
        let shown = call(
            root,
            "git.show",
            json!({"homeId":"home-1","agentId":"a","hash":hash}),
        )
        .unwrap();
        assert_eq!(shown["truncated"], false);
        assert!(shown["patch"].as_str().unwrap().contains("+v1"));
        assert!(
            call(
                root,
                "git.show",
                json!({"homeId":"home-1","agentId":"a","hash":"--stat"})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "git.log",
                json!({"homeId":"home-1","agentId":"a","limit":0,"extra":true})
            )
            .is_err()
        );
    }

    #[test]
    fn git_branches_and_switch_require_a_clean_worktree() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("a.txt"), "v1\n").unwrap();
        call(
            root,
            "git.stage",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        call(
            root,
            "git.commit",
            json!({"homeId":"home-1","agentId":"a","message":"base"}),
        )
        .unwrap();
        git(root, &["branch", "feature"]);
        let branches = call(
            root,
            "git.branches",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        let list = branches["branches"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list.iter().filter(|b| b["current"] == true).count(), 1);
        assert!(
            list.iter()
                .any(|b| b["name"] == "feature" && b["current"] == false)
        );

        fs::write(root.join("a.txt"), "dirty\n").unwrap();
        let blocked = call(
            root,
            "git.switch",
            json!({"homeId":"home-1","agentId":"a","branch":"feature"}),
        )
        .unwrap_err()
        .to_string();
        assert!(blocked.contains("uncommitted changes"), "{blocked}");
        fs::write(root.join("a.txt"), "v1\n").unwrap();

        let switched = call(
            root,
            "git.switch",
            json!({"homeId":"home-1","agentId":"a","branch":"feature"}),
        )
        .unwrap();
        assert_eq!(switched["branch"], "feature");
        assert!(
            call(
                root,
                "git.switch",
                json!({"homeId":"home-1","agentId":"a","branch":"--orphan"})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "git.switch",
                json!({"homeId":"home-1","agentId":"a","branch":"does-not-exist"})
            )
            .is_err()
        );
    }

    #[test]
    fn git_mutations_require_a_repository() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "x\n").unwrap();
        for (method, params) in [
            (
                "git.stage",
                json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
            ),
            (
                "git.unstage",
                json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
            ),
            (
                "git.commit",
                json!({"homeId":"home-1","agentId":"a","message":"msg"}),
            ),
        ] {
            assert!(
                call(root, method, params).is_err(),
                "{method} must require a repository"
            );
        }
    }

    #[test]
    fn git_push_publishes_committed_changes_to_upstream() {
        let dir = tempdir().unwrap();
        let remote = tempdir().unwrap();
        let git = |cwd: &Path, args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(cwd)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        };
        git(remote.path(), &["init", "-q", "--bare"]);
        git(dir.path(), &["init", "-q"]);
        git(dir.path(), &["config", "user.name", "Test"]);
        git(dir.path(), &["config", "user.email", "test@example.com"]);
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git(dir.path(), &["add", "a.txt"]);
        git(dir.path(), &["commit", "-qm", "first"]);
        let branch = git(dir.path(), &["symbolic-ref", "--short", "HEAD"]);
        let remote_url = remote.path().to_string_lossy().to_string();
        git(dir.path(), &["remote", "add", "origin", &remote_url]);
        git(dir.path(), &["push", "-q", "-u", "origin", &branch]);
        fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        call(
            dir.path(),
            "git.stage",
            json!({"homeId":"h","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        call(
            dir.path(),
            "git.commit",
            json!({"homeId":"h","agentId":"a","message":"second"}),
        )
        .unwrap();
        let pushed = call(dir.path(), "git.push", json!({"homeId":"h","agentId":"a"})).unwrap();
        assert_eq!(pushed["ahead"], 0);
        let log = git(
            remote.path(),
            &["log", "--format=%s", &format!("refs/heads/{branch}")],
        );
        assert!(log.contains("second"), "{log}");
        let rejected = call(
            dir.path(),
            "git.push",
            json!({"homeId":"h","agentId":"a","extra":true}),
        );
        assert!(rejected.is_err());

        // A new local branch without an upstream is published to origin and
        // gets tracking configured without force.
        git(dir.path(), &["checkout", "-q", "-b", "feature/publish"]);
        let fresh = call(
            dir.path(),
            "git.status",
            json!({"homeId":"h","agentId":"a"}),
        )
        .unwrap();
        assert_eq!(fresh["hasUpstream"], false);
        let published = call(dir.path(), "git.push", json!({"homeId":"h","agentId":"a"})).unwrap();
        assert_eq!(published["branch"], "feature/publish");
        assert_eq!(published["hasUpstream"], true);
        assert_eq!(published["ahead"], 0);
        let remote_log = git(
            remote.path(),
            &["log", "--format=%s", "refs/heads/feature/publish"],
        );
        assert!(remote_log.contains("second"), "{remote_log}");
    }

    #[test]
    fn rename_and_delete_workspace_entries_safely() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "hello\n").unwrap();
        let root = dir.path();
        let renamed = call(
            root,
            "workspace.rename",
            json!({"homeId":"h","agentId":"a","from":"a.txt","to":"nested/b.txt"}),
        )
        .unwrap();
        assert_eq!(renamed["to"], "nested/b.txt");
        assert!(!root.join("a.txt").exists());
        assert_eq!(
            fs::read_to_string(root.join("nested/b.txt")).unwrap(),
            "hello\n"
        );
        assert!(
            call(
                root,
                "workspace.rename",
                json!({"homeId":"h","agentId":"a","from":"nested/b.txt","to":"nested/b.txt"})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "workspace.rename",
                json!({"homeId":"h","agentId":"a","from":"nested/b.txt","to":"../outside.txt"})
            )
            .is_err()
        );
        assert!(
            call(
                root,
                "workspace.delete",
                json!({"homeId":"h","agentId":"a","path":"nested"})
            )
            .is_err(),
            "non-empty directory must not be recursively deleted"
        );
        call(
            root,
            "workspace.delete",
            json!({"homeId":"h","agentId":"a","path":"nested/b.txt"}),
        )
        .unwrap();
        assert!(!root.join("nested/b.txt").exists());
        call(
            root,
            "workspace.delete",
            json!({"homeId":"h","agentId":"a","path":"nested"}),
        )
        .unwrap();
        assert!(!root.join("nested").exists());
        assert!(
            call(
                root,
                "workspace.delete",
                json!({"homeId":"h","agentId":"a","path":""})
            )
            .is_err(),
            "workspace root must not be deleted"
        );
    }
}
