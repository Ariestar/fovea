//! Read-only workspace inspection for a configured ACP agent.
//!
//! Every operation resolves the workspace from the daemon's own agent
//! configuration. Clients never pass filesystem roots; relative paths are
//! confined to that canonical directory.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) mod exec;
mod scan;

const MAX_ENTRIES: usize = 1000;
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_WRITE_BYTES: usize = 512 * 1024;
const MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_GIT_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_CLI_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_COMMIT_MESSAGE_BYTES: usize = 4000;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
const CLI_TIMEOUT: Duration = Duration::from_secs(120);
const SKIPPED_DIRS: [&str; 3] = [".git", "node_modules", "target"];
fn is_skipped_dir(name: &str) -> bool {
    name.starts_with('.') || SKIPPED_DIRS.contains(&name)
}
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
struct IndexParams {
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BranchCreateParams {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BranchRenameParams {
    #[serde(default)]
    from: Option<String>,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HunkParams {
    path: String,
    side: String,
    start: u32,
    end: u32,
    action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BranchDeleteParams {
    name: String,
    #[serde(default)]
    force: Option<bool>,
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
        "workspace.diagnostics" => {
            ensure!(fields.is_empty(), "unexpected workspace.diagnostics params");
            workspace_diagnostics(&root)
        }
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
            let params: IndexParams = serde_json::from_value(Value::Object(fields))?;
            let offset = params.offset.unwrap_or(0);
            let limit = params.limit.unwrap_or(500).clamp(1, 500);
            let index = scan::index(&root, offset, limit)?;
            Ok(json!({
                "files": index.files, "truncated": index.truncated,
                "offset": offset, "nextOffset": (offset + limit <= index.total).then_some(offset + limit),
                "total": index.total,
            }))
        }
        "workspace.stamp" => {
            ensure!(fields.is_empty(), "unexpected workspace.stamp params");
            Ok(json!({ "stamp": scan::stamp(&root) }))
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
        "git.fetch" | "git.pull" | "git.stash.save" | "git.stash.apply" => {
            ensure!(fields.is_empty(), "unexpected git sync params");
            git_sync(&root, method)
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
            let mut args: Vec<OsString> = [
                "pr",
                "create",
                "--title",
                title,
                "--body",
                body.as_str(),
                "--no-input",
                "--yes",
                "--no-browser",
                "--no-update-check",
                "--format",
                "json",
            ]
            .into_iter()
            .map(OsString::from)
            .collect();
            if let Some(base) = params
                .base
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                args.push("--base".into());
                args.push(base.into());
            }
            if params.draft {
                args.push("--draft".into());
            }
            if let Some(key) = params
                .submission_key
                .as_deref()
                .map(str::trim)
                .filter(|key| !key.is_empty())
            {
                ensure!(key.len() <= 200, "submission key is too long");
                args.push("--submission-key".into());
                args.push(key.into());
            }
            let output = exec::run(exec::ExecRequest {
                program: "cafe",
                args,
                cwd: Some(&root),
                env: &[],
                output_limit: MAX_CLI_OUTPUT_BYTES,
                timeout: CLI_TIMEOUT,
                cancel: None,
                label: "cafe",
            })
            .context("failed to run the cafe CLI; install GitCafe CLI to create pull requests")?;
            ensure!(output.success(), "{}", output.failure_message("cafe"));
            let stdout = String::from_utf8_lossy(&output.stdout);
            ensure!(
                !output.truncated(),
                "cafe response truncated; verify PR status before retrying"
            );
            let parsed: Value = serde_json::from_str(&stdout)
                .context("invalid cafe response; verify PR status before retrying")?;
            let url = parsed
                .get("url")
                .and_then(Value::as_str)
                .or_else(|| parsed.get("html_url").and_then(Value::as_str))
                .or_else(|| parsed.pointer("/pr/url").and_then(Value::as_str))
                .map(str::to_owned);
            Ok(json!({
                "url": url,
                "truncated": output.stdout_truncated,
            }))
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
            ensure!(switched.status.success(), "{}", git_error(&switched));
            scan::invalidate(&root);
            Ok(json!({ "branch": name }))
        }
        "git.branch.rename" => {
            let params: BranchRenameParams = serde_json::from_value(Value::Object(fields))
                .context("invalid git.branch.rename params")?;
            let name = params.name.trim();
            ensure!(!name.is_empty(), "branch name must not be empty");
            ensure!(name.chars().count() <= 200, "branch name is too long");
            validate_branch_name(&root, name)?;
            let mut args: Vec<String> = vec!["branch".into(), "-m".into()];
            if let Some(from) = params
                .from
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                validate_branch_name(&root, from)?;
                args.push(from.into());
            }
            args.push(name.into());
            let moved = run_git(&root, &args.iter().map(String::as_str).collect::<Vec<_>>())?;
            ensure!(moved.status.success(), "{}", git_error(&moved));
            scan::invalidate(&root);
            Ok(json!({ "branch": name }))
        }
        "git.branch.delete" => {
            let params: BranchDeleteParams = serde_json::from_value(Value::Object(fields))
                .context("invalid git.branch.delete params")?;
            let name = params.name.trim();
            validate_branch_name(&root, name)?;
            let head = run_git(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
            ensure!(
                !(head.status.success() && String::from_utf8_lossy(&head.stdout).trim() == name),
                "cannot delete the checked-out branch"
            );
            let flag = if params.force == Some(true) {
                "-D"
            } else {
                "-d"
            };
            let deleted = run_git(&root, &["branch", flag, name])?;
            ensure!(deleted.status.success(), "{}", git_error(&deleted));
            scan::invalidate(&root);
            Ok(json!({ "deleted": name }))
        }
        "git.branches" => {
            ensure!(fields.is_empty(), "unexpected git.branches params");
            git_branches(&root)
        }
        "git.worktrees" => {
            ensure!(fields.is_empty(), "unexpected git.worktrees params");
            git_worktrees(&root)
        }
        "git.worktree.prune" => {
            ensure!(fields.is_empty(), "unexpected git.worktree.prune params");
            git_worktree_prune(&root)
        }
        "git.switch" => {
            let branch = fields
                .remove("branch")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("branch must be a string")?;
            ensure!(fields.is_empty(), "unexpected git.switch params");
            git_switch(&root, &branch)
        }
        "git.snapshot" => {
            ensure!(fields.is_empty(), "unexpected git.snapshot params");
            git_snapshot(&root)
        }
        "git.diff_ref" => {
            let hash = fields
                .remove("hash")
                .and_then(|value| value.as_str().map(str::to_owned))
                .context("hash must be a string")?;
            ensure!(fields.is_empty(), "unexpected git.diff_ref params");
            git_diff_ref(&root, &hash)
        }
        "git.pr.status" => {
            ensure!(fields.is_empty(), "unexpected git.pr.status params");
            git_pr_status(&root)
        }
        "git.hunk" => {
            let params: HunkParams =
                serde_json::from_value(Value::Object(fields)).context("invalid git.hunk params")?;
            git_apply_hunk(&root, params)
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
    scan::invalidate(root);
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
    scan::invalidate(root);
    let content = read_text_file(&file)?;
    Ok(json!({
        "path": relative,
        "text": content.text,
        "truncated": content.truncated,
        "revision": content.revision,
    }))
}

fn run_git(root: &Path, args: &[&str]) -> Result<exec::CommandOutput> {
    let output = run_git_with(root, args, MAX_GIT_OUTPUT_BYTES, GIT_TIMEOUT)?;
    ensure!(
        !output.timed_out && !output.cancelled && !output.truncated(),
        "{}",
        output.failure_message("git")
    );
    Ok(output)
}

fn run_git_with(
    root: &Path,
    args: &[&str],
    output_limit: usize,
    timeout: Duration,
) -> Result<exec::CommandOutput> {
    let mut full_args: Vec<OsString> = vec![
        "-C".into(),
        root.as_os_str().to_owned(),
        "-c".into(),
        "core.quotepath=false".into(),
    ];
    // Limit literal matching to path-taking calls. Git stash builds its own pathspecs.
    if args.contains(&"--") {
        full_args.push("--literal-pathspecs".into());
    }
    full_args.extend(args.iter().map(OsString::from));
    exec::run(exec::ExecRequest {
        program: "git",
        args: full_args,
        cwd: None,
        env: &[("GIT_TERMINAL_PROMPT", "0")],
        output_limit,
        timeout,
        cancel: None,
        label: "git",
    })
}

fn git_repo(root: &Path) -> Result<bool> {
    let output = run_git(root, &["rev-parse", "--is-inside-work-tree"])?;
    if output.timed_out || output.cancelled {
        bail!("{}", git_error(&output));
    }
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim() == "true");
    }
    Ok(false)
}

fn git_error(output: &exec::CommandOutput) -> String {
    output.failure_message("git")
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
    scan::invalidate(root);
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
    scan::invalidate(root);
    Ok(json!({ "path": relative }))
}

fn git_stage_all(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["add", "-A", "--", "."])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    scan::invalidate(root);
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
    scan::invalidate(root);
    git_status(root)
}

fn git_stage(root: &Path, path: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["add", "--", path])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    scan::invalidate(root);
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
    scan::invalidate(root);
    git_status(root)
}

fn git_commit(root: &Path, message: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["commit", "-m", message])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    scan::invalidate(root);
    git_status(root)
}

fn git_sync(root: &Path, method: &str) -> Result<Value> {
    let status = git_status(root)?;
    ensure!(status["isGit"] == true, "workspace is not a git repository");
    let clean = status["files"]
        .as_array()
        .context("missing file status")?
        .is_empty();
    let args: &[&str] = match method {
        "git.fetch" => &["fetch", "--no-recurse-submodules"],
        "git.pull" => {
            ensure!(clean, "commit or stash changes before pulling");
            ensure!(status["hasUpstream"] == true, "branch has no upstream");
            &[
                "pull",
                "--no-rebase",
                "--ff-only",
                "--no-autostash",
                "--no-recurse-submodules",
            ]
        }
        "git.stash.save" => {
            ensure!(!clean, "no changes to stash");
            &[
                "stash",
                "push",
                "--include-untracked",
                "-m",
                "Fovea workspace",
            ]
        }
        "git.stash.apply" => {
            ensure!(clean, "commit or stash changes before restoring a stash");
            &["stash", "apply", "--index", "stash@{0}"]
        }
        _ => bail!("unknown sync action"),
    };
    let output = run_git_with(root, args, MAX_GIT_OUTPUT_BYTES, GIT_NETWORK_TIMEOUT)?;
    scan::invalidate(root);
    ensure!(output.status.success(), "{}", git_error(&output));
    git_status(root)
}

fn git_push(root: &Path) -> Result<Value> {
    let status = git_status(root)?;
    ensure!(status["isGit"] == true, "workspace is not a git repository");
    let branch = status["branch"].as_str().context("no current branch")?;
    ensure!(branch != "HEAD", "cannot push a detached HEAD");
    validate_branch_name(root, branch)?;
    let args: &[&str] = if status["hasUpstream"] == true {
        &["push"]
    } else {
        &["push", "--set-upstream", "origin", branch]
    };
    let output = run_git_with(root, args, MAX_GIT_OUTPUT_BYTES, GIT_NETWORK_TIMEOUT)?;
    ensure!(output.status.success(), "{}", git_error(&output));
    scan::invalidate(root);
    git_status(root)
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
    ensure!(
        !output.truncated(),
        "git branches output exceeded the capture limit"
    );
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

fn git_pr_provider(root: &Path) -> &'static str {
    if let Ok(output) = run_git(root, &["remote", "get-url", "cafe"])
        && output.status.success()
    {
        return "gitcafe";
    }
    if let Ok(output) = run_git(root, &["remote", "get-url", "origin"]) {
        let url = String::from_utf8_lossy(&output.stdout).to_lowercase();
        if url.contains("github.com") {
            return "github";
        }
    }
    "gitcafe"
}

fn count_checks(entries: &[Value]) -> (u32, u32, u32, u32, u32, Vec<Value>) {
    let (mut pending, mut failing, mut successful, mut skipped) = (0, 0, 0, 0);
    let mut contexts = Vec::new();
    for item in entries {
        let Some(object) = item.as_object() else {
            continue;
        };
        let name = object
            .get("name")
            .or_else(|| object.get("context"))
            .and_then(Value::as_str)
            .unwrap_or("check");
        let raw = object
            .get("bucket")
            .or_else(|| object.get("conclusion"))
            .or_else(|| object.get("state"))
            .or_else(|| object.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("pending");
        let normalized = raw.to_ascii_uppercase();
        let bucket = if matches!(
            normalized.as_str(),
            "SUCCESS" | "PASS" | "PASSED" | "NEUTRAL"
        ) {
            successful += 1;
            "successful"
        } else if matches!(normalized.as_str(), "SKIPPED" | "SKIPPING") {
            skipped += 1;
            "skipped"
        } else if matches!(
            normalized.as_str(),
            "FAILURE"
                | "FAILED"
                | "ERROR"
                | "CANCELLED"
                | "TIMED_OUT"
                | "ACTION_REQUIRED"
                | "STARTUP_FAILURE"
                | "FAIL"
        ) {
            failing += 1;
            "failing"
        } else {
            pending += 1;
            "pending"
        };
        contexts.push(json!({ "name": name, "state": bucket, "raw": raw }));
    }
    (
        pending,
        failing,
        successful,
        skipped,
        pending + failing + successful + skipped,
        contexts,
    )
}

fn git_pr_status(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let provider = git_pr_provider(root);
    let (program, args): (&str, Vec<OsString>) = if provider == "github" {
        (
            "gh",
            [
                "pr",
                "view",
                "--json",
                "number,title,body,state,url,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefName,baseRefName,author,additions,deletions,changedFiles,commits,files,headRepository,headRepositoryOwner",
            ]
            .into_iter()
            .map(OsString::from)
            .collect(),
        )
    } else {
        (
            "cafe",
            [
                "pr",
                "status",
                "--format",
                "json",
                "--agent",
                "--no-input",
                "--no-browser",
                "--no-update-check",
            ]
            .into_iter()
            .map(OsString::from)
            .collect(),
        )
    };
    let output = match exec::run(exec::ExecRequest {
        program,
        args,
        cwd: Some(root),
        env: &[],
        output_limit: MAX_CLI_OUTPUT_BYTES,
        timeout: CLI_TIMEOUT,
        cancel: None,
        label: "forge read-only query",
    }) {
        Ok(output) => output,
        Err(error) => {
            return Ok(json!({
                "available": false,
                "provider": provider,
                "detail": format!("{error:#}"),
            }));
        }
    };
    if !output.success() {
        return Ok(json!({
            "available": false,
            "provider": provider,
            "detail": output.failure_message("forge").trim().to_owned(),
        }));
    }
    ensure!(!output.truncated(), "forge response truncated");
    let payload: Value =
        serde_json::from_slice(&output.stdout).context("forge returned invalid JSON")?;
    if provider == "github" {
        let object = payload
            .as_object()
            .context("unexpected GitHub PR status shape")?;
        let rollup = object
            .get("statusCheckRollup")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let (pending, failing, successful, skipped, total, contexts) = count_checks(rollup);
        return Ok(json!({
            "available": true,
            "provider": provider,
            "repository": Value::Null,
            "branch": object.get("headRefName").cloned().unwrap_or(Value::Null),
            "number": object.get("number").cloned().unwrap_or(Value::Null),
            "title": object.get("title").cloned().unwrap_or(Value::Null),
            "body": object.get("body").cloned().unwrap_or(Value::Null),
            "baseRefName": object.get("baseRefName").cloned().unwrap_or(Value::Null),
            "author": object.get("author").and_then(|value| value.get("login")).cloned().unwrap_or(Value::Null),
            "additions": object.get("additions").cloned().unwrap_or(Value::Null),
            "deletions": object.get("deletions").cloned().unwrap_or(Value::Null),
            "changedFiles": object.get("changedFiles").cloned().unwrap_or(Value::Null),
            "commits": object.get("commits").and_then(Value::as_array).map_or(Value::Null, |items| json!(items.len())),
            "commitList": object.get("commits").and_then(Value::as_array).map(|items| items.iter().take(20).map(|item| json!({
                "oid": item.get("oid").and_then(Value::as_str).unwrap_or(""),
                "subject": item.get("messageHeadline").and_then(Value::as_str).unwrap_or(""),
            })).collect::<Vec<_>>()).unwrap_or_default(),
            "files": object.get("files").and_then(Value::as_array).map(|items| items.iter().take(30).map(|item| json!({
                "path": item.get("path").and_then(Value::as_str).unwrap_or(""),
                "additions": item.get("additions").and_then(Value::as_u64).unwrap_or(0),
                "deletions": item.get("deletions").and_then(Value::as_u64).unwrap_or(0),
                "changeType": item.get("changeType").and_then(Value::as_str).unwrap_or(""),
            })).collect::<Vec<_>>()).unwrap_or_default(),
            "repository": match (object.get("headRepositoryOwner").and_then(|value| value.get("login")).and_then(Value::as_str), object.get("headRepository").and_then(|value| value.get("name")).and_then(Value::as_str)) {
                (Some(owner), Some(name)) => json!(format!("{owner}/{name}")),
                _ => Value::Null,
            },
            "url": object.get("url").cloned().unwrap_or(Value::Null),
            "mergeState": object
                .get("mergeStateStatus")
                .or_else(|| object.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("unknown"),
            "mergeable": object.get("mergeable").cloned().unwrap_or(Value::Null),
            "reviewDecision": object.get("reviewDecision").cloned().unwrap_or(Value::Null),
            "reasons": [],
            "headOid": Value::Null,
            "checks": {
                "pending": pending, "failing": failing, "successful": successful,
                "skipped": skipped, "total": total, "contexts": contexts,
            },
        }));
    }
    let data = payload.get("data").unwrap_or(&payload);
    let merge = data.get("merge").unwrap_or(data);
    let checks = data.get("checks");
    let contexts = checks
        .and_then(|value| value.get("contexts"))
        .or_else(|| checks.and_then(|value| value.get("items")))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (pending, failing, successful, skipped, total, normalized_contexts) =
        count_checks(contexts);
    let reasons: Vec<Value> = merge
        .get("reasons")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    if let Some(text) = item.as_str() {
                        json!({ "code": text, "message": text })
                    } else {
                        json!({
                            "code": item.get("code").and_then(Value::as_str).unwrap_or("reason"),
                            "message": item.get("message").and_then(Value::as_str).unwrap_or(""),
                        })
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    let context = payload.get("context");
    Ok(json!({
        "available": true,
        "provider": provider,
        "repository": context.and_then(|value| value.get("repository")).cloned().unwrap_or(Value::Null),
        "branch": context.and_then(|value| value.get("branch")).cloned().unwrap_or(Value::Null),
        "number": Value::Null,
        "title": Value::Null,
        "url": Value::Null,
        "mergeState": merge.get("state").and_then(Value::as_str).unwrap_or("unknown"),
        "mergeable": merge.get("permitted").cloned().unwrap_or(Value::Null),
        "reviewDecision": Value::Null,
        "reasons": reasons,
        "headOid": data.get("headOid").cloned().unwrap_or(Value::Null),
        "checks": {
            "pending": pending, "failing": failing, "successful": successful,
            "skipped": skipped, "total": total, "contexts": normalized_contexts,
        },
    }))
}

fn git_apply_hunk(root: &Path, params: HunkParams) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    validate_relative(&params.path)?;
    ensure!(!params.path.is_empty(), "path must not be empty");
    ensure!(
        matches!(params.side.as_str(), "old" | "new"),
        "side must be old or new"
    );
    ensure!(
        matches!(params.action.as_str(), "stage" | "revert"),
        "action must be stage or revert"
    );
    ensure!(params.start <= params.end, "invalid line range");
    let output = run_git_with(
        root,
        &["diff", "--no-ext-diff", "--no-color", "--", &params.path],
        MAX_DIFF_BYTES,
        GIT_TIMEOUT,
    )?;
    ensure!(
        !output.timed_out && !output.cancelled,
        "{}",
        git_error(&output)
    );
    ensure!(output.status.success(), "{}", git_error(&output));
    ensure!(
        !output.stdout_truncated,
        "git diff output exceeded the capture limit"
    );
    let diff =
        std::str::from_utf8(&output.stdout).context("cannot select hunks in a non-UTF-8 patch")?;
    let parsed = diffy::Patch::from_str(diff).context("Git produced an invalid patch")?;
    let start = params.start;
    let end = params.end;
    let mut selected = Vec::new();
    for hunk in parsed.hunks() {
        let range = if params.side == "old" {
            hunk.old_range()
        } else {
            hunk.new_range()
        };
        if range.is_empty() {
            continue;
        }
        let first =
            u32::try_from(range.start().saturating_sub(1)).context("line number too large")?;
        let last = first
            .checked_add(u32::try_from(range.len() - 1).context("hunk too large")?)
            .context("line number overflow")?;
        if start <= last && end >= first {
            selected.push(hunk);
        }
    }
    ensure!(!selected.is_empty(), "selection is outside changed hunks");
    let header = diff
        .split_inclusive('\n')
        .take_while(|line| !line.starts_with("@@ "));
    let mut patch_text = header.collect::<String>();
    for hunk in selected {
        let context = hunk
            .function_context()
            .map(|value| format!(" {value}"))
            .unwrap_or_default();
        let old = hunk.old_range();
        let new = hunk.new_range();
        let (old_start, new_start) = if old.is_empty() || new.is_empty() {
            (old.start(), new.start())
        } else {
            (old.start().max(1), new.start().max(1))
        };
        patch_text.push_str(&format!(
            "@@ -{old_start},{} +{new_start},{} @@{context}\n",
            old.len(),
            new.len()
        ));
        for line in hunk.lines() {
            let prefix = match line {
                diffy::Line::Context(_) => ' ',
                diffy::Line::Delete(_) => '-',
                diffy::Line::Insert(_) => '+',
            };
            let text = match line {
                diffy::Line::Context(text)
                | diffy::Line::Delete(text)
                | diffy::Line::Insert(text) => *text,
            };
            patch_text.push(prefix);
            patch_text.push_str(text);
            if !text.ends_with('\n') {
                patch_text.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    // Git still validates index, paths, modes and the target worktree/cache before touching anything.
    let patch_path = std::env::temp_dir().join(format!(
        "fovea-hunk-{}.patch",
        uuid::Uuid::new_v4().simple()
    ));
    fs::write(&patch_path, patch_text.as_bytes())?;
    let path_text = patch_path
        .to_str()
        .context("patch path is not UTF-8")?
        .to_owned();
    let mut args: Vec<&str> = vec!["apply", "--check"];
    if params.action == "revert" {
        args.push("--reverse");
    } else {
        args.push("--cached");
    }
    args.extend(["--whitespace=nowarn", path_text.as_str()]);
    let check = run_git(root, &args);
    if !check.as_ref().is_ok_and(|result| result.status.success()) {
        let _ = fs::remove_file(&patch_path);
        ensure!(
            false,
            "{}",
            check
                .map(|result| git_error(&result))
                .unwrap_or_else(|error| error.to_string())
        );
    }
    let mut apply_args: Vec<&str> = vec!["apply"];
    if params.action == "revert" {
        apply_args.push("--reverse");
    } else {
        apply_args.push("--cached");
    }
    apply_args.extend(["--whitespace=nowarn", path_text.as_str()]);
    let apply = run_git(root, &apply_args);
    let _ = fs::remove_file(&patch_path);
    let apply = apply?;
    ensure!(apply.status.success(), "{}", git_error(&apply));
    scan::invalidate(root);
    git_status(root)
}

fn git_worktrees(root: &Path) -> Result<Value> {
    if !git_repo(root)? {
        return Ok(json!({ "worktrees": [] }));
    }
    let output = run_git(root, &["worktree", "list", "--porcelain"])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    ensure!(
        !output.truncated(),
        "git worktree output exceeded the capture limit"
    );
    let mut worktrees = Vec::new();
    let mut path: Option<String> = None;
    let mut head: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut detached = false;
    let push_entry = |worktrees: &mut Vec<Value>,
                      path: &mut Option<String>,
                      head: &mut Option<String>,
                      branch: &mut Option<String>,
                      detached: &mut bool| {
        if let Some(path_value) = path.take() {
            let is_main = worktrees.is_empty();
            worktrees.push(json!({
                "path": path_value,
                "head": head.take(),
                "branch": branch.take(),
                "detached": *detached,
                "main": is_main,
                "current": false,
            }));
        }
        *head = None;
        *branch = None;
        *detached = false;
    };
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.trim().is_empty() {
            push_entry(
                &mut worktrees,
                &mut path,
                &mut head,
                &mut branch,
                &mut detached,
            );
            continue;
        }
        if let Some(value) = line.strip_prefix("worktree ") {
            push_entry(
                &mut worktrees,
                &mut path,
                &mut head,
                &mut branch,
                &mut detached,
            );
            path = Some(value.trim().to_owned());
        } else if let Some(value) = line.strip_prefix("HEAD ") {
            head = Some(value.trim().to_owned());
        } else if let Some(value) = line.strip_prefix("branch ") {
            branch = Some(value.trim().trim_start_matches("refs/heads/").to_owned());
        } else if line.trim() == "detached" {
            detached = true;
        }
    }
    push_entry(
        &mut worktrees,
        &mut path,
        &mut head,
        &mut branch,
        &mut detached,
    );
    if let Ok(canonical_root) = root.canonicalize() {
        for worktree in &mut worktrees {
            if let Some(path) = worktree.get("path").and_then(Value::as_str)
                && Path::new(path).canonicalize().ok().as_deref() == Some(canonical_root.as_path())
                && let Some(object) = worktree.as_object_mut()
            {
                object.insert("current".into(), Value::Bool(true));
            }
        }
    }
    Ok(json!({ "worktrees": worktrees }))
}

fn git_worktree_prune(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let output = run_git(root, &["worktree", "prune", "--expire", "now"])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    git_worktrees(root)
}

fn git_switch(root: &Path, branch: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    validate_branch_name(root, branch)?;
    let status = run_git(root, &["status", "--porcelain", "--untracked-files=no"])?;
    if !status.status.success() {
        bail!("{}", git_error(&status));
    }
    ensure!(
        !status.truncated(),
        "git status output exceeded the capture limit"
    );
    ensure!(
        status.stdout.is_empty(),
        "working tree has uncommitted changes; commit them before switching branches"
    );
    let output = run_git(root, &["switch", "--no-guess", branch])?;
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    scan::invalidate(root);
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
    if output.timed_out || output.cancelled {
        bail!("{}", git_error(&output));
    }
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        let lowered = message.to_lowercase();
        if lowered.contains("does not have any commits")
            || lowered.contains("unknown revision or path")
            || lowered.contains("bad default revision")
        {
            return Ok(json!({ "commits": [] }));
        }
        bail!("{}", git_error(&output));
    }
    ensure!(
        !output.truncated(),
        "git log output exceeded the capture limit"
    );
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
    let output = run_git_with(
        root,
        &[
            "show",
            "--no-ext-diff",
            "--no-color",
            "--format=",
            "--patch",
            hash,
        ],
        MAX_DIFF_BYTES,
        GIT_TIMEOUT,
    )?;
    if output.timed_out || output.cancelled {
        bail!("{}", git_error(&output));
    }
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    let patch = String::from_utf8_lossy(&output.stdout);
    let patch = patch.trim_start_matches(['\r', '\n']).to_owned();
    Ok(json!({
        "hash": hash,
        "patch": patch,
        "truncated": output.stdout_truncated,
    }))
}

fn workspace_diagnostics(root: &Path) -> Result<Value> {
    let root_text = root.to_string_lossy().into_owned();
    let output = exec::run(exec::ExecRequest {
        program: "rust-analyzer",
        args: vec![OsString::from("diagnostics"), OsString::from(&root_text)],
        cwd: Some(root),
        env: &[],
        output_limit: 4 * 1024 * 1024,
        timeout: std::time::Duration::from_secs(60),
        cancel: None,
        label: "rust-analyzer diagnostics",
    })
    .context("failed to run rust-analyzer diagnostics")?;
    if output.timed_out {
        bail!("rust-analyzer diagnostics timed out");
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut diagnostics = Vec::new();
    let mut truncated = output.stdout_truncated;
    for line in stdout.lines() {
        if diagnostics.len() >= 200 {
            truncated = true;
            break;
        }
        let Some(rest) = line.strip_prefix("at crate ") else {
            continue;
        };
        let Some((_, file_part)) = rest.split_once(", file ") else {
            continue;
        };
        let Some((file, detail)) = file_part.rsplit_once(": ") else {
            continue;
        };
        let severity = if detail.starts_with("Error ") {
            "error"
        } else if detail.starts_with("Warning ") {
            "warning"
        } else if detail.starts_with("WeakWarning ") {
            "weak"
        } else {
            continue;
        };
        let Some((_, pos_part)) = detail.split_once("from LineCol { line: ") else {
            continue;
        };
        let Some((line_text, after_line)) = pos_part.split_once(", col: ") else {
            continue;
        };
        let Some((col_text, _)) = after_line.split_once(" }") else {
            continue;
        };
        let Ok(line_no) = line_text.parse::<u32>() else {
            continue;
        };
        let Ok(col_no) = col_text.parse::<u32>() else {
            continue;
        };
        let message = detail
            .split_once("}: ")
            .map(|(_, text)| text.to_owned())
            .unwrap_or_default();
        diagnostics.push(json!({
            "path": file,
            "line": line_no,
            "column": col_no,
            "severity": severity,
            "message": message,
        }));
    }
    Ok(json!({ "diagnostics": diagnostics, "truncated": truncated }))
}

fn git_snapshot(root: &Path) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    let stash = run_git(root, &["stash", "create"])?;
    ensure!(stash.status.success(), "{}", git_error(&stash));
    let mut rev = String::from_utf8_lossy(&stash.stdout).trim().to_owned();
    if rev.is_empty() {
        let head = run_git(root, &["rev-parse", "HEAD"])?;
        ensure!(head.status.success(), "{}", git_error(&head));
        rev = String::from_utf8_lossy(&head.stdout).trim().to_owned();
    }
    ensure!(!rev.is_empty(), "workspace has no snapshot revision");
    Ok(json!({ "rev": rev }))
}

fn git_diff_ref(root: &Path, hash: &str) -> Result<Value> {
    ensure!(git_repo(root)?, "workspace is not a git repository");
    ensure!(
        !hash.is_empty() && hash.len() <= 40 && hash.chars().all(|ch| ch.is_ascii_hexdigit()),
        "invalid commit hash"
    );
    let output = run_git_with(
        root,
        &["diff", "--no-ext-diff", "--no-color", hash, "--"],
        MAX_DIFF_BYTES,
        GIT_TIMEOUT,
    )?;
    if output.timed_out || output.cancelled {
        bail!("{}", git_error(&output));
    }
    if !output.status.success() {
        bail!("{}", git_error(&output));
    }
    let patch = String::from_utf8_lossy(&output.stdout);
    Ok(json!({
        "hash": hash,
        "patch": patch.trim_start_matches(['\r', '\n']).to_owned(),
        "truncated": output.stdout_truncated,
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
            "--porcelain=v2",
            "--branch",
            "--ahead-behind",
            "--untracked-files=all",
            "-z",
        ],
    )?;
    ensure!(output.status.success(), "{}", git_error(&output));
    ensure!(
        !output.truncated(),
        "git status output exceeded the capture limit"
    );
    // Git v2 uses fixed metadata fields followed by the verbatim pathname, including spaces.
    let text = std::str::from_utf8(&output.stdout).context("Git reported a non-UTF-8 path")?;
    let mut records = text.split_terminator('\0');
    let mut branch = None;
    let mut has_upstream = false;
    let (mut ahead, mut behind) = (0_u64, 0_u64);
    let mut files = Vec::new();
    while let Some(record) = records.next() {
        if let Some(header) = record.strip_prefix("# ") {
            if let Some(head) = header.strip_prefix("branch.head ") {
                branch = Some(if head == "(detached)" { "HEAD" } else { head });
            } else if header.starts_with("branch.upstream ") {
                has_upstream = true;
            } else if let Some(counts) = header.strip_prefix("branch.ab +") {
                let (left, right) = counts
                    .split_once(" -")
                    .context("invalid Git branch counts")?;
                ahead = left.parse()?;
                behind = right.parse()?;
            }
            continue;
        }
        let (kind, rest) = record
            .split_once(' ')
            .context("invalid Git status record")?;
        let (xy, path) = match kind {
            "?" => ("??", rest),
            "1" | "2" | "u" => {
                let fields = match kind {
                    "1" => 8,
                    "2" => 9,
                    _ => 10,
                };
                let mut parts = rest.splitn(fields, ' ');
                let xy = parts.next().context("missing Git status")?;
                let path = parts.nth(fields - 2).context("missing Git path")?;
                if kind == "2" {
                    records.next().context("missing original Git path")?;
                }
                (xy, path)
            }
            _ => bail!("unknown Git status record"),
        };
        ensure!(
            xy.is_ascii() && xy.len() == 2 && !path.is_empty(),
            "invalid Git file status"
        );
        let staged = kind != "?" && kind != "u" && !xy.starts_with('.');
        let unstaged = !xy.ends_with('.') || kind == "u";
        ensure!(
            files.len() < MAX_ENTRIES,
            "too many changes to display safely"
        );
        files.push(
            json!({"path":path,"status":xy.trim_matches('.'),"staged":staged,"unstaged":unstaged}),
        );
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
    let mut output = run_git_with(root, &args, MAX_DIFF_BYTES, GIT_TIMEOUT)?;
    // `git diff` omits untracked files; synthesize their patch with --no-index.
    if let Some(path) = path {
        let tracked = run_git(root, &["ls-files", "--error-unmatch", "--", path])
            .map(|output| output.status.success())
            .unwrap_or(false);
        if !tracked {
            let untracked = run_git_with(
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
                MAX_DIFF_BYTES,
                GIT_TIMEOUT,
            )?;
            if untracked.timed_out || untracked.cancelled {
                bail!("{}", git_error(&untracked));
            }
            if untracked.status.success() || untracked.status.code() == Some(1) {
                output = untracked;
            }
        }
    }
    if output.timed_out || output.cancelled {
        bail!("{}", git_error(&output));
    }
    if !output.status.success() && output.status.code() != Some(1) {
        bail!("{}", git_error(&output));
    }
    Ok(json!({
        "path": path,
        "patch": String::from_utf8_lossy(&output.stdout),
        "truncated": output.stdout_truncated,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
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
    fn status_preserves_unicode_spaces_and_rename_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.name", "Test"]);
        git(root, &["config", "user.email", "test@example.com"]);
        fs::write(root.join("old.txt"), "sample").unwrap();
        git(root, &["add", "old.txt"]);
        git(root, &["commit", "-qm", "initial"]);
        git(root, &["mv", "old.txt", "新 文件.txt"]);
        fs::write(root.join("  next.txt"), "second").unwrap();
        let result = call(root, "git.status", json!({})).unwrap();
        let files = result["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["path"], "新 文件.txt");
        assert_eq!(files[0]["status"], "R");
        assert_eq!(files[1]["path"], "  next.txt");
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
        let renamed = call(
            root,
            "git.branch.rename",
            json!({"homeId":"home-1","agentId":"a","name":"feature/renamed"}),
        )
        .unwrap();
        assert_eq!(renamed["branch"], "feature/renamed");
        let branches = call(
            root,
            "git.branches",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        let names: Vec<&str> = branches["branches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect();
        assert!(names.contains(&"feature/renamed"));
        assert!(
            call(
                root,
                "git.branch.delete",
                json!({"homeId":"home-1","agentId":"a","name":"feature/renamed"})
            )
            .is_err()
        );
        call(
            root,
            "git.branch.create",
            json!({"homeId":"home-1","agentId":"a","name":"feature/delete-me"}),
        )
        .unwrap();
        // Delete the non-current branch safely.
        run_git(root, &["switch", "-q", "feature/renamed"]).unwrap();
        call(
            root,
            "git.branch.delete",
            json!({"homeId":"home-1","agentId":"a","name":"feature/delete-me"}),
        )
        .unwrap();
        let worktrees = call(
            root,
            "git.worktrees",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        assert!(
            worktrees["worktrees"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["main"] == true && item["current"] == true)
        );
        call(
            root,
            "git.worktree.prune",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
    }

    #[test]
    fn stages_and_reverts_selected_hunks_safely() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        fs::write(root.join("a.txt"), "one\n").unwrap();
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
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let staged = call(
            root,
            "git.hunk",
            json!({"path":"a.txt","side":"new","start":0,"end":0,"action":"stage"}),
        )
        .unwrap();
        assert!(staged["files"][0]["staged"] == true);
        let cached = run_git(root, &["diff", "--cached", "--", "a.txt"]).unwrap();
        assert!(String::from_utf8_lossy(&cached.stdout).contains("+two"));
        let reverted = call(
            root,
            "git.hunk",
            json!({"path":"a.txt","side":"new","start":0,"end":0,"action":"revert"}),
        );
        // The single change is already staged; there is no unstaged hunk left to revert.
        assert!(reverted.is_err());
    }

    #[test]
    fn reverts_an_unstaged_hunk_without_touching_other_lines() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        fs::write(root.join("a.txt"), "one\nkeep\n").unwrap();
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
        fs::write(root.join("a.txt"), "two\nkeep\n").unwrap();
        call(
            root,
            "git.hunk",
            json!({"path":"a.txt","side":"new","start":1,"end":1,"action":"revert"}),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(root.join("a.txt")).unwrap(),
            "one\nkeep\n"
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
        assert_eq!(
            call(dir.path(), "git.status", json!({})).unwrap()["ahead"],
            1
        );
        let pushed = call(dir.path(), "git.push", json!({"homeId":"h","agentId":"a"})).unwrap();
        assert_eq!(pushed["ahead"], 0);
        let log = git(
            remote.path(),
            &["log", "--format=%s", &format!("refs/heads/{branch}")],
        );
        assert!(log.contains("second"), "{log}");
        call(dir.path(), "git.fetch", json!({})).unwrap();
        call(dir.path(), "git.pull", json!({})).unwrap();
        fs::write(dir.path().join("scratch.txt"), "draft").unwrap();
        assert!(call(dir.path(), "git.pull", json!({})).is_err());
        call(dir.path(), "git.stash.save", json!({})).unwrap();
        assert!(!dir.path().join("scratch.txt").exists());
        call(dir.path(), "git.stash.apply", json!({})).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("scratch.txt")).unwrap(),
            "draft"
        );
        assert!(!git(dir.path(), &["stash", "list"]).is_empty());
        assert!(call(dir.path(), "git.stash.apply", json!({})).is_err());
        fs::remove_file(dir.path().join("scratch.txt")).unwrap();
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
