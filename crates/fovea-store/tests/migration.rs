mod common;

use std::fs;
use std::path::PathBuf;

use common::{TempDir, snapshot_tree};
use fovea_store::{
    AgentProfile, ConversationScope, Home, Line, MergeRecord, Message, MessageRole, Project,
    RunRecord, Store, StoreError,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const SECRET_TOKEN: &str = "super-secret-credential-42";
const SECRET_ATTACHMENT: &str = "secret attachment data";

/// Mirror of the bundle payload with the same field order, used to reseal bundles
/// with mutated content while keeping the SHA-256 checksum consistent.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct TestPayload {
    home: Home,
    lines: Vec<Line>,
    messages: Vec<Message>,
    merges: Vec<MergeRecord>,
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    agents: Vec<AgentProfile>,
    #[serde(default)]
    scopes: Vec<ConversationScope>,
    #[serde(default)]
    runs: Vec<RunRecord>,
}

impl TestPayload {
    fn parse(bundle_bytes: &[u8]) -> (serde_json::Value, Self) {
        let value: serde_json::Value = serde_json::from_slice(bundle_bytes).unwrap();
        let payload: Self = serde_json::from_value(value["payload"].clone()).unwrap();
        (value, payload)
    }

    fn seal(&self, value: &serde_json::Value) -> Vec<u8> {
        let canonical = serde_json::to_vec(self).unwrap();
        let digest = sha256_hex(&canonical);
        let mut next = value.clone();
        next["checksum"] = serde_json::json!({ "algorithm": "sha256", "digest": digest });
        next["payload"] = serde_json::to_value(self).unwrap();
        let mut bytes = serde_json::to_vec_pretty(&next).unwrap();
        bytes.push(b'\n');
        bytes
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

struct Fixture {
    store: Store,
    bundle_path: PathBuf,
    home: Home,
    parent_line: Line,
    forked_line: Line,
    parent_messages: Vec<Message>,
    fork_messages: Vec<Message>,
    merge: MergeRecord,
}

fn make_fixture(tmp: &TempDir, label: &str) -> Fixture {
    let data = tmp.join(&format!("{label}-source-data"));
    let mut store = Store::open(&data).unwrap();
    let home = store.create_home("Work").unwrap();
    let parent_line = store.create_line(&home.id, "Idea A").unwrap();
    let m1 = store
        .add_message(
            &home.id,
            &parent_line.id,
            MessageRole::User,
            "first message",
        )
        .unwrap();
    let m2 = store
        .add_message(
            &home.id,
            &parent_line.id,
            MessageRole::Assistant,
            "second message",
        )
        .unwrap();
    let m3 = store
        .add_message(
            &home.id,
            &parent_line.id,
            MessageRole::User,
            "third message",
        )
        .unwrap();
    let forked_line = store
        .fork_line(
            &home.id,
            &parent_line.id,
            "Fork B",
            &[m1.id.clone(), m3.id.clone()],
        )
        .unwrap();
    let f1 = store
        .add_message(&home.id, &forked_line.id, MessageRole::User, "fork message")
        .unwrap();
    let f2 = store
        .add_message(
            &home.id,
            &forked_line.id,
            MessageRole::Assistant,
            "fork reply",
        )
        .unwrap();
    let merge = store
        .merge_line(
            &home.id,
            &forked_line.id,
            &parent_line.id,
            "Adopt fork conclusion",
            &[f1.id.clone(), f2.id.clone()],
        )
        .unwrap();
    let bundle_path = tmp.join(&format!("{label}.fovea.json"));
    store.export_home(&home.id, &bundle_path).unwrap();
    Fixture {
        store,
        bundle_path,
        home,
        parent_line,
        forked_line,
        parent_messages: vec![m1, m2, m3],
        fork_messages: vec![f1, f2],
        merge,
    }
}

fn reject_bundle(tmp: &TempDir, name: &str, bytes: &[u8], expect_incompatible: bool) {
    let bundle_path = tmp.join(&format!("reject-{name}.fovea.json"));
    fs::write(&bundle_path, bytes).unwrap();
    let target = tmp.join(&format!("reject-target-{name}"));
    let error = Store::import_home(&target, &bundle_path).unwrap_err();
    let matched = match &error {
        StoreError::IncompatibleBundle { .. } => expect_incompatible,
        StoreError::InvalidBundle { .. } => !expect_incompatible,
        _ => false,
    };
    assert!(
        matched,
        "unexpected rejection for {name}: {error:?} (expected incompatible={expect_incompatible})"
    );
    assert!(
        !target.exists(),
        "rejected import {name} must not create or modify the target data root"
    );
}

#[test]
fn export_import_roundtrip_preserves_ids_content_forks_and_sources() {
    let tmp = TempDir::new("roundtrip");
    let source_root = tmp.join("source-data");
    let mut source_store = Store::open(&source_root).unwrap();
    let home_one = source_store.default_home().unwrap();
    let work = source_store.create_home("Work").unwrap();

    // Content in the default Home must never leak into the exported Work bundle.
    let personal_line = source_store
        .create_line(&home_one.id, "Personal line")
        .unwrap();
    let personal_msg = source_store
        .add_message(
            &home_one.id,
            &personal_line.id,
            MessageRole::User,
            "only in home one",
        )
        .unwrap();

    let idea_a = source_store.create_line(&work.id, "Idea A").unwrap();
    let a1 = source_store
        .add_message(
            &work.id,
            &idea_a.id,
            MessageRole::User,
            "第一行\n第二行 with emoji 🦀 and \"quotes\"",
        )
        .unwrap();
    let a2 = source_store
        .add_message(&work.id, &idea_a.id, MessageRole::Assistant, "reply one")
        .unwrap();
    let a3 = source_store
        .add_message(&work.id, &idea_a.id, MessageRole::User, "reply two")
        .unwrap();
    let idea_b = source_store
        .fork_line(
            &work.id,
            &idea_a.id,
            "Idea B fork",
            &[a1.id.clone(), a3.id.clone()],
        )
        .unwrap();
    let b1 = source_store
        .add_message(&work.id, &idea_b.id, MessageRole::User, "fork message")
        .unwrap();
    let idea_c = source_store.create_line(&work.id, "Standalone").unwrap();
    let c1 = source_store
        .add_message(&work.id, &idea_c.id, MessageRole::User, "line c message")
        .unwrap();
    let merge = source_store
        .merge_line(
            &work.id,
            &idea_b.id,
            &idea_a.id,
            "采纳分支 B 的结论：只保留 b1",
            std::slice::from_ref(&b1.id),
        )
        .unwrap();

    // Local credentials and unrelated files live in the Home directory but are not data.
    let credentials_path = source_store.credentials_path(&work.id).unwrap();
    fs::write(
        &credentials_path,
        format!("{{\"token\":\"{SECRET_TOKEN}\"}}"),
    )
    .unwrap();
    let attachments_dir = source_store.home_dir(&work.id).unwrap().join("attachments");
    fs::create_dir_all(&attachments_dir).unwrap();
    fs::write(attachments_dir.join("blob.txt"), SECRET_ATTACHMENT).unwrap();

    let source_snapshot = snapshot_tree(&source_root);

    // Export into a not-yet-existing parent directory.
    let bundle_path = tmp.join("exports").join("work.fovea.json");
    let exported = source_store.export_home(&work.id, &bundle_path).unwrap();
    assert_eq!(exported.home, work);
    assert_eq!(exported.path, bundle_path);
    assert_eq!(exported.lines, 3);
    assert_eq!(exported.messages, 5);
    assert_eq!(exported.merges, 1);
    assert!(exported.bytes > 0);
    assert_eq!(fs::metadata(&bundle_path).unwrap().len(), exported.bytes);

    // Exporting to an existing path is refused and leaves the file untouched.
    let bundle_before = fs::read(&bundle_path).unwrap();
    let error = source_store
        .export_home(&work.id, &bundle_path)
        .unwrap_err();
    assert!(matches!(error, StoreError::ExportTargetExists(path) if path == bundle_path));
    assert_eq!(fs::read(&bundle_path).unwrap(), bundle_before);
    assert!(matches!(
        source_store
            .export_home("home_missing", tmp.join("other.json"))
            .unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert!(!tmp.join("other.json").exists());

    // The bundle is self-describing and excludes credentials, unrelated files, and other Homes.
    let bundle_text = String::from_utf8(bundle_before.clone()).unwrap();
    assert!(!bundle_text.contains(SECRET_TOKEN));
    assert!(!bundle_text.contains(SECRET_ATTACHMENT));
    assert!(!bundle_text.contains("credentials.json"));
    assert!(!bundle_text.contains("only in home one"));
    let bundle_value: serde_json::Value = serde_json::from_slice(&bundle_before).unwrap();
    assert_eq!(bundle_value["format"], "fovea.home.bundle");
    assert_eq!(bundle_value["format_version"], 3);
    assert_eq!(bundle_value["checksum"]["algorithm"], "sha256");
    assert_eq!(bundle_value["payload"]["home"]["id"], work.id.as_str());
    let lines_json = bundle_value["payload"]["lines"].as_array().unwrap();
    assert_eq!(lines_json.len(), 3);
    let fork_json = lines_json
        .iter()
        .find(|line| line["id"] == idea_b.id.as_str())
        .unwrap();
    assert_eq!(fork_json["parent_line_id"], idea_a.id.as_str());
    assert_eq!(
        fork_json["selected_message_ids"],
        serde_json::json!([a1.id, a3.id])
    );
    let merges_json = bundle_value["payload"]["merges"].as_array().unwrap();
    assert_eq!(merges_json.len(), 1);
    assert_eq!(merges_json[0]["id"], merge.id.as_str());
    assert_eq!(merges_json[0]["source_line_id"], idea_b.id.as_str());
    assert_eq!(merges_json[0]["target_line_id"], idea_a.id.as_str());
    assert_eq!(merges_json[0]["summary"], merge.summary.as_str());
    assert_eq!(merges_json[0]["message_ids"], serde_json::json!([b1.id]));
    assert_eq!(merges_json[0]["created_at"], merge.created_at.as_str());

    // Export and import both leave the source data root byte-for-byte unchanged.
    assert_eq!(snapshot_tree(&source_root), source_snapshot);

    // Import into a fresh, independent data root.
    let target_root = tmp.join("target-data");
    let imported = Store::import_home(&target_root, &bundle_path).unwrap();
    assert_eq!(imported.home, work);
    assert_eq!(imported.default_home_id, work.id);
    assert!(imported.became_default);
    assert_eq!(snapshot_tree(&source_root), source_snapshot);
    assert_eq!(fs::read(&bundle_path).unwrap(), bundle_before);

    // The imported Home is the only Home (no extra auto-created empty Home) and is default.
    let target = Store::open(&target_root).unwrap();
    assert_eq!(target.list_homes(), vec![work.clone()]);
    assert_eq!(target.default_home().unwrap(), work);
    assert_eq!(target.get_home(&work.id).unwrap(), work);
    assert_eq!(
        target.list_lines(&work.id).unwrap(),
        vec![idea_a.clone(), idea_b.clone(), idea_c.clone()]
    );
    assert_eq!(target.get_line(&work.id, &idea_a.id).unwrap(), idea_a);
    assert_eq!(target.get_line(&work.id, &idea_b.id).unwrap(), idea_b);
    assert_eq!(
        target
            .get_line(&work.id, &idea_b.id)
            .unwrap()
            .parent_line_id
            .as_deref(),
        Some(idea_a.id.as_str())
    );
    assert_eq!(
        target
            .get_line(&work.id, &idea_b.id)
            .unwrap()
            .selected_message_ids,
        vec![a1.id.clone(), a3.id.clone()]
    );
    assert_eq!(
        target.list_messages(&work.id, &idea_a.id).unwrap(),
        vec![a1.clone(), a2.clone(), a3.clone()]
    );
    assert_eq!(
        target.list_messages(&work.id, &idea_b.id).unwrap(),
        vec![b1.clone()]
    );
    assert_eq!(
        target.list_messages(&work.id, &idea_c.id).unwrap(),
        vec![c1.clone()]
    );
    assert_eq!(
        target.list_merges(&work.id, None).unwrap(),
        vec![merge.clone()]
    );
    assert_eq!(
        target.list_merges(&work.id, Some(&idea_b.id)).unwrap(),
        vec![merge.clone()]
    );
    assert_eq!(
        target.list_merges(&work.id, Some(&idea_a.id)).unwrap(),
        vec![merge.clone()]
    );
    assert!(
        target
            .list_merges(&work.id, Some(&idea_c.id))
            .unwrap()
            .is_empty()
    );

    // Stable IDs and content were preserved exactly; the other Home was not carried over.
    assert_eq!(
        target.list_messages(&work.id, &idea_a.id).unwrap()[0].id,
        a1.id
    );
    assert_eq!(
        target.list_messages(&work.id, &idea_a.id).unwrap()[0].content,
        a1.content
    );
    assert!(matches!(
        target.list_lines(&home_one.id).unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert!(matches!(
        target.get_line(&work.id, &personal_line.id).unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        target
            .list_messages(&work.id, &personal_msg.line_id)
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));

    // Re-exporting the imported Home yields the same logical payload.
    let reexport_path = tmp.join("re-export.fovea.json");
    let reexported = target.export_home(&work.id, &reexport_path).unwrap();
    assert_eq!(reexported.lines, exported.lines);
    assert_eq!(reexported.messages, exported.messages);
    assert_eq!(reexported.merges, exported.merges);
    let reexport_value: serde_json::Value =
        serde_json::from_slice(&fs::read(&reexport_path).unwrap()).unwrap();
    assert_eq!(reexport_value["format"], bundle_value["format"]);
    assert_eq!(
        reexport_value["format_version"],
        bundle_value["format_version"]
    );
    assert_eq!(reexport_value["payload"], bundle_value["payload"]);

    // After import the forked line still receives its own messages without touching the parent.
    let b2 = target
        .add_message(
            &work.id,
            &idea_b.id,
            MessageRole::Assistant,
            "post-import fork reply",
        )
        .unwrap();
    assert_eq!(b2.seq, 2);
    assert_eq!(
        target.list_messages(&work.id, &idea_b.id).unwrap(),
        vec![b1.clone(), b2]
    );
    assert_eq!(
        target.list_messages(&work.id, &idea_a.id).unwrap(),
        vec![a1.clone(), a2.clone(), a3.clone()]
    );

    // Credentials and unrelated files were not copied; only catalog + home.db exist.
    assert!(!target.credentials_path(&work.id).unwrap().exists());
    let target_tree = snapshot_tree(&target_root);
    let mut target_paths: Vec<String> = target_tree.iter().map(|(path, _)| path.clone()).collect();
    target_paths.sort();
    let expected_paths = vec![
        "catalog.json".to_string(),
        format!("homes/{}/home.db", work.id),
    ];
    assert_eq!(target_paths, expected_paths);
    for (path, content) in &target_tree {
        let text = String::from_utf8_lossy(content);
        assert!(!text.contains(SECRET_TOKEN), "secret leaked into {path}");
        assert!(
            !text.contains(SECRET_ATTACHMENT),
            "attachment leaked into {path}"
        );
    }

    // The source still has both Homes, its original default, credentials, and content.
    assert!(credentials_path.is_file());
    assert_eq!(
        fs::read(&credentials_path).unwrap(),
        format!("{{\"token\":\"{SECRET_TOKEN}\"}}").into_bytes()
    );
    drop(target);
    let source_reopened = Store::open(&source_root).unwrap();
    assert_eq!(
        source_reopened.list_homes(),
        vec![home_one.clone(), work.clone()]
    );
    assert_eq!(source_reopened.default_home().unwrap(), home_one);
    assert_eq!(
        source_reopened.list_lines(&work.id).unwrap(),
        vec![idea_a.clone(), idea_b.clone(), idea_c.clone()]
    );
    assert_eq!(
        source_reopened.list_messages(&work.id, &idea_a.id).unwrap(),
        vec![a1, a2, a3]
    );
    assert_eq!(
        source_reopened.list_messages(&work.id, &idea_b.id).unwrap(),
        vec![b1]
    );
    assert_eq!(
        source_reopened
            .list_messages(&home_one.id, &personal_line.id)
            .unwrap(),
        vec![personal_msg]
    );
    let _ = source_store;
}

#[test]
fn import_into_initialized_target_adds_home_and_keeps_existing_default() {
    let tmp = TempDir::new("existing");
    let fixture = make_fixture(&tmp, "existing");

    let target_root = tmp.join("target-data");
    let target = Store::open(&target_root).unwrap();
    let local_home = target.default_home().unwrap();
    let local_line = target.create_line(&local_home.id, "Local line").unwrap();
    let local_message = target
        .add_message(
            &local_home.id,
            &local_line.id,
            MessageRole::User,
            "local message",
        )
        .unwrap();
    drop(target);

    let imported = Store::import_home(&target_root, &fixture.bundle_path).unwrap();
    assert_eq!(imported.home, fixture.home);
    assert!(!imported.became_default);
    assert_eq!(imported.default_home_id, local_home.id);

    let target = Store::open(&target_root).unwrap();
    assert_eq!(target.default_home().unwrap(), local_home);
    assert_eq!(
        target.list_homes(),
        vec![local_home.clone(), fixture.home.clone()]
    );
    assert_eq!(
        target.list_lines(&local_home.id).unwrap(),
        vec![local_line.clone()]
    );
    assert_eq!(
        target
            .list_messages(&local_home.id, &local_line.id)
            .unwrap(),
        vec![local_message]
    );
    // Fork fields and messages inside the imported Home are preserved.
    assert_eq!(
        target.list_lines(&fixture.home.id).unwrap(),
        vec![fixture.parent_line.clone(), fixture.forked_line.clone()]
    );
    assert_eq!(
        target
            .get_line(&fixture.home.id, &fixture.forked_line.id)
            .unwrap(),
        fixture.forked_line
    );
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.parent_line.id)
            .unwrap(),
        fixture.parent_messages
    );
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.forked_line.id)
            .unwrap(),
        fixture.fork_messages
    );
    assert_eq!(
        target.list_merges(&fixture.home.id, None).unwrap(),
        vec![fixture.merge.clone()]
    );

    // Imported data behaves like native data: fork again and keep receiving messages.
    let f3 = target
        .add_message(
            &fixture.home.id,
            &fixture.forked_line.id,
            MessageRole::User,
            "fork continues",
        )
        .unwrap();
    assert_eq!(f3.seq, 3);
    let grand = target
        .fork_line(
            &fixture.home.id,
            &fixture.forked_line.id,
            "Grand fork",
            std::slice::from_ref(&f3.id),
        )
        .unwrap();
    assert_eq!(
        grand.parent_line_id.as_deref(),
        Some(fixture.forked_line.id.as_str())
    );

    // The two Homes remain isolated from each other.
    assert!(matches!(
        target
            .get_line(&local_home.id, &fixture.forked_line.id)
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        target
            .get_line(&fixture.home.id, &local_line.id)
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    let _ = fixture.store;
}

#[test]
fn import_accepts_forked_line_listed_before_its_parent() {
    let tmp = TempDir::new("order");
    let fixture = make_fixture(&tmp, "order");
    let original = fs::read(&fixture.bundle_path).unwrap();
    let (value, mut payload) = TestPayload::parse(&original);
    // Put the child line before its parent in the bundle; relationships stay valid.
    payload.lines.reverse();
    assert_eq!(payload.lines[0].id, fixture.forked_line.id);
    let bundle_path = tmp.join("reversed.fovea.json");
    fs::write(&bundle_path, payload.seal(&value)).unwrap();

    let target_root = tmp.join("target-data");
    let imported = Store::import_home(&target_root, &bundle_path).unwrap();
    assert_eq!(imported.home, fixture.home);
    let target = Store::open(&target_root).unwrap();
    assert_eq!(
        target.list_lines(&fixture.home.id).unwrap(),
        vec![fixture.forked_line.clone(), fixture.parent_line.clone()]
    );
    assert_eq!(
        target
            .get_line(&fixture.home.id, &fixture.forked_line.id)
            .unwrap(),
        fixture.forked_line
    );
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.parent_line.id)
            .unwrap(),
        fixture.parent_messages
    );
    assert_eq!(
        target.list_merges(&fixture.home.id, None).unwrap(),
        vec![fixture.merge.clone()]
    );
    let _ = fixture.store;
}

#[test]
fn import_conflicts_never_overwrite_or_delete() {
    let tmp = TempDir::new("conflict");
    let fixture = make_fixture(&tmp, "conflict");
    let bundle_before = fs::read(&fixture.bundle_path).unwrap();

    // (a) Same Home ID already imported into this data root.
    let target_root = tmp.join("target-data");
    let imported = Store::import_home(&target_root, &fixture.bundle_path).unwrap();
    assert_eq!(imported.home, fixture.home);
    let target_before = snapshot_tree(&target_root);

    let error = Store::import_home(&target_root, &fixture.bundle_path).unwrap_err();
    assert!(matches!(error, StoreError::HomeConflict(_)), "{error:?}");
    assert_eq!(snapshot_tree(&target_root), target_before);
    assert_eq!(fs::read(&fixture.bundle_path).unwrap(), bundle_before);
    let target = Store::open(&target_root).unwrap();
    assert_eq!(target.list_homes(), vec![fixture.home.clone()]);
    assert_eq!(target.default_home().unwrap(), fixture.home);
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.forked_line.id)
            .unwrap(),
        fixture.fork_messages
    );

    // (b) Same Home ID but different content: still refused, existing data untouched.
    let (value, mut payload) = TestPayload::parse(&bundle_before);
    payload.messages[0].content = "OVERWRITE ATTEMPT".to_string();
    let conflicting_path = tmp.join("conflicting.fovea.json");
    fs::write(&conflicting_path, payload.seal(&value)).unwrap();
    let error = Store::import_home(&target_root, &conflicting_path).unwrap_err();
    assert!(matches!(error, StoreError::HomeConflict(_)), "{error:?}");
    assert_eq!(snapshot_tree(&target_root), target_before);
    drop(target);
    let target = Store::open(&target_root).unwrap();
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.parent_line.id)
            .unwrap(),
        fixture.parent_messages
    );

    // (c) Target Home directory exists even though the catalog does not list it.
    let orphan_root = tmp.join("orphan-data");
    let orphan_dir = orphan_root.join("homes").join(&fixture.home.id);
    fs::create_dir_all(&orphan_dir).unwrap();
    fs::write(orphan_dir.join("home.db"), b"pre-existing orphan bytes").unwrap();
    let orphan_before = snapshot_tree(&orphan_root);
    let error = Store::import_home(&orphan_root, &fixture.bundle_path).unwrap_err();
    assert!(matches!(error, StoreError::HomeConflict(_)), "{error:?}");
    assert_eq!(snapshot_tree(&orphan_root), orphan_before);
    assert!(!orphan_root.join("catalog.json").exists());

    // (d) Bundle file itself is untouched by successful and failed imports.
    assert_eq!(fs::read(&fixture.bundle_path).unwrap(), bundle_before);
    let _ = fixture.store;
}

#[test]
fn corrupt_and_incompatible_inputs_are_rejected_without_side_effects() {
    let tmp = TempDir::new("corrupt");
    let fixture = make_fixture(&tmp, "corrupt");
    let original_bytes = fs::read(&fixture.bundle_path).unwrap();
    let (value, payload) = TestPayload::parse(&original_bytes);
    assert_eq!(payload.lines.len(), 2);
    assert_eq!(payload.messages.len(), 5);
    assert_eq!(payload.merges.len(), 1);

    // Sanity: the mirror payload serializes to the same canonical bytes as the library,
    // so re-sealing an untouched payload keeps the original digest.
    let canonical = serde_json::to_vec(&payload).unwrap();
    assert_eq!(
        value["checksum"]["digest"].as_str().unwrap(),
        sha256_hex(&canonical)
    );
    let resealed = payload.seal(&value);
    let resealed_path = tmp.join("resealed.fovea.json");
    fs::write(&resealed_path, &resealed).unwrap();
    let ok_target = tmp.join("resealed-target");
    let summary = Store::import_home(&ok_target, &resealed_path).unwrap();
    assert_eq!(summary.home, fixture.home);

    // Raw envelope damage.
    reject_bundle(&tmp, "empty", b"", false);
    reject_bundle(&tmp, "garbage", b"this is not a fovea bundle", false);
    reject_bundle(
        &tmp,
        "truncated",
        &original_bytes[..original_bytes.len() / 2],
        false,
    );

    let mut changed = value.clone();
    changed["format"] = "other.bundle".into();
    reject_bundle(
        &tmp,
        "wrong-format",
        &serde_json::to_vec(&changed).unwrap(),
        true,
    );

    let mut changed = value.clone();
    changed["format_version"] = 4.into();
    changed["future_field"] = "from the future".into();
    reject_bundle(
        &tmp,
        "future-version",
        &serde_json::to_vec(&changed).unwrap(),
        true,
    );

    let mut changed = value.clone();
    changed.as_object_mut().unwrap().remove("format");
    reject_bundle(
        &tmp,
        "missing-format",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed.as_object_mut().unwrap().remove("format_version");
    reject_bundle(
        &tmp,
        "missing-version",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["messages"][0]["content"] = "tampered without checksum update".into();
    reject_bundle(
        &tmp,
        "checksum-mismatch",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["checksum"]["digest"] = "z".repeat(64).into();
    reject_bundle(
        &tmp,
        "bad-digest",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["checksum"]["algorithm"] = "md5".into();
    reject_bundle(
        &tmp,
        "bad-algorithm",
        &serde_json::to_vec(&changed).unwrap(),
        true,
    );

    let mut changed = value.clone();
    changed["extra_envelope_field"] = true.into();
    reject_bundle(
        &tmp,
        "extra-envelope-field",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["exported_at"] = "yesterday".into();
    reject_bundle(
        &tmp,
        "bad-exported-at",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["messages"][0]["role"] = "system".into();
    reject_bundle(
        &tmp,
        "unknown-role",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["home"]
        .as_object_mut()
        .unwrap()
        .remove("name");
    reject_bundle(
        &tmp,
        "missing-home-name",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["extra_payload_field"] = 1.into();
    reject_bundle(
        &tmp,
        "extra-payload-field",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["branches"] = serde_json::json!([]);
    reject_bundle(
        &tmp,
        "legacy-branches-field",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["merges"][0]["extra_merge_field"] = true.into();
    reject_bundle(
        &tmp,
        "extra-merge-field",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    let mut changed = value.clone();
    changed["payload"]["messages"][0]["seq"] = "one".into();
    reject_bundle(
        &tmp,
        "seq-wrong-type",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );

    // Semantically invalid payloads with valid checksums.
    let reject_sealed = |name: &str, payload: &TestPayload| {
        reject_bundle(&tmp, name, &payload.seal(&value), false);
    };

    let mut p = payload.clone();
    p.home.id = "../escape".into();
    reject_sealed("home-id-traversal", &p);
    assert!(!tmp.join("escape").exists());
    assert!(
        !tmp.join("reject-target-home-id-traversal")
            .join("escape")
            .exists()
    );

    let mut p = payload.clone();
    p.home.id = "home_not-a-uuid".into();
    reject_sealed("home-id-format", &p);

    let mut p = payload.clone();
    p.home.name = "  ".into();
    reject_sealed("home-name-blank", &p);

    let mut p = payload.clone();
    p.home.created_at = "2026-13-99".into();
    reject_sealed("home-bad-time", &p);

    let mut p = payload.clone();
    p.lines.push(p.lines[0].clone());
    reject_sealed("duplicate-line", &p);

    let mut p = payload.clone();
    p.lines[0].id = "line_bad".into();
    reject_sealed("line-id-format", &p);

    let mut p = payload.clone();
    p.lines[0].title = "".into();
    reject_sealed("line-title-blank", &p);

    let mut p = payload.clone();
    p.lines[0].created_at = "not a time".into();
    reject_sealed("line-bad-time", &p);

    let mut p = payload.clone();
    p.lines[1].parent_line_id = Some("line_00000000-0000-4000-8000-000000000000".into());
    reject_sealed("line-unknown-parent", &p);

    let mut p = payload.clone();
    p.lines[1].parent_line_id = Some("line_bad".into());
    reject_sealed("line-parent-bad-format", &p);

    let mut p = payload.clone();
    p.lines[0].parent_line_id = Some(p.lines[0].id.clone());
    reject_sealed("line-self-parent", &p);

    let mut p = payload.clone();
    // Fixture: lines[0] is the root, lines[1] has parent lines[0]; close the loop.
    p.lines[0].parent_line_id = Some(p.lines[1].id.clone());
    reject_sealed("line-parent-cycle", &p);

    let mut p = payload.clone();
    p.lines[0].selected_message_ids = vec![p.messages[0].id.clone()];
    reject_sealed("root-line-with-context", &p);

    let mut p = payload.clone();
    p.lines[1]
        .selected_message_ids
        .push("msg_00000000-0000-4000-8000-000000000000".into());
    reject_sealed("fork-unknown-selected-message", &p);

    let mut p = payload.clone();
    let duplicated = p.lines[1].selected_message_ids[0].clone();
    p.lines[1].selected_message_ids.push(duplicated);
    reject_sealed("fork-duplicate-selected-message", &p);

    let mut p = payload.clone();
    p.lines[1].selected_message_ids = vec!["msg_bad".into()];
    reject_sealed("fork-malformed-selected-message", &p);

    let mut p = payload.clone();
    // A message of the forked line itself is not part of the parent's context.
    p.lines[1].selected_message_ids = vec![fixture.fork_messages[0].id.clone()];
    reject_sealed("fork-selected-own-message", &p);

    // An unrelated line whose message is selected by the fork (not the parent line).
    let extra_line_id = "line_00000000-0000-4000-8000-000000000001".to_string();
    let extra_message_id = "msg_00000000-0000-4000-8000-000000000001".to_string();
    let stamp = payload.lines[0].created_at.clone();
    let mut with_extra_line = payload.clone();
    with_extra_line.lines.push(Line {
        id: extra_line_id.clone(),
        title: "Unrelated line".to_string(),
        parent_line_id: None,
        selected_message_ids: vec![],
        created_at: stamp.clone(),
    });
    with_extra_line.messages.push(Message {
        id: extra_message_id.clone(),
        line_id: extra_line_id,
        seq: 1,
        role: MessageRole::User,
        content: "message on unrelated line".to_string(),
        created_at: stamp,
    });
    let mut p = with_extra_line.clone();
    p.lines[1].selected_message_ids = vec![extra_message_id];
    reject_sealed("fork-selected-non-parent-message", &p);

    let mut p = payload.clone();
    p.messages.push(p.messages[0].clone());
    reject_sealed("duplicate-message", &p);

    let mut p = payload.clone();
    p.messages[0].line_id = "line_00000000-0000-4000-8000-000000000000".into();
    reject_sealed("message-unknown-line", &p);

    let mut p = payload.clone();
    p.messages[0].seq = 0;
    reject_sealed("message-seq-zero", &p);

    let mut p = payload.clone();
    // Parent line messages are seq 1, 2, 3; make the last one 5 to leave a gap.
    p.messages[2].seq = 5;
    reject_sealed("message-seq-gap", &p);

    let mut p = payload.clone();
    p.messages[0].content = " \n\t ".into();
    reject_sealed("message-content-blank", &p);

    let mut p = payload.clone();
    p.messages[0].created_at = "not a time".into();
    reject_sealed("message-bad-time", &p);

    // Invalid merge records (fixture merge: forked line -> parent line with fork messages).
    let mut p = payload.clone();
    p.merges[0].id = "merge_bad".into();
    reject_sealed("merge-id-format", &p);

    let mut p = payload.clone();
    p.merges.push(p.merges[0].clone());
    reject_sealed("duplicate-merge", &p);

    let mut p = payload.clone();
    p.merges[0].source_line_id = "line_bad".into();
    reject_sealed("merge-source-bad-format", &p);

    let mut p = payload.clone();
    p.merges[0].target_line_id = "line_bad".into();
    reject_sealed("merge-target-bad-format", &p);

    let mut p = payload.clone();
    p.merges[0].source_line_id = "line_00000000-0000-4000-8000-000000000000".into();
    reject_sealed("merge-unknown-source-line", &p);

    let mut p = payload.clone();
    p.merges[0].target_line_id = "line_00000000-0000-4000-8000-000000000000".into();
    reject_sealed("merge-unknown-target-line", &p);

    let mut p = payload.clone();
    p.merges[0].target_line_id = p.merges[0].source_line_id.clone();
    reject_sealed("merge-self", &p);

    let mut p = payload.clone();
    p.merges[0].summary = "".into();
    reject_sealed("merge-summary-empty", &p);

    let mut p = payload.clone();
    p.merges[0].summary = " \n\t ".into();
    reject_sealed("merge-summary-blank", &p);

    let mut p = payload.clone();
    p.merges[0].summary = "x".repeat(2001);
    reject_sealed("merge-summary-too-long", &p);

    let mut p = payload.clone();
    p.merges[0].created_at = "not a time".into();
    reject_sealed("merge-bad-time", &p);

    let mut p = payload.clone();
    p.merges[0].message_ids = vec![p.messages[0].id.clone(), p.messages[0].id.clone()];
    reject_sealed("merge-duplicate-message", &p);

    let mut p = payload.clone();
    p.merges[0].message_ids = vec!["msg_bad".into()];
    reject_sealed("merge-malformed-message", &p);

    let mut p = payload.clone();
    p.merges[0].message_ids = vec!["msg_00000000-0000-4000-8000-000000000000".into()];
    reject_sealed("merge-unknown-message", &p);

    let mut p = payload.clone();
    p.merges[0].message_ids = vec![fixture.parent_messages[0].id.clone()];
    reject_sealed("merge-message-not-on-source-line", &p);

    // The mutated bundles never created any data roots beyond the valid resealed import.
    let leftovers: Vec<String> = fs::read_dir(tmp.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("reject-target-"))
        .collect();
    assert!(leftovers.is_empty(), "unexpected targets: {leftovers:?}");
    let _ = fixture.store;
}

#[test]
fn legacy_v1_bundles_import_without_merges() {
    let tmp = TempDir::new("legacy-v1");
    let fixture = make_fixture(&tmp, "legacy-v1");
    let original = fs::read(&fixture.bundle_path).unwrap();
    let (value, payload) = TestPayload::parse(&original);

    #[derive(Serialize)]
    struct LegacyPayloadV1<'a> {
        home: &'a Home,
        lines: &'a [Line],
        messages: &'a [Message],
    }
    let legacy_payload = LegacyPayloadV1 {
        home: &payload.home,
        lines: &payload.lines,
        messages: &payload.messages,
    };
    let canonical = serde_json::to_vec(&legacy_payload).unwrap();
    let mut legacy = value.clone();
    legacy["format_version"] = 1.into();
    legacy["payload"] = serde_json::to_value(&legacy_payload).unwrap();
    legacy["checksum"] = serde_json::json!({
        "algorithm": "sha256",
        "digest": sha256_hex(&canonical),
    });
    assert!(legacy["payload"].get("merges").is_none());
    let legacy_path = tmp.join("legacy-v1.fovea.json");
    fs::write(&legacy_path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();

    let target_root = tmp.join("legacy-v1-target");
    let imported = Store::import_home(&target_root, &legacy_path).unwrap();
    assert_eq!(imported.home, fixture.home);
    let target = Store::open(&target_root).unwrap();
    assert_eq!(
        target.list_lines(&fixture.home.id).unwrap(),
        vec![fixture.parent_line.clone(), fixture.forked_line.clone()]
    );
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.parent_line.id)
            .unwrap(),
        fixture.parent_messages
    );
    assert_eq!(
        target
            .list_messages(&fixture.home.id, &fixture.forked_line.id)
            .unwrap(),
        fixture.fork_messages
    );
    assert!(
        target
            .list_merges(&fixture.home.id, None)
            .unwrap()
            .is_empty()
    );

    // Re-exporting upgrades the Home to the current format version.
    let exported_path = tmp.join("legacy-v1-reexport.fovea.json");
    let exported = target
        .export_home(&fixture.home.id, &exported_path)
        .unwrap();
    assert_eq!(exported.merges, 0);
    let exported_value: serde_json::Value =
        serde_json::from_slice(&fs::read(&exported_path).unwrap()).unwrap();
    assert_eq!(exported_value["format_version"], 3);
    assert_eq!(exported_value["payload"]["merges"], serde_json::json!([]));

    // A version 1 envelope cannot smuggle merge data through an unknown payload field.
    let mut changed = legacy;
    changed["payload"]["merges"] = serde_json::to_value(&payload.merges).unwrap();
    reject_bundle(
        &tmp,
        "v1-with-merges",
        &serde_json::to_vec(&changed).unwrap(),
        false,
    );
    let _ = fixture.store;
}
