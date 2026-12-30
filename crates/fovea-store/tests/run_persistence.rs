mod common;

use common::TempDir;
use fovea_store::{MessageRole, RunStatus, Store, StoreError};
use rusqlite::Connection;

fn home_db(store: &Store, home_id: &str) -> Connection {
    Connection::open(store.home_dir(home_id).unwrap().join("home.db")).unwrap()
}

#[test]
fn begin_run_persists_user_message_and_run_atomically() {
    let tmp = TempDir::new("begin-run");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Atomic").unwrap();

    let (message, run) = store
        .begin_run(
            &home.id,
            "run-1",
            &line.id,
            "agent-1",
            Some("model-a"),
            "ask",
            "hello",
        )
        .unwrap();
    assert_eq!(message.role, MessageRole::User);
    assert_eq!(message.seq, 1);
    assert_eq!(message.content, "hello");
    assert_eq!(run.id, "run-1");
    assert_eq!(run.user_message_id, message.id);
    assert_eq!(run.status, RunStatus::Running);
    assert_eq!(run.model.as_deref(), Some("model-a"));
    assert_eq!(
        store.list_messages(&home.id, &line.id).unwrap(),
        vec![message]
    );
    assert_eq!(store.list_runs(&home.id, &line.id).unwrap(), vec![run]);

    // A duplicate run id is rejected before writing: no orphan user message.
    let duplicate = store.begin_run(
        &home.id, "run-1", &line.id, "agent-1", None, "ask", "second",
    );
    assert!(matches!(duplicate, Err(StoreError::InvalidInput(_))));
    let messages = store.list_messages(&home.id, &line.id).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "hello");
    assert_eq!(store.list_runs(&home.id, &line.id).unwrap().len(), 1);
}

#[test]
fn discard_run_removes_an_unstarted_run_and_its_user_message() {
    let tmp = TempDir::new("discard-run");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Discard").unwrap();
    store
        .add_message(&home.id, &line.id, MessageRole::User, "kept")
        .unwrap();
    store
        .begin_run(
            &home.id, "run-1", &line.id, "agent-1", None, "ask", "rejected",
        )
        .unwrap();
    store
        .append_run_output(&home.id, "run-1", "partial", None, None)
        .unwrap();

    assert!(store.discard_run(&home.id, "run-1").unwrap());
    let messages = store.list_messages(&home.id, &line.id).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "kept");
    assert!(store.list_runs(&home.id, &line.id).unwrap().is_empty());
    let conn = home_db(&store, &home.id);
    let chunks: i64 = conn
        .query_row("SELECT COUNT(*) FROM run_chunks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(chunks, 0);
    assert!(!store.discard_run(&home.id, "run-1").unwrap());
}

#[test]
fn finish_run_commits_assistant_message_and_terminal_state_together() {
    let tmp = TempDir::new("finish-run");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Finish").unwrap();
    store
        .begin_run(&home.id, "run-1", &line.id, "agent-1", None, "ask", "hi")
        .unwrap();
    store
        .append_run_output(&home.id, "run-1", "hel", None, None)
        .unwrap();
    store.checkpoint_run(&home.id, "run-1").unwrap();
    store
        .append_run_output(&home.id, "run-1", "lo", None, None)
        .unwrap();

    let tools = r#"[{"callId":"c1","title":"Build","status":"completed"}]"#;
    let plan = r#"[{"content":"Build","status":"completed"}]"#;
    let assistant = store
        .finish_run(
            &home.id,
            "run-1",
            RunStatus::Completed,
            None,
            "hello",
            tools,
            Some(plan),
            Some("hello"),
        )
        .unwrap()
        .expect("assistant message is created atomically");
    assert_eq!(assistant.role, MessageRole::Assistant);
    assert_eq!(assistant.seq, 2);
    assert_eq!(assistant.content, "hello");

    let messages = store.list_messages(&home.id, &line.id).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1], assistant);
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, RunStatus::Completed);
    assert_eq!(
        runs[0].assistant_message_id.as_deref(),
        Some(assistant.id.as_str())
    );
    assert_eq!(runs[0].text, "hello");
    assert_eq!(runs[0].tools, tools);
    assert_eq!(runs[0].plan.as_deref(), Some(plan));
    let conn = home_db(&store, &home.id);
    let chunks: i64 = conn
        .query_row("SELECT COUNT(*) FROM run_chunks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(chunks, 0, "terminal snapshot must drop buffered chunks");

    // Invalid payloads are rejected before anything is written, and a running
    // status is not a valid terminal settle.
    store
        .begin_run(&home.id, "run-2", &line.id, "agent-1", None, "ask", "again")
        .unwrap();
    assert!(matches!(
        store.finish_run(
            &home.id,
            "run-2",
            RunStatus::Completed,
            None,
            "x",
            "not-json",
            None,
            Some("x"),
        ),
        Err(StoreError::InvalidInput(_))
    ));
    assert!(matches!(
        store.finish_run(
            &home.id,
            "run-2",
            RunStatus::Running,
            None,
            "x",
            "[]",
            None,
            Some("x"),
        ),
        Err(StoreError::InvalidInput(_))
    ));
    let messages = store.list_messages(&home.id, &line.id).unwrap();
    assert_eq!(
        messages.len(),
        3,
        "failed settle must not append an assistant message"
    );
    assert_eq!(messages[2].role, MessageRole::User);
    assert_eq!(messages[2].content, "again");
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    let pending = runs.iter().find(|run| run.id == "run-2").unwrap();
    assert_eq!(pending.status, RunStatus::Running);
    assert_eq!(pending.assistant_message_id, None);
}

#[test]
fn streaming_chunks_append_incrementally_and_fold_on_checkpoint() {
    let tmp = TempDir::new("chunks");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Stream").unwrap();
    store
        .begin_run(&home.id, "run-1", &line.id, "agent-1", None, "ask", "go")
        .unwrap();

    store
        .append_run_output(&home.id, "run-1", "abc", None, None)
        .unwrap();
    // Chunks are buffered outside the snapshot row; reads overlay them.
    let conn = home_db(&store, &home.id);
    let snapshot_text: String = conn
        .query_row("SELECT text FROM runs WHERE id = 'run-1'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(snapshot_text, "", "append must not rewrite the runs row");
    let chunks: i64 = conn
        .query_row("SELECT COUNT(*) FROM run_chunks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(chunks, 1);
    drop(conn);
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs[0].text, "abc");

    let tools = r#"[{"callId":"c1","status":"running"}]"#;
    let plan = r#"[{"content":"Step","status":"in_progress"}]"#;
    store
        .append_run_output(&home.id, "run-1", "def", Some(tools), Some(plan))
        .unwrap();
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs[0].text, "abcdef");
    assert_eq!(runs[0].tools, tools);
    assert_eq!(runs[0].plan.as_deref(), Some(plan));

    store.checkpoint_run(&home.id, "run-1").unwrap();
    let conn = home_db(&store, &home.id);
    let (text, stored_tools, stored_plan): (String, String, Option<String>) = conn
        .query_row(
            "SELECT text, tools, plan FROM runs WHERE id = 'run-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(text, "abcdef");
    assert_eq!(stored_tools, tools);
    assert_eq!(stored_plan.as_deref(), Some(plan));
    let chunks: i64 = conn
        .query_row("SELECT COUNT(*) FROM run_chunks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(chunks, 0);
    drop(conn);

    // A null plan chunk clears a previously stored plan on fold.
    store
        .append_run_output(&home.id, "run-1", "ghi", Some("[]"), Some("null"))
        .unwrap();
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs[0].text, "abcdefghi");
    assert_eq!(runs[0].tools, "[]");
    assert_eq!(runs[0].plan, None);
    assert!(matches!(
        store.append_run_output(&home.id, "missing", "x", None, None),
        Err(StoreError::RunNotFound(_))
    ));
    assert!(matches!(
        store.append_run_output(&home.id, "run-1", "x", Some("{}"), None),
        Err(StoreError::InvalidInput(_))
    ));
    assert!(matches!(
        store.append_run_output(&home.id, "run-1", "x", None, Some("{}")),
        Err(StoreError::InvalidInput(_))
    ));
}

#[test]
fn reopening_folds_pending_chunks_and_interrupts_running_run() {
    let tmp = TempDir::new("recover");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Recover").unwrap();
    store
        .begin_run(&home.id, "run-1", &line.id, "agent-1", None, "ask", "go")
        .unwrap();
    store
        .append_run_output(&home.id, "run-1", "partial", None, None)
        .unwrap();
    let db_path = store.home_dir(&home.id).unwrap().join("home.db");
    drop(store);

    let conn = Connection::open(&db_path).unwrap();
    let before: String = conn
        .query_row("SELECT text FROM runs WHERE id = 'run-1'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(before, "");
    drop(conn);

    let store = Store::open(&data).unwrap();
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, RunStatus::Interrupted);
    assert_eq!(runs[0].text, "partial");
    assert!(
        runs[0]
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("daemon restarted")
    );
    let conn = Connection::open(&db_path).unwrap();
    let chunks: i64 = conn
        .query_row("SELECT COUNT(*) FROM run_chunks", [], |row| row.get(0))
        .unwrap();
    assert_eq!(chunks, 0);

    // Export materializes buffered text even before a checkpoint.
    store
        .begin_run(&home.id, "run-2", &line.id, "agent-1", None, "ask", "more")
        .unwrap();
    store
        .append_run_output(&home.id, "run-2", "live", None, None)
        .unwrap();
    let bundle = tmp.join("home.fovea.json");
    store.export_home(&home.id, &bundle).unwrap();
    let restored_root = tmp.join("restored");
    let imported = Store::import_home(&restored_root, &bundle).unwrap();
    let restored = Store::open(&restored_root).unwrap();
    let imported_runs = restored.list_runs(&imported.home.id, &line.id).unwrap();
    let exported = imported_runs
        .iter()
        .find(|run| run.id == "run-2")
        .expect("buffered run is exported");
    assert_eq!(exported.text, "live");
}
