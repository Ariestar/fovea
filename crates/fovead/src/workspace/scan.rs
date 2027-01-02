//! Complete workspace scans and the daemon-wide per-workspace scan cache.
//!
//! `workspace.stamp` hashes the full workspace metadata tree (no arbitrary
//! file cap) so changes anywhere in a large repository are observed.
//! `workspace.index` reuses the cached listing while the per-workspace
//! filesystem watcher reports no change, falls back to a scan when the
//! watcher is unavailable, and rebuilds when changes arrive. The cache is
//! keyed by the canonical workspace root, so every client and concurrent
//! request shares it; explicit workspace mutations drop the entry instead of
//! waiting for the next poll.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Instant, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde_json::{Value, json};

use super::is_skipped_dir;

/// Filesystem change notification so unchanged workspaces are answered from
/// the shared cache without repeatedly walking every file on every poll.
#[cfg(windows)]
mod watcher {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const FILE_NOTIFY_CHANGE_FILE_NAME: u32 = 0x0000_0001;
    const FILE_NOTIFY_CHANGE_DIR_NAME: u32 = 0x0000_0002;
    const FILE_NOTIFY_CHANGE_ATTRIBUTES: u32 = 0x0000_0004;
    const FILE_NOTIFY_CHANGE_SIZE: u32 = 0x0000_0008;
    const FILE_NOTIFY_CHANGE_LAST_WRITE: u32 = 0x0000_0010;
    const WATCH_FLAGS: u32 = FILE_NOTIFY_CHANGE_FILE_NAME
        | FILE_NOTIFY_CHANGE_DIR_NAME
        | FILE_NOTIFY_CHANGE_ATTRIBUTES
        | FILE_NOTIFY_CHANGE_SIZE
        | FILE_NOTIFY_CHANGE_LAST_WRITE;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const INVALID_HANDLE_VALUE: usize = usize::MAX;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn FindFirstChangeNotificationW(
            path: *const u16,
            watch_subtree: i32,
            filter: u32,
        ) -> *mut c_void;
        fn FindNextChangeNotification(handle: *mut c_void) -> i32;
        fn FindCloseChangeNotification(handle: *mut c_void) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
    }

    pub(super) struct Watcher {
        handle: usize,
    }

    impl Watcher {
        pub(super) fn new(root: &Path) -> Option<Self> {
            let wide: Vec<u16> = root.as_os_str().encode_wide().chain(Some(0)).collect();
            // SAFETY: `wide` is a NUL-terminated UTF-16 path alive for the call;
            // the returned handle is either a valid notification handle or an
            // invalid sentinel that is rejected below.
            let handle = unsafe { FindFirstChangeNotificationW(wide.as_ptr(), 1, WATCH_FLAGS) };
            let handle = handle as usize;
            if handle == 0 || handle == INVALID_HANDLE_VALUE {
                return None;
            }
            Some(Self { handle })
        }

        pub(super) fn signaled(&self) -> bool {
            // SAFETY: `self.handle` is a live notification handle owned by `self`.
            let wait = unsafe { WaitForSingleObject(self.handle as *mut c_void, 0) };
            wait != WAIT_TIMEOUT
        }

        pub(super) fn reset(&self) -> bool {
            // SAFETY: `self.handle` is a live notification handle owned by `self`.
            unsafe { FindNextChangeNotification(self.handle as *mut c_void) != 0 }
        }
    }

    impl Drop for Watcher {
        fn drop(&mut self) {
            // SAFETY: the handle is owned by this watcher and closed once.
            unsafe {
                FindCloseChangeNotification(self.handle as *mut c_void);
            }
        }
    }
}

#[cfg(not(windows))]
mod watcher {
    use std::path::Path;

    pub(super) struct Watcher;

    impl Watcher {
        pub(super) fn new(_root: &Path) -> Option<Self> {
            None
        }

        pub(super) fn signaled(&self) -> bool {
            true
        }

        pub(super) fn reset(&self) -> bool {
            false
        }
    }
}

#[derive(Clone)]
pub(super) struct IndexScan {
    pub files: Vec<Value>,
    pub truncated: bool,
    pub total: usize,
}

struct Snapshot {
    stamp: String,
    index: Option<IndexScan>,
    completed_at: Instant,
}

struct EntryState {
    watcher: Option<watcher::Watcher>,
    watcher_failed: bool,
    revision: u64,
    snapshot: Option<Snapshot>,
}

struct CacheEntry {
    state: Mutex<EntryState>,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Arc<CacheEntry>>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<CacheEntry>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_key(root: &Path) -> PathBuf {
    root.canonicalize().unwrap_or_else(|_| root.to_path_buf())
}

fn entry_for(key: &Path) -> Arc<CacheEntry> {
    let mut cache = cache().lock().unwrap_or_else(PoisonError::into_inner);
    cache
        .entry(key.to_path_buf())
        .or_insert_with(|| {
            Arc::new(CacheEntry {
                state: Mutex::new(EntryState {
                    watcher: None,
                    watcher_failed: false,
                    revision: 0,
                    snapshot: None,
                }),
            })
        })
        .clone()
}

/// Drops cached scans for one workspace after an explicit mutation and bumps
/// the fingerprint revision so the next request never returns the old stamp.
pub(super) fn invalidate(root: &Path) {
    let key = cache_key(root);
    let entry = {
        let cache = cache().lock().unwrap_or_else(PoisonError::into_inner);
        cache.get(&key).cloned()
    };
    let Some(entry) = entry else {
        return;
    };
    let mut state = entry.state.lock().unwrap_or_else(PoisonError::into_inner);
    state.snapshot = None;
    state.revision = state.revision.wrapping_add(1);
    let signaled = state
        .watcher
        .as_ref()
        .is_some_and(|watcher| watcher.signaled());
    if signaled
        && !state
            .watcher
            .as_ref()
            .is_some_and(|watcher| watcher.reset())
    {
        state.watcher = None;
        state.watcher_failed = true;
    }
}

fn ensure_watcher(state: &mut EntryState, root: &Path) {
    if state.watcher.is_none() && !state.watcher_failed {
        match watcher::Watcher::new(root) {
            Some(watcher) => state.watcher = Some(watcher),
            None => state.watcher_failed = true,
        }
    }
}

fn watcher_clean(state: &EntryState) -> bool {
    state
        .watcher
        .as_ref()
        .is_some_and(|watcher| !watcher.signaled())
}

/// Resets a signalled watcher and bumps the fingerprint revision so any
/// observed filesystem change changes the stamp even when metadata timestamps
/// collide within the filesystem's clock granularity.
fn reset_changes(state: &mut EntryState) -> bool {
    let signaled = match state.watcher.as_ref() {
        Some(watcher) => watcher.signaled(),
        None => return false,
    };
    if !signaled {
        return false;
    }
    state.revision = state.revision.wrapping_add(1);
    if !state
        .watcher
        .as_ref()
        .is_some_and(|watcher| watcher.reset())
    {
        state.watcher = None;
        state.watcher_failed = true;
    }
    true
}

fn scan_stamp_stable(root: &Path, state: &mut EntryState) -> String {
    reset_changes(state);
    let mut stamp = compute_stamp(root, state.revision);
    for _ in 0..2 {
        if !reset_changes(state) {
            return stamp;
        }
        stamp = compute_stamp(root, state.revision);
    }
    stamp
}

fn scan_index_stable(root: &Path, state: &mut EntryState) -> Result<(String, IndexScan)> {
    reset_changes(state);
    let mut scanned = scan_index(root, state.revision)?;
    for _ in 0..2 {
        if !reset_changes(state) {
            return Ok(scanned);
        }
        scanned = scan_index(root, state.revision)?;
    }
    Ok(scanned)
}

/// Returns the complete workspace fingerprint.
///
/// The cached stamp is served while the filesystem watcher reports no change;
/// if the notification is signalled (or unavailable) the workspace is scanned.
pub(super) fn stamp(root: &Path) -> String {
    let key = cache_key(root);
    let started = Instant::now();
    let entry = entry_for(&key);
    let mut state = entry.state.lock().unwrap_or_else(PoisonError::into_inner);
    ensure_watcher(&mut state, root);
    if let Some(snapshot) = state.snapshot.as_ref()
        && (watcher_clean(&state) || snapshot.completed_at >= started)
    {
        return snapshot.stamp.clone();
    }
    let stamp = scan_stamp_stable(root, &mut state);
    let completed_at = Instant::now();
    match state.snapshot.as_mut() {
        Some(snapshot) if snapshot.stamp == stamp => {
            snapshot.completed_at = completed_at;
        }
        Some(snapshot) => {
            snapshot.stamp = stamp.clone();
            snapshot.index = None;
            snapshot.completed_at = completed_at;
        }
        None => {
            state.snapshot = Some(Snapshot {
                stamp: stamp.clone(),
                index: None,
                completed_at,
            });
        }
    }
    stamp
}

/// Returns the complete file index, reusing the shared cached listing while
/// the workspace fingerprint is unchanged.
pub(super) fn index(root: &Path, offset: usize, limit: usize) -> Result<IndexScan> {
    let key = cache_key(root);
    let started = Instant::now();
    let entry = entry_for(&key);
    let mut state = entry.state.lock().unwrap_or_else(PoisonError::into_inner);
    ensure_watcher(&mut state, root);
    let fresh = state.snapshot.as_ref().is_some_and(|snapshot| {
        snapshot.index.is_some() && (watcher_clean(&state) || snapshot.completed_at >= started)
    });
    let scan = if fresh {
        state
            .snapshot
            .as_ref()
            .and_then(|s| s.index.clone())
            .ok_or_else(|| anyhow::anyhow!("cached index unavailable"))?
    } else {
        let (stamp, scanned) = scan_index_stable(root, &mut state)?;
        state.snapshot = Some(Snapshot {
            stamp,
            index: Some(scanned.clone()),
            completed_at: Instant::now(),
        });
        scanned
    };
    let total = scan.files.len();
    let files = scan.files.into_iter().skip(offset).take(limit).collect();
    Ok(IndexScan {
        files,
        truncated: scan.truncated,
        total,
    })
}

fn compute_stamp(root: &Path, revision: u64) -> String {
    let mut hasher = DefaultHasher::new();
    walk_stamp(root, "", &mut hasher);
    hash_git_metadata(root, &mut hasher);
    revision.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn scan_index(root: &Path, revision: u64) -> Result<(String, IndexScan)> {
    let mut hasher = DefaultHasher::new();
    let mut files = Vec::new();
    let mut truncated = false;
    walk_index(root, "", &mut files, &mut truncated, &mut hasher)?;
    hash_git_metadata(root, &mut hasher);
    revision.hash(&mut hasher);
    Ok((
        format!("{:016x}", hasher.finish()),
        IndexScan {
            files,
            truncated,
            total: 0,
        },
    ))
}

fn hash_meta(hasher: &mut DefaultHasher, relative: &str, kind: u8, metadata: &fs::Metadata) {
    relative.hash(hasher);
    kind.hash(hasher);
    metadata.len().hash(hasher);
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .hash(hasher);
}

fn walk_stamp(dir: &Path, relative: &str, hasher: &mut DefaultHasher) {
    let Ok(read_dir) = fs::read_dir(dir) else {
        relative.hash(hasher);
        0xffu8.hash(hasher);
        return;
    };
    let mut entries: Vec<_> = read_dir.filter_map(std::result::Result::ok).collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        let relative_path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            if is_skipped_dir(&name) {
                continue;
            }
            if let Ok(metadata) = entry.metadata() {
                hash_meta(hasher, &relative_path, b'd', &metadata);
            }
            walk_stamp(&path, &relative_path, hasher);
        } else if let Ok(metadata) = entry.metadata() {
            hash_meta(hasher, &relative_path, b'f', &metadata);
        }
    }
}

fn walk_index(
    dir: &Path,
    relative: &str,
    files: &mut Vec<Value>,
    truncated: &mut bool,
    hasher: &mut DefaultHasher,
) -> Result<()> {
    let read_dir = fs::read_dir(dir).with_context(|| format!("reading directory: {relative}"))?;
    let mut entries = Vec::new();
    for entry in read_dir {
        match entry {
            Ok(entry) => entries.push(entry),
            Err(_) => *truncated = true,
        }
    }
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            *truncated = true;
            continue;
        };
        let path = entry.path();
        let relative_path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            if is_skipped_dir(&name) {
                continue;
            }
            match entry.metadata() {
                Ok(metadata) => hash_meta(hasher, &relative_path, b'd', &metadata),
                Err(_) => *truncated = true,
            }
            if walk_index(&path, &relative_path, files, truncated, hasher).is_err() {
                *truncated = true;
            }
        } else if let Ok(metadata) = entry.metadata() {
            hash_meta(hasher, &relative_path, b'f', &metadata);
            if is_skipped_dir(&name) {
                continue;
            }
            files.push(json!({
                "name": name,
                "path": relative_path,
                "kind": "file",
            }));
        } else {
            *truncated = true;
        }
    }
    Ok(())
}

fn hash_git_metadata(root: &Path, hasher: &mut DefaultHasher) {
    let dot_git = root.join(".git");
    let Ok(metadata) = fs::symlink_metadata(&dot_git) else {
        return;
    };
    if metadata.is_file() {
        hash_meta(hasher, ".git", b'g', &metadata);
        if let Ok(content) = fs::read_to_string(&dot_git) {
            content.trim().hash(hasher);
            if let Some(target) = content.trim().strip_prefix("gitdir:") {
                let target = Path::new(target.trim());
                let git_dir = if target.is_absolute() {
                    target.to_path_buf()
                } else {
                    root.join(target)
                };
                hash_git_dir(&git_dir, hasher);
            }
        }
    } else if metadata.is_dir() {
        hash_git_dir(&dot_git, hasher);
    }
}

fn hash_git_dir(dir: &Path, hasher: &mut DefaultHasher) {
    hash_git_files(dir, "", hasher);
    if let Ok(content) = fs::read_to_string(dir.join("commondir")) {
        let common = Path::new(content.trim());
        let common_dir = if common.is_absolute() {
            common.to_path_buf()
        } else {
            dir.join(common)
        };
        hash_git_files(&common_dir, "common", hasher);
    }
}

fn hash_git_files(dir: &Path, prefix: &str, hasher: &mut DefaultHasher) {
    for name in ["HEAD", "index", "packed-refs", "ORIG_HEAD", "MERGE_HEAD"] {
        if let Ok(metadata) = fs::metadata(dir.join(name)) {
            hash_meta(hasher, &format!("{prefix}:{name}"), b'g', &metadata);
        }
    }
    hash_refs(&dir.join("refs"), &format!("{prefix}/refs"), hasher);
}

fn hash_refs(dir: &Path, relative: &str, hasher: &mut DefaultHasher) {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = read_dir.filter_map(std::result::Result::ok).collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let relative_path = format!("{relative}/{name}");
        let kind = if file_type.is_dir() { b'd' } else { b'f' };
        if let Ok(metadata) = entry.metadata() {
            hash_meta(hasher, &relative_path, kind, &metadata);
        }
        if file_type.is_dir() {
            hash_refs(&entry.path(), &relative_path, hasher);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{MAX_DIFF_BYTES, call};
    use super::*;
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

    #[test]
    fn stamp_and_index_cover_files_beyond_the_old_cap() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for index in 0..2050 {
            fs::write(root.join(format!("file-{index:04}.txt")), "x").unwrap();
        }
        let first = call(root, "workspace.stamp", json!({})).unwrap()["stamp"]
            .as_str()
            .unwrap()
            .to_owned();
        fs::write(root.join("file-2049.txt"), "changed contents").unwrap();
        let second = call(root, "workspace.stamp", json!({})).unwrap()["stamp"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(first, second);

        let index = call(root, "workspace.index", json!({})).unwrap();
        assert_eq!(index["truncated"], false);
        assert_eq!(index["total"], 2050);
        let first_page = index["files"].as_array().unwrap();
        assert_eq!(first_page.len(), 500);
        let mut paths: Vec<String> = first_page
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_owned())
            .collect();
        let mut next = index["nextOffset"].as_u64();
        while let Some(offset) = next {
            let page = call(root, "workspace.index", json!({"offset": offset})).unwrap();
            paths.extend(
                page["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|file| file["path"].as_str().unwrap().to_owned()),
            );
            next = page["nextOffset"].as_u64();
        }
        assert_eq!(paths.len(), 2050);
        assert_eq!(paths[0], "file-0000.txt");
        assert_eq!(paths[2049], "file-2049.txt");
    }

    #[test]
    fn cached_index_is_shared_and_invalidated_by_changes() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "a\n").unwrap();
        let first = call(root, "workspace.index", json!({})).unwrap();
        assert_eq!(first["files"].as_array().unwrap().len(), 1);

        // External filesystem changes still invalidate the cached listing.
        fs::write(root.join("b.txt"), "b\n").unwrap();
        let second = call(root, "workspace.index", json!({})).unwrap();
        let paths: Vec<&str> = second["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, vec!["a.txt", "b.txt"]);

        // Explicit RPC mutations invalidate immediately as well.
        call(root, "workspace.create", json!({"path": "c.txt"})).unwrap();
        let third = call(root, "workspace.index", json!({})).unwrap();
        assert_eq!(third["files"].as_array().unwrap().len(), 3);
        call(root, "workspace.delete", json!({"path": "b.txt"})).unwrap();
        let fourth = call(root, "workspace.index", json!({})).unwrap();
        let paths: Vec<&str> = fourth["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, vec!["a.txt", "c.txt"]);
    }

    #[test]
    fn large_diff_and_show_are_truncated_at_the_capture_budget() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("big.txt"), "base\n").unwrap();
        git(root, &["add", "big.txt"]);
        git(root, &["commit", "-qm", "base"]);

        let huge = format!("{}\n", "x".repeat(MAX_DIFF_BYTES + 128 * 1024));
        fs::write(root.join("big.txt"), &huge).unwrap();
        let diff = call(root, "git.diff", json!({"path": "big.txt"})).unwrap();
        assert_eq!(diff["truncated"], true);
        let patch = diff["patch"].as_str().unwrap();
        assert_eq!(patch.len(), MAX_DIFF_BYTES);

        git(root, &["add", "big.txt"]);
        git(root, &["commit", "-qm", "huge"]);
        let hash = git(root, &["rev-parse", "HEAD"]);
        let shown = call(root, "git.show", json!({"hash": hash})).unwrap();
        assert_eq!(shown["truncated"], true);
        let patch = shown["patch"].as_str().unwrap();
        assert!(patch.len() <= MAX_DIFF_BYTES);
        assert!(patch.len() >= MAX_DIFF_BYTES - 4);
    }

    #[cfg(windows)]
    #[test]
    fn stamp_detects_same_length_edit_inside_one_timestamp_tick() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("a.txt"), "aaaa").unwrap();
        let first = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        fs::write(root.join("a.txt"), "bbbb").unwrap();
        let second = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        assert_ne!(first, second);
    }

    #[test]
    fn stamp_tracks_git_head_and_ref_changes() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        init_repo(root);
        fs::write(root.join("a.txt"), "a\n").unwrap();
        git(root, &["add", "a.txt"]);
        git(root, &["commit", "-qm", "first"]);
        let first = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        git(root, &["branch", "feature"]);
        git(root, &["switch", "-q", "feature"]);
        let second = call(root, "workspace.stamp", json!({})).unwrap()["stamp"].clone();
        assert_ne!(first, second);
    }
}
