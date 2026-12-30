mod common;

use common::TempDir;
use fovea_store::{MergeRecord, MessageRole, Store, StoreError};
use rusqlite::Connection;

fn seed_two_lines(store: &Store, home_id: &str) -> (String, String, String, String) {
    let source = store.create_line(home_id, "Source").unwrap();
    let target = store.create_line(home_id, "Target").unwrap();
    let source_msg = store
        .add_message(home_id, &source.id, MessageRole::User, "source conclusion")
        .unwrap();
    let target_msg = store
        .add_message(home_id, &target.id, MessageRole::User, "target message")
        .unwrap();
    (source.id, target.id, source_msg.id, target_msg.id)
}

#[test]
fn merge_line_records_independent_manual_merges_without_mutating_source() {
    let tmp = TempDir::new("merge-basic");
    let data = tmp.join("data");
    let mut store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let other_home = store.create_home("Other").unwrap();

    let parent = store.create_line(&home.id, "Parent").unwrap();
    let p1 = store
        .add_message(&home.id, &parent.id, MessageRole::User, "parent question")
        .unwrap();
    let child = store
        .fork_line(&home.id, &parent.id, "Child", std::slice::from_ref(&p1.id))
        .unwrap();
    let c1 = store
        .add_message(&home.id, &child.id, MessageRole::Assistant, "child finding")
        .unwrap();
    let c2 = store
        .add_message(&home.id, &child.id, MessageRole::User, "child follow-up")
        .unwrap();

    let lines_before = store.list_lines(&home.id).unwrap();
    let parent_messages_before = store.list_messages(&home.id, &parent.id).unwrap();
    let child_messages_before = store.list_messages(&home.id, &child.id).unwrap();

    let selected = vec![c2.id.clone(), c1.id.clone()];
    let first = store
        .merge_line(&home.id, &child.id, &parent.id, "采纳子分支结论", &selected)
        .unwrap();
    assert!(first.id.starts_with("merge_"));
    assert_eq!(first.source_line_id, child.id);
    assert_eq!(first.target_line_id, parent.id);
    assert_eq!(first.summary, "采纳子分支结论");
    assert_eq!(first.message_ids, selected);
    assert!(first.created_at.ends_with('Z'));

    // Repeating the same merge creates a new independent record.
    let second = store
        .merge_line(&home.id, &child.id, &parent.id, "采纳子分支结论", &selected)
        .unwrap();
    assert_ne!(second.id, first.id);
    assert_eq!(second.message_ids, selected);

    // Empty message selection is allowed; merge direction is otherwise unrestricted.
    let third = store
        .merge_line(&home.id, &child.id, &parent.id, "仅记录摘要", &[])
        .unwrap();
    assert!(third.message_ids.is_empty());
    let reverse = store
        .merge_line(
            &home.id,
            &parent.id,
            &child.id,
            "父线也可合入子线",
            std::slice::from_ref(&p1.id),
        )
        .unwrap();
    assert_ne!(reverse.id, first.id);

    // Source, target, and all messages are untouched by merge records.
    assert_eq!(store.list_lines(&home.id).unwrap(), lines_before);
    assert_eq!(
        store.list_messages(&home.id, &parent.id).unwrap(),
        parent_messages_before
    );
    assert_eq!(
        store.list_messages(&home.id, &child.id).unwrap(),
        child_messages_before
    );

    let expected = vec![
        first.clone(),
        second.clone(),
        third.clone(),
        reverse.clone(),
    ];
    assert_eq!(store.list_merges(&home.id, None).unwrap(), expected);
    assert_eq!(
        store.list_merges(&home.id, Some(&child.id)).unwrap(),
        expected
    );
    assert_eq!(
        store.list_merges(&home.id, Some(&parent.id)).unwrap(),
        expected
    );
    let unused = store.create_line(&home.id, "Unused").unwrap();
    assert!(
        store
            .list_merges(&home.id, Some(&unused.id))
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .list_merges(&home.id, Some("line_missing"))
            .unwrap()
            .is_empty()
    );

    // Homes are isolated.
    assert!(store.list_merges(&other_home.id, None).unwrap().is_empty());
    assert!(
        store
            .list_merges(&other_home.id, Some(&child.id))
            .unwrap()
            .is_empty()
    );

    // Records are serde round-trippable with snake_case wire fields.
    let json = serde_json::to_value(&first).unwrap();
    assert_eq!(json["source_line_id"], child.id.as_str());
    assert_eq!(json["target_line_id"], parent.id.as_str());
    assert_eq!(json["message_ids"], serde_json::json!(selected));
    assert_eq!(serde_json::from_value::<MergeRecord>(json).unwrap(), first);

    drop(store);
    let reopened = Store::open(&data).unwrap();
    assert_eq!(reopened.list_merges(&home.id, None).unwrap(), expected);
    assert_eq!(
        reopened.list_messages(&home.id, &parent.id).unwrap(),
        parent_messages_before
    );
}

#[test]
fn merge_line_rejects_invalid_conflicting_and_cross_home_inputs() {
    let tmp = TempDir::new("merge-invalid");
    let data = tmp.join("data");
    let mut store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let other_home = store.create_home("Other").unwrap();

    let source = store.create_line(&home.id, "Source").unwrap();
    let target = store.create_line(&home.id, "Target").unwrap();
    let third = store.create_line(&home.id, "Third").unwrap();
    let sm = store
        .add_message(&home.id, &source.id, MessageRole::User, "source message")
        .unwrap();
    let tm = store
        .add_message(&home.id, &target.id, MessageRole::User, "target message")
        .unwrap();
    let third_msg = store
        .add_message(&home.id, &third.id, MessageRole::User, "third message")
        .unwrap();

    let other_line = store.create_line(&other_home.id, "Other line").unwrap();
    let other_msg = store
        .add_message(&other_home.id, &other_line.id, MessageRole::User, "other")
        .unwrap();

    let source_messages_before = store.list_messages(&home.id, &source.id).unwrap();
    let target_messages_before = store.list_messages(&home.id, &target.id).unwrap();

    // Summary validation.
    for blank in ["", "   \t\n"] {
        assert!(matches!(
            store
                .merge_line(&home.id, &source.id, &target.id, blank, &[])
                .unwrap_err(),
            StoreError::InvalidInput(_)
        ));
    }
    assert!(matches!(
        store
            .merge_line(&home.id, &source.id, &target.id, &"x".repeat(2001), &[])
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    // The exact upper bound is accepted.
    assert!(
        store
            .merge_line(&home.id, &source.id, &target.id, &"x".repeat(2000), &[])
            .is_ok()
    );

    // Missing lines and Homes.
    let missing_line = "line_00000000-0000-4000-8000-000000000000";
    assert!(matches!(
        store
            .merge_line(&home.id, missing_line, &target.id, "m", &[])
            .unwrap_err(),
        StoreError::LineNotFound(id) if id == missing_line
    ));
    assert!(matches!(
        store
            .merge_line(&home.id, &source.id, missing_line, "m", &[])
            .unwrap_err(),
        StoreError::LineNotFound(id) if id == missing_line
    ));
    assert!(matches!(
        store
            .merge_line("home_missing", &source.id, &target.id, "m", &[])
            .unwrap_err(),
        StoreError::HomeNotFound(_)
    ));

    // Self-merges and cross-Home lines are rejected.
    assert!(matches!(
        store
            .merge_line(&home.id, &source.id, &source.id, "m", &[])
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .merge_line(&home.id, &other_line.id, &target.id, "m", &[])
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store
            .merge_line(&home.id, &source.id, &other_line.id, "m", &[])
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store
            .merge_line(&other_home.id, &other_line.id, &source.id, "m", &[])
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));

    // Message selection validation.
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                &[sm.id.clone(), sm.id.clone()]
            )
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                &["msg_not-a-uuid".to_string()]
            )
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    let unknown_msg = "msg_00000000-0000-4000-8000-000000000000".to_string();
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                std::slice::from_ref(&unknown_msg)
            )
            .unwrap_err(),
        StoreError::MessageNotFound(id) if id == unknown_msg
    ));
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                std::slice::from_ref(&tm.id)
            )
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                std::slice::from_ref(&third_msg.id)
            )
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    // A mixed selection fails atomically: the valid ID must not create a record either.
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                &[sm.id.clone(), tm.id.clone()]
            )
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .merge_line(
                &home.id,
                &source.id,
                &target.id,
                "m",
                std::slice::from_ref(&other_msg.id)
            )
            .unwrap_err(),
        StoreError::MessageNotFound(_)
    ));

    // Only the one valid boundary merge exists; failed attempts rolled back cleanly.
    assert_eq!(store.list_merges(&home.id, None).unwrap().len(), 1);
    assert!(store.list_merges(&other_home.id, None).unwrap().is_empty());
    assert_eq!(
        store.list_messages(&home.id, &source.id).unwrap(),
        source_messages_before
    );
    assert_eq!(
        store.list_messages(&home.id, &target.id).unwrap(),
        target_messages_before
    );
}

#[test]
fn schema_version_1_migrates_to_2_preserving_existing_data() {
    let tmp = TempDir::new("merge-migrate-v1");
    let data = tmp.join("data");
    let mut store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let work = store.create_home("Work").unwrap();
    let line = store.create_line(&home.id, "Idea").unwrap();
    let m1 = store
        .add_message(&home.id, &line.id, MessageRole::User, "first")
        .unwrap();
    let m2 = store
        .add_message(&home.id, &line.id, MessageRole::Assistant, "second")
        .unwrap();
    let fork = store
        .fork_line(&home.id, &line.id, "Fork", std::slice::from_ref(&m1.id))
        .unwrap();
    let f1 = store
        .add_message(&home.id, &fork.id, MessageRole::User, "fork message")
        .unwrap();

    let db_path = store.home_dir(&home.id).unwrap().join("home.db");
    let work_db_path = store.home_dir(&work.id).unwrap().join("home.db");
    drop(store);

    // Fresh databases are created directly at the latest schema version.
    for path in [&db_path, &work_db_path] {
        let conn = Connection::open(path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 5);
    }

    // Downgrade the default Home to the exact version 1 schema state.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("DROP TABLE merges; PRAGMA user_version = 1;")
            .unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 1);
        let has_merges: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'merges'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(has_merges, 0);
    }

    // Opening the store migrates version 1 through version 2 to the latest schema.
    let store = Store::open(&data).unwrap();
    {
        let conn = Connection::open(&db_path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 5);

        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'merges' ORDER BY name")
            .unwrap();
        let indexes: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .filter(|name: &String| !name.starts_with("sqlite_autoindex_"))
            .collect();
        assert_eq!(indexes, vec!["idx_merges_source", "idx_merges_target"]);

        let mut stmt = conn.prepare("PRAGMA foreign_key_list(merges)").unwrap();
        let mut foreign_tables = Vec::new();
        let mut foreign_columns = Vec::new();
        let mut rows = stmt.query([]).unwrap();
        while let Some(row) = rows.next().unwrap() {
            foreign_tables.push(row.get::<_, String>(2).unwrap());
            foreign_columns.push(row.get::<_, String>(3).unwrap());
        }
        foreign_tables.sort();
        foreign_columns.sort();
        assert_eq!(foreign_tables, vec!["lines", "lines"]);
        assert_eq!(foreign_columns, vec!["source_line_id", "target_line_id"]);
    }

    // Existing data is intact after migration.
    assert_eq!(store.list_homes(), vec![home.clone(), work.clone()]);
    assert_eq!(
        store.list_lines(&home.id).unwrap(),
        vec![line.clone(), fork.clone()]
    );
    assert_eq!(
        store.list_messages(&home.id, &line.id).unwrap(),
        vec![m1.clone(), m2.clone()]
    );
    assert_eq!(
        store.list_messages(&home.id, &fork.id).unwrap(),
        vec![f1.clone()]
    );
    assert!(store.list_merges(&home.id, None).unwrap().is_empty());

    // Merge records work on the migrated database and survive restarts.
    let merge = store
        .merge_line(
            &home.id,
            &fork.id,
            &line.id,
            "迁移后合流",
            std::slice::from_ref(&f1.id),
        )
        .unwrap();
    assert_eq!(
        store.list_merges(&home.id, None).unwrap(),
        vec![merge.clone()]
    );
    drop(store);

    let reopened = Store::open(&data).unwrap();
    assert_eq!(reopened.list_merges(&home.id, None).unwrap(), vec![merge]);
    assert_eq!(
        reopened.list_messages(&home.id, &line.id).unwrap(),
        vec![m1, m2]
    );
    let conn = Connection::open(&db_path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 5);
}

#[test]
fn unsupported_future_schema_version_is_rejected_without_modification() {
    let tmp = TempDir::new("merge-schema-future");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Idea").unwrap();
    store
        .add_message(&home.id, &line.id, MessageRole::User, "keep me")
        .unwrap();
    let db_path = store.home_dir(&home.id).unwrap().join("home.db");
    drop(store);

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA user_version = 6;").unwrap();
    }
    let error = Store::open(&data).unwrap_err();
    assert!(matches!(error, StoreError::CorruptHome { .. }), "{error:?}");
    let conn = Connection::open(&db_path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 6);
    let messages: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .unwrap();
    assert_eq!(messages, 1);
}

#[test]
fn export_validates_merge_records_and_leaves_no_partial_file() {
    let tmp = TempDir::new("merge-export-validate");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let (source_id, target_id, source_msg_id, target_msg_id) = seed_two_lines(&store, &home.id);
    let merge = store
        .merge_line(
            &home.id,
            &source_id,
            &target_id,
            "valid merge",
            std::slice::from_ref(&source_msg_id),
        )
        .unwrap();
    let db_path = store.home_dir(&home.id).unwrap().join("home.db");

    // Corrupt the stored selection so it no longer belongs to the source line.
    {
        let conn = Connection::open(&db_path).unwrap();
        let bad_ids = serde_json::to_string(&vec![target_msg_id]).unwrap();
        conn.execute(
            "UPDATE merges SET message_ids = ?1 WHERE id = ?2",
            rusqlite::params![bad_ids, merge.id],
        )
        .unwrap();
    }
    let out_path = tmp.join("should-not-exist.fovea.json");
    let error = store.export_home(&home.id, &out_path).unwrap_err();
    assert!(matches!(error, StoreError::CorruptHome { .. }), "{error:?}");
    assert!(!out_path.exists());

    // Malformed stored JSON is also rejected during export.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE merges SET message_ids = 'not-json' WHERE id = ?1",
            rusqlite::params![merge.id],
        )
        .unwrap();
    }
    let error = store.export_home(&home.id, &out_path).unwrap_err();
    assert!(matches!(error, StoreError::CorruptHome { .. }), "{error:?}");
    assert!(!out_path.exists());
}
