mod common;

use std::fs;

use common::TempDir;
use fovea_store::{ConversationScope, MessageRole, RunStatus, Store, StoreError};

#[test]
fn message_history_pages_fork_context_then_own_messages() {
    let tmp = TempDir::new("history-messages");
    let store = Store::open(tmp.join("data")).unwrap();
    let home = store.default_home().unwrap();
    let parent = store.create_line(&home.id, "Parent").unwrap();
    let p1 = store
        .add_message(&home.id, &parent.id, MessageRole::User, "p1")
        .unwrap();
    let p2 = store
        .add_message(&home.id, &parent.id, MessageRole::Assistant, "p2")
        .unwrap();
    let p3 = store
        .add_message(&home.id, &parent.id, MessageRole::User, "p3")
        .unwrap();
    let child = store
        .fork_line(
            &home.id,
            &parent.id,
            "Child",
            &[p3.id.clone(), p1.id.clone()],
        )
        .unwrap();
    let c1 = store
        .add_message(&home.id, &child.id, MessageRole::User, "c1")
        .unwrap();
    let c2 = store
        .add_message(&home.id, &child.id, MessageRole::Assistant, "c2")
        .unwrap();
    let c3 = store
        .add_message(&home.id, &child.id, MessageRole::User, "c3")
        .unwrap();

    let newest = store
        .message_history_page(&home.id, &child.id, None, 2)
        .unwrap();
    assert_eq!(newest.total, 5);
    assert_eq!(newest.start, 3);
    assert_eq!(
        newest
            .items
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        [c2.id.as_str(), c3.id.as_str()]
    );

    let middle = store
        .message_history_page(&home.id, &child.id, Some(newest.start), 2)
        .unwrap();
    assert_eq!(middle.start, 1);
    assert_eq!(
        middle
            .items
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        [p1.id.as_str(), c1.id.as_str()]
    );

    let oldest = store
        .message_history_page(&home.id, &child.id, Some(middle.start), 2)
        .unwrap();
    assert_eq!(oldest.start, 0);
    assert_eq!(oldest.items.len(), 1);
    assert_eq!(oldest.items[0].id, p3.id);

    let empty = store
        .message_history_page(&home.id, &child.id, Some(0), 2)
        .unwrap();
    assert!(empty.items.is_empty());
    assert_eq!(empty.start, 0);

    assert_eq!(
        store
            .message_history_message(&home.id, &child.id, &p1.id)
            .unwrap()
            .id,
        p1.id
    );
    assert_eq!(
        store
            .message_history_message(&home.id, &child.id, &c3.id)
            .unwrap()
            .id,
        c3.id
    );
    assert!(matches!(
        store.message_history_message(&home.id, &child.id, &p2.id),
        Err(StoreError::MessageNotFound(_))
    ));
}

#[test]
fn run_history_pages_and_get_run_are_scoped_to_the_conversation() {
    let tmp = TempDir::new("history-runs");
    let store = Store::open(tmp.join("data")).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Runs").unwrap();
    let other = store.create_line(&home.id, "Other").unwrap();
    let mut ids = Vec::new();
    for index in 0..3 {
        let id = format!("run-{index}");
        store
            .create_run(
                &home.id,
                &id,
                &line.id,
                &format!("user-{index}"),
                "agent-1",
                None,
                "ask",
            )
            .unwrap();
        store
            .update_run(
                &home.id,
                &id,
                RunStatus::Completed,
                None,
                &format!("reply-{index}"),
                "[]",
                None,
                None,
            )
            .unwrap();
        ids.push(id);
    }

    let newest = store.run_history_page(&home.id, &line.id, None, 2).unwrap();
    assert_eq!(newest.total, 3);
    assert_eq!(newest.start, 1);
    assert_eq!(
        newest
            .items
            .iter()
            .map(|run| run.id.as_str())
            .collect::<Vec<_>>(),
        [ids[1].as_str(), ids[2].as_str()]
    );
    let older = store
        .run_history_page(&home.id, &line.id, Some(newest.start), 2)
        .unwrap();
    assert_eq!(older.start, 0);
    assert_eq!(older.items.len(), 1);
    assert_eq!(older.items[0].id, ids[0]);

    assert_eq!(
        store.get_run(&home.id, &line.id, &ids[1]).unwrap().text,
        "reply-1"
    );
    assert!(matches!(
        store.get_run(&home.id, &other.id, &ids[1]),
        Err(StoreError::RunNotFound(_))
    ));
    assert!(matches!(
        store.run_history_page(&home.id, "missing-line", None, 2),
        Err(StoreError::LineNotFound(_))
    ));
}

#[test]
fn lines_and_scopes_load_in_one_batch_with_workspace_generation() {
    let tmp = TempDir::new("history-scopes");
    let store = Store::open(tmp.join("data")).unwrap();
    let home = store.default_home().unwrap();
    let project_dir = tmp.join("project");
    fs::create_dir_all(&project_dir).unwrap();
    let project = store
        .create_project(&home.id, "Demo", project_dir.to_str().unwrap())
        .unwrap();
    let bound = store.create_line(&home.id, "Bound").unwrap();
    let unbound = store.create_line(&home.id, "Unbound").unwrap();
    let saved = store
        .set_scope(
            &home.id,
            &ConversationScope {
                line_id: bound.id.clone(),
                project_id: Some(project.id.clone()),
                workspace_generation: 0,
                ..ConversationScope::default()
            },
        )
        .unwrap();
    assert!(saved.workspace_generation > 0);

    let batched = store.list_lines_with_scopes(&home.id).unwrap();
    assert_eq!(batched.len(), 2);
    let bound_scope = batched
        .iter()
        .find(|(line, _)| line.id == bound.id)
        .and_then(|(_, scope)| scope.as_ref())
        .expect("bound scope");
    assert_eq!(bound_scope.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(bound_scope.workspace_generation, saved.workspace_generation);
    let unbound_scope = batched
        .iter()
        .find(|(line, _)| line.id == unbound.id)
        .and_then(|(_, scope)| scope.as_ref());
    assert!(unbound_scope.is_none());

    let scopes = store.list_scopes(&home.id).unwrap();
    assert_eq!(scopes.len(), 1);
    assert_eq!(scopes[0].workspace_generation, saved.workspace_generation);
}
