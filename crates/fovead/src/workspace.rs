//! Read-only workspace inspection for a configured ACP agent.
//!
//! Every operation resolves the workspace from the daemon's own agent
//! configuration. Clients never pass filesystem roots; relative paths are
//! confined to that canonical directory.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::config::Profile;

const MAX_ENTRIES: usize = 1000;
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_DIFF_BYTES: usize = 512 * 1024;
const SKIPPED_DIRS: [&str; 3] = [".git", "node_modules", "target"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    home_id: String,
    agent_id: String,
}

/// Returns the configured agent for `workspace.*` / `git.*` requests.
pub(crate) fn profile_for(agents: &BTreeMap<String, Profile>, params: &Value) -> Result<Profile> {
    let target: Target =
        serde_json::from_value(params.clone()).context("invalid workspace target")?;
    agents
        .get(&target.agent_id)
        .filter(|profile| profile.home_id == target.home_id)
        .cloned()
        .context("agent not configured for this Home")
}

/// Runs one read-only workspace RPC against the configured agent directory.
pub(crate) fn call(profile: &Profile, method: &str, params: Value) -> Result<Value> {
    let root = profile.cwd.canonicalize().with_context(|| {
        format!(
            "workspace directory is not available: {}",
            profile.cwd.display()
        )
    })?;
    let Value::Object(mut fields) = params else {
        bail!("invalid workspace params");
    };
    let path = match fields.remove("path") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) => Some(path),
        Some(_) => bail!("invalid workspace path"),
    };
    let _: Target =
        serde_json::from_value(Value::Object(fields)).context("invalid workspace target")?;
    match method {
        "workspace.files" => {
            let relative = path.unwrap_or_default();
            let dir = resolve_existing(&root, &relative)?;
            ensure!(dir.is_dir(), "path is not a directory");
            let entries = list_dir(&dir, &relative)?;
            Ok(json!({
                "path": relative,
                "entries": entries.entries,
                "truncated": entries.truncated,
            }))
        }
        "workspace.read" => {
            let path = path.context("path must not be empty")?;
            validate_relative(&path)?;
            ensure!(!path.is_empty(), "path must not be empty");
            let file = resolve_existing(&root, &path)?;
            ensure!(file.is_file(), "path is not a regular file");
            let content = read_text_file(&file)?;
            Ok(json!({
                "path": path,
                "text": content.text,
                "truncated": content.truncated,
            }))
        }
        "git.status" => git_status(&root),
        "git.diff" => {
            let relative = path.filter(|path| !path.is_empty());
            if let Some(path) = &relative {
                validate_relative(path)?;
            }
            git_diff(&root, relative.as_deref())
        }
        _ => bail!("unknown workspace method"),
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
    let text = String::from_utf8(bytes).context("file is not UTF-8 text")?;
    Ok(TextFile { text, truncated })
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
    let output = run_git(root, &args)?;
    if !output.status.success() {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn profile(cwd: &Path) -> Profile {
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
    fn list_and_read_are_confined_to_the_workspace() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("node_modules")).unwrap();
        fs::write(dir.path().join("src/main.ts"), "export const x = 1;\n").unwrap();
        fs::write(dir.path().join("notes.md"), "# hi\n").unwrap();
        let profile = profile(dir.path());
        let listed = call(
            &profile,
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
            &profile,
            "workspace.read",
            json!({"homeId":"home-1","agentId":"a","path":"src/main.ts"}),
        )
        .unwrap();
        assert_eq!(read["text"], "export const x = 1;\n");
        for path in ["../outside", "/etc/passwd", "src/../../outside"] {
            let result = call(
                &profile,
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
        let profile = profile(dir.path());
        assert!(
            call(
                &profile,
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
        let profile = profile(dir.path());
        let status = call(
            &profile,
            "git.status",
            json!({"homeId":"home-1","agentId":"a"}),
        )
        .unwrap();
        assert_eq!(status["isGit"], true);
        assert!(status["branch"].as_str().is_some());
        assert_eq!(status["files"][0]["path"], "a.txt");
        let diff = call(
            &profile,
            "git.diff",
            json!({"homeId":"home-1","agentId":"a","path":"a.txt"}),
        )
        .unwrap();
        assert!(diff["patch"].as_str().unwrap().contains("-old"));
        assert!(diff["patch"].as_str().unwrap().contains("+new"));
    }
}
