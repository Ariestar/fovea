mod common;

use std::fs;

use common::{TempDir, entry_names};
use fovea_store::{Line, MessageRole, Store, StoreError};

#[test]
fn first_start_creates_one_default_home_and_persists() {
    let tmp = TempDir::new("first-start");
    let data = tmp.join("data");

    let store = Store::open(&data).unwrap();
    assert_eq!(store.data_root(), data.as_path());

    let homes = store.list_homes();
    assert_eq!(homes.len(), 1);
    let home = store.default_home().unwrap();
    assert_eq!(homes[0], home);
    assert!(home.id.starts_with("home_"));
    assert_eq!(home.name, "Home");
    assert!(home.created_at.ends_with('Z'));
    assert!(data.join("catalog.json").is_file());
    assert!(data.join("homes").join(&home.id).join("home.db").is_file());
    assert_eq!(
        store.home_dir(&home.id).unwrap(),
        data.join("homes").join(&home.id)
    );
    assert!(
        store
            .credentials_path(&home.id)
            .unwrap()
            .ends_with(data.join("homes").join(&home.id).join("credentials.json"))
    );
    assert!(store.list_lines(&home.id).unwrap().is_empty());

    drop(store);

    // Reopening must not create another Home or change the default.
    let reopened = Store::open(&data).unwrap();
    assert_eq!(reopened.list_homes(), homes);
    assert_eq!(reopened.default_home().unwrap(), home);

    let catalog: serde_json::Value =
        serde_json::from_slice(&fs::read(data.join("catalog.json")).unwrap()).unwrap();
    assert_eq!(catalog["version"], 1);
    assert_eq!(catalog["default_home_id"], home.id.as_str());
    assert_eq!(catalog["homes"].as_array().unwrap().len(), 1);
}

#[test]
fn multiple_homes_can_be_listed_and_switched_with_restart_persistence() {
    let tmp = TempDir::new("homes");
    let data = tmp.join("data");

    let mut store = Store::open(&data).unwrap();
    let first = store.default_home().unwrap();
    let work = store.create_home("Work").unwrap();
    let research = store.create_home("研究 计划").unwrap();

    assert_eq!(
        store.list_homes(),
        vec![first.clone(), work.clone(), research.clone()]
    );
    assert_eq!(store.default_home().unwrap(), first);

    let switched = store.set_default_home(&work.id).unwrap();
    assert_eq!(switched, work);
    assert_eq!(store.default_home().unwrap(), work);
    // Setting the same default again is a harmless no-op.
    store.set_default_home(&work.id).unwrap();
    drop(store);

    let mut reopened = Store::open(&data).unwrap();
    assert_eq!(reopened.list_homes(), vec![work.clone()]);
    assert_eq!(reopened.default_home().unwrap(), work);
    assert!(matches!(
        reopened.get_home(&research.id),
        Err(StoreError::HomeNotFound(_))
    ));

    let error = reopened.set_default_home("home_missing").unwrap_err();
    assert!(matches!(error, StoreError::HomeNotFound(id) if id == "home_missing"));
    assert_eq!(reopened.default_home().unwrap(), work);
}

#[test]
fn invalid_home_inputs_are_rejected() {
    let tmp = TempDir::new("home-inputs");
    let data = tmp.join("data");
    let mut store = Store::open(&data).unwrap();

    assert!(matches!(
        store.create_home("").unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store.create_home("   \n").unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    let too_long = "x".repeat(201);
    assert!(matches!(
        store.create_home(&too_long).unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store.get_home("home_nope").unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert!(matches!(
        store.home_dir("home_nope").unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert!(matches!(
        store.credentials_path("home_nope").unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert_eq!(store.list_homes().len(), 1);
}

#[test]
fn lines_and_messages_are_home_isolated_and_persist() {
    let tmp = TempDir::new("lines-messages");
    let data = tmp.join("data");

    let mut store = Store::open(&data).unwrap();
    let home_a = store.default_home().unwrap();
    let home_b = store.create_home("Second").unwrap();

    let line_a = store.create_line(&home_a.id, "无项目想法 A").unwrap();
    let line_b = store.create_line(&home_b.id, "想法 B").unwrap();
    assert!(line_a.id.starts_with("line_"));
    assert_ne!(line_a.id, line_b.id);
    assert_eq!(line_a.parent_line_id, None);
    assert!(line_a.selected_message_ids.is_empty());
    assert_eq!(line_b.parent_line_id, None);

    let multiline = "第一行\n第二行 with emoji 🦀 and \"quotes\"\n第三行";
    let m1 = store
        .add_message(&home_a.id, &line_a.id, MessageRole::User, multiline)
        .unwrap();
    let m2 = store
        .add_message(&home_a.id, &line_a.id, MessageRole::Assistant, "reply")
        .unwrap();
    let m3 = store
        .add_message(&home_a.id, &line_a.id, MessageRole::User, "follow-up")
        .unwrap();
    let other = store
        .add_message(&home_b.id, &line_b.id, MessageRole::User, "only in B")
        .unwrap();

    assert!(m1.id.starts_with("msg_"));
    assert_eq!((m1.seq, m2.seq, m3.seq), (1, 2, 3));
    assert_eq!(m1.content, multiline);
    assert_eq!(m1.role, MessageRole::User);
    assert_eq!(m2.role, MessageRole::Assistant);
    assert_eq!(other.seq, 1);

    // Each Home only sees its own lines and messages.
    assert_eq!(store.list_lines(&home_a.id).unwrap(), vec![line_a.clone()]);
    assert_eq!(store.list_lines(&home_b.id).unwrap(), vec![line_b.clone()]);
    assert_eq!(
        store.list_messages(&home_a.id, &line_a.id).unwrap(),
        vec![m1.clone(), m2.clone(), m3.clone()]
    );
    assert_eq!(
        store.list_messages(&home_b.id, &line_b.id).unwrap(),
        vec![other.clone()]
    );

    // Using Home B to address Home A's line fails and writes nothing.
    let error = store
        .add_message(
            &home_b.id,
            &line_a.id,
            MessageRole::User,
            "cross-home write",
        )
        .unwrap_err();
    assert!(matches!(error, StoreError::LineNotFound(id) if id == line_a.id));
    let error = store.list_messages(&home_b.id, &line_a.id).unwrap_err();
    assert!(matches!(error, StoreError::LineNotFound(id) if id == line_a.id));
    let error = store.get_line(&home_b.id, &line_a.id).unwrap_err();
    assert!(matches!(error, StoreError::LineNotFound(id) if id == line_a.id));
    assert_eq!(store.list_lines(&home_b.id).unwrap(), vec![line_b.clone()]);
    assert_eq!(
        store.list_messages(&home_a.id, &line_a.id).unwrap(),
        vec![m1.clone(), m2.clone(), m3.clone()]
    );

    drop(store);
    let reopened = Store::open(&data).unwrap();
    assert_eq!(reopened.list_homes(), vec![home_a.clone()]);
    assert_eq!(
        reopened.list_lines(&home_a.id).unwrap(),
        vec![line_a.clone(), line_b.clone()]
    );
    assert_eq!(
        reopened.list_messages(&home_a.id, &line_a.id).unwrap(),
        vec![m1.clone(), m2.clone(), m3.clone()]
    );
    assert_eq!(
        reopened.list_messages(&home_a.id, &line_b.id).unwrap(),
        vec![other]
    );
    assert_eq!(reopened.get_line(&home_a.id, &line_a.id).unwrap(), line_a);

    // Appending after restart continues the sequence.
    let m4 = reopened
        .add_message(
            &home_a.id,
            &line_a.id,
            MessageRole::Assistant,
            "after restart",
        )
        .unwrap();
    assert_eq!(m4.seq, 4);
}

#[test]
fn invalid_line_and_message_inputs_are_rejected() {
    let tmp = TempDir::new("line-inputs");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();

    assert!(matches!(
        store.create_line(&home.id, "").unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store.create_line(&home.id, " \t ").unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store.create_line("home_missing", "title").unwrap_err(),
        StoreError::HomeNotFound(_)
    ));

    let line = store.create_line(&home.id, "valid").unwrap();
    assert!(matches!(
        store
            .add_message(&home.id, &line.id, MessageRole::User, "")
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .add_message(&home.id, &line.id, MessageRole::User, "  \r\n ")
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .add_message(&home.id, "line_missing", MessageRole::User, "hi")
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store.list_messages(&home.id, "line_missing").unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store.get_line(&home.id, "line_missing").unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    // Rejected writes did not change the line.
    assert!(store.list_messages(&home.id, &line.id).unwrap().is_empty());
}

#[test]
fn fork_line_creates_independent_line_with_context_and_source() {
    let tmp = TempDir::new("fork");
    let data = tmp.join("data");

    let mut store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let other_home = store.create_home("Other").unwrap();
    let line = store.create_line(&home.id, "Parent line").unwrap();
    let other_line = store.create_line(&other_home.id, "Other line").unwrap();
    let m1 = store
        .add_message(&home.id, &line.id, MessageRole::User, "one")
        .unwrap();
    let m2 = store
        .add_message(&home.id, &line.id, MessageRole::Assistant, "two")
        .unwrap();
    let m3 = store
        .add_message(&home.id, &line.id, MessageRole::User, "three")
        .unwrap();
    let foreign = store
        .add_message(&other_home.id, &other_line.id, MessageRole::User, "foreign")
        .unwrap();

    // Fork with an ordered, non-adjacent selected context.
    let forked = store
        .fork_line(
            &home.id,
            &line.id,
            "Forked line",
            &[m3.id.clone(), m1.id.clone()],
        )
        .unwrap();
    assert!(forked.id.starts_with("line_"));
    assert_ne!(forked.id, line.id);
    assert_eq!(forked.title, "Forked line");
    assert_eq!(forked.parent_line_id.as_deref(), Some(line.id.as_str()));
    assert_eq!(
        forked.selected_message_ids,
        vec![m3.id.clone(), m1.id.clone()]
    );
    assert!(forked.created_at.ends_with('Z'));

    // The parent line keeps its own metadata; the fork is listed after it in creation order.
    assert_eq!(
        store.get_line(&home.id, &line.id).unwrap(),
        Line {
            parent_line_id: None,
            selected_message_ids: vec![],
            ..line.clone()
        }
    );
    assert_eq!(
        store.list_lines(&home.id).unwrap(),
        vec![line.clone(), forked.clone()]
    );

    // The forked line is a full line: it starts empty and receives its own messages.
    assert!(
        store
            .list_messages(&home.id, &forked.id)
            .unwrap()
            .is_empty()
    );
    let f1 = store
        .add_message(&home.id, &forked.id, MessageRole::User, "new direction")
        .unwrap();
    let f2 = store
        .add_message(&home.id, &forked.id, MessageRole::Assistant, "forked reply")
        .unwrap();
    assert_eq!((f1.seq, f2.seq), (1, 2));
    assert_eq!(f1.line_id, forked.id);
    assert_eq!(
        store.list_messages(&home.id, &forked.id).unwrap(),
        vec![f1.clone(), f2.clone()]
    );

    // Parent line is unaffected by the fork; new parent messages do not leak into the fork.
    let m4 = store
        .add_message(&home.id, &line.id, MessageRole::User, "four")
        .unwrap();
    assert_eq!(m4.seq, 4);
    assert_eq!(
        store.list_messages(&home.id, &line.id).unwrap(),
        vec![m1.clone(), m2.clone(), m3.clone(), m4.clone()]
    );
    assert_eq!(
        store.list_messages(&home.id, &forked.id).unwrap(),
        vec![f1.clone(), f2.clone()]
    );
    // Selected context is a snapshot of IDs; selected messages still live in the parent.
    assert_eq!(
        store.list_messages(&home.id, &forked.id).unwrap()[0].line_id,
        forked.id
    );

    // Forking a forked line with its own messages as context works; parent becomes the fork.
    let grand = store
        .fork_line(
            &home.id,
            &forked.id,
            "Grand fork",
            std::slice::from_ref(&f2.id),
        )
        .unwrap();
    assert_eq!(grand.parent_line_id.as_deref(), Some(forked.id.as_str()));
    assert_eq!(grand.selected_message_ids, vec![f2.id.clone()]);
    assert_eq!(
        store.list_lines(&home.id).unwrap(),
        vec![line.clone(), forked.clone(), grand.clone()]
    );
    let g1 = store
        .add_message(&home.id, &grand.id, MessageRole::User, "grand message")
        .unwrap();
    assert_eq!(g1.seq, 1);

    // An empty selected context is allowed for a fork.
    let empty_fork = store
        .fork_line(&home.id, &line.id, "No context", &[])
        .unwrap();
    assert_eq!(empty_fork.parent_line_id.as_deref(), Some(line.id.as_str()));
    assert!(empty_fork.selected_message_ids.is_empty());

    // Validation failures (all leave the line list unchanged).
    let lines_before_failures = store.list_lines(&home.id).unwrap();
    assert!(matches!(
        store.fork_line(&home.id, &line.id, " ", &[]).unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .fork_line("home_missing", &line.id, "x", &[])
            .unwrap_err(),
        StoreError::HomeNotFound(_)
    ));
    assert!(matches!(
        store
            .fork_line(&home.id, "line_missing", "x", &[])
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    // Parent line from another Home is not addressable from this Home.
    assert!(matches!(
        store
            .fork_line(&home.id, &other_line.id, "x", &[])
            .unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    // Unknown message with a valid ID shape.
    let unknown_msg = "msg_00000000-0000-4000-8000-000000000000".to_string();
    assert!(matches!(
        store
            .fork_line(&home.id, &line.id, "x", std::slice::from_ref(&unknown_msg))
            .unwrap_err(),
        StoreError::MessageNotFound(id) if id == unknown_msg
    ));
    // Duplicate or malformed selected IDs.
    assert!(matches!(
        store
            .fork_line(&home.id, &line.id, "x", &[m1.id.clone(), m1.id.clone()])
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .fork_line(&home.id, &line.id, "x", &["msg_not-a-uuid".to_string()])
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    // Selected message must belong to the parent line, not merely the same Home.
    assert!(matches!(
        store
            .fork_line(&home.id, &forked.id, "x", std::slice::from_ref(&m1.id))
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    assert!(matches!(
        store
            .fork_line(&home.id, &line.id, "x", std::slice::from_ref(&f1.id))
            .unwrap_err(),
        StoreError::InvalidInput(_)
    ));
    // Message from another Home is not found.
    assert!(matches!(
        store
            .fork_line(&home.id, &line.id, "x", std::slice::from_ref(&foreign.id))
            .unwrap_err(),
        StoreError::MessageNotFound(_)
    ));
    assert_eq!(store.list_lines(&home.id).unwrap(), lines_before_failures);
    assert_eq!(
        store.list_lines(&other_home.id).unwrap(),
        vec![other_line.clone()]
    );

    // Home isolation: the other Home cannot see this Home's lines or fork into them.
    assert!(matches!(
        store.get_line(&other_home.id, &forked.id).unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store.list_messages(&other_home.id, &forked.id).unwrap_err(),
        StoreError::LineNotFound(_)
    ));
    assert!(matches!(
        store
            .fork_line(
                &other_home.id,
                &other_line.id,
                "x",
                std::slice::from_ref(&m1.id)
            )
            .unwrap_err(),
        StoreError::MessageNotFound(_)
    ));

    drop(store);
    let reopened = Store::open(&data).unwrap();
    let expected_lines = vec![line, forked.clone(), grand, empty_fork];
    // The second legacy Home was consolidated into the canonical workspace.
    let mut all_lines = reopened.list_lines(&home.id).unwrap();
    assert_eq!(all_lines.len(), expected_lines.len() + 1);
    assert!(all_lines.iter().any(|item| item.id == other_line.id));
    all_lines.retain(|item| item.id != other_line.id);
    assert_eq!(all_lines, expected_lines);
    assert_eq!(reopened.get_line(&home.id, &forked.id).unwrap(), forked);
    assert_eq!(
        reopened.list_messages(&home.id, &forked.id).unwrap(),
        vec![f1, f2]
    );
    assert_eq!(
        reopened
            .list_messages(&home.id, &expected_lines[0].id)
            .unwrap(),
        vec![m1, m2, m3, m4]
    );
}

#[test]
fn records_are_serde_serializable() {
    let tmp = TempDir::new("serde");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Serde line").unwrap();
    let message = store
        .add_message(&home.id, &line.id, MessageRole::Assistant, "payload")
        .unwrap();
    let forked = store
        .fork_line(
            &home.id,
            &line.id,
            "Branched",
            std::slice::from_ref(&message.id),
        )
        .unwrap();

    let home_json = serde_json::to_value(&home).unwrap();
    assert_eq!(home_json["id"], home.id.as_str());
    let line_json = serde_json::to_value(&line).unwrap();
    assert_eq!(line_json["title"], "Serde line");
    assert_eq!(line_json["parent_line_id"], serde_json::Value::Null);
    assert_eq!(line_json["selected_message_ids"], serde_json::json!([]));
    let forked_json = serde_json::to_value(&forked).unwrap();
    assert_eq!(forked_json["parent_line_id"], line.id.as_str());
    assert_eq!(forked_json["selected_message_ids"][0], message.id.as_str());
    let message_json = serde_json::to_value(&message).unwrap();
    assert_eq!(message_json["role"], "assistant");
    assert_eq!(message_json["seq"], 1);

    assert_eq!(
        serde_json::from_value::<fovea_store::Home>(home_json).unwrap(),
        home
    );
    assert_eq!(
        serde_json::from_value::<fovea_store::Line>(line_json).unwrap(),
        line
    );
    assert_eq!(
        serde_json::from_value::<fovea_store::Line>(forked_json).unwrap(),
        forked
    );
    assert_eq!(
        serde_json::from_value::<fovea_store::Message>(message_json).unwrap(),
        message
    );
    assert_eq!(MessageRole::User.to_string(), "user");
    assert_eq!(
        "assistant".parse::<MessageRole>().unwrap(),
        MessageRole::Assistant
    );
    assert!("system".parse::<MessageRole>().is_err());
}

#[test]
fn corrupt_or_inconsistent_catalog_is_rejected_without_overwrite() {
    let tmp = TempDir::new("catalog");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    drop(store);
    let catalog_path = data.join("catalog.json");
    let original = fs::read(&catalog_path).unwrap();

    // Malformed JSON: rejected, file left byte-for-byte as found.
    fs::write(&catalog_path, b"{not json").unwrap();
    let error = Store::open(&data).unwrap_err();
    assert!(
        matches!(error, StoreError::InvalidCatalog { .. }),
        "{error:?}"
    );
    assert_eq!(fs::read(&catalog_path).unwrap(), b"{not json");

    // Unsupported catalog version: rejected, not silently rewritten.
    let mut value: serde_json::Value = serde_json::from_slice(&original).unwrap();
    value["version"] = 2.into();
    let future = serde_json::to_vec_pretty(&value).unwrap();
    fs::write(&catalog_path, &future).unwrap();
    let error = Store::open(&data).unwrap_err();
    assert!(
        matches!(error, StoreError::InvalidCatalog { .. }),
        "{error:?}"
    );
    assert_eq!(fs::read(&catalog_path).unwrap(), future);

    // Default home missing from the list.
    let mut value: serde_json::Value = serde_json::from_slice(&original).unwrap();
    value["default_home_id"] = "home_00000000-0000-4000-8000-000000000000".into();
    fs::write(&catalog_path, serde_json::to_vec_pretty(&value).unwrap()).unwrap();
    let error = Store::open(&data).unwrap_err();
    assert!(
        matches!(error, StoreError::InvalidCatalog { .. }),
        "{error:?}"
    );

    // Catalog references a Home whose database is missing.
    fs::write(&catalog_path, &original).unwrap();
    fs::remove_file(data.join("homes").join(&home.id).join("home.db")).unwrap();
    let error = Store::open(&data).unwrap_err();
    assert!(
        matches!(error, StoreError::InvalidCatalog { .. }),
        "{error:?}"
    );
    // Still no auto-repair: the Home directory was not recreated.
    assert!(!data.join("homes").join(&home.id).join("home.db").exists());
    assert_eq!(entry_names(&data), vec!["catalog.json", "homes"]);
}
