mod common;

use common::TempDir;
use fovea_store::{ConversationScope, MessageRole, Store};

#[test]
fn legacy_homes_consolidate_into_one_workspace_without_exposing_them_again() {
    let tmp = TempDir::new("consolidate");
    let root = tmp.join("data");
    let shared_repo = tmp.join("repo");
    std::fs::create_dir_all(&shared_repo).unwrap();
    let executable = std::env::current_exe().unwrap();
    let mut store = Store::open(&root).unwrap();
    let primary = store.default_home().unwrap();
    let line_a = store.create_line(&primary.id, "Primary line").unwrap();
    let msg_a = store
        .add_message(
            &primary.id,
            &line_a.id,
            MessageRole::User,
            "primary message",
        )
        .unwrap();
    let project_a = store
        .create_project(&primary.id, "Repo A", shared_repo.to_str().unwrap())
        .unwrap();
    let agent_a = store
        .create_agent(
            &primary.id,
            None,
            "Agent A",
            executable.to_str().unwrap(),
            &[],
            Some(&project_a.id),
            None,
        )
        .unwrap();
    store
        .set_scope(
            &primary.id,
            &ConversationScope {
                line_id: line_a.id.clone(),
                project_id: Some(project_a.id.clone()),
                agent_id: Some(agent_a.id.clone()),
                ..ConversationScope::default()
            },
        )
        .unwrap();

    let second = store.create_home("Legacy second").unwrap();
    let line_b = store.create_line(&second.id, "Second line").unwrap();
    store
        .add_message(&second.id, &line_b.id, MessageRole::User, "second message")
        .unwrap();
    let project_b = store
        .create_project(&second.id, "Repo B", shared_repo.to_str().unwrap())
        .unwrap();
    let agent_b = store
        .create_agent(
            &second.id,
            None,
            "Agent B",
            executable.to_str().unwrap(),
            &[],
            Some(&project_b.id),
            None,
        )
        .unwrap();
    store
        .set_scope(
            &second.id,
            &ConversationScope {
                line_id: line_b.id.clone(),
                project_id: Some(project_b.id.clone()),
                agent_id: Some(agent_b.id.clone()),
                ..ConversationScope::default()
            },
        )
        .unwrap();
    drop(store);

    let store = Store::open(&root).unwrap();
    assert_eq!(store.list_homes().len(), 1);
    assert_eq!(store.default_home().unwrap().id, primary.id);
    let lines = store.list_lines(&primary.id).unwrap();
    assert_eq!(lines.len(), 2);
    assert!(lines.iter().any(|line| line.id == line_b.id));
    assert_eq!(
        store.list_lines(&second.id).unwrap_err().to_string(),
        format!("home not found: {}", second.id)
    );
    assert_eq!(
        store.list_messages(&primary.id, &line_a.id).unwrap()[0].id,
        msg_a.id
    );
    assert_eq!(
        store.list_messages(&primary.id, &line_b.id).unwrap()[0].content,
        "second message"
    );

    let projects = store.list_projects(&primary.id).unwrap();
    assert_eq!(
        projects.len(),
        1,
        "duplicate project path should reuse one project"
    );
    assert_eq!(projects[0].id, project_a.id);
    let migrated_agent = store.get_agent(&primary.id, &agent_b.id).unwrap();
    assert_eq!(
        migrated_agent.project_id.as_deref(),
        Some(project_a.id.as_str())
    );
    let migrated_scope = store.get_scope(&primary.id, &line_b.id).unwrap().unwrap();
    assert_eq!(
        migrated_scope.project_id.as_deref(),
        Some(project_a.id.as_str())
    );
    assert_eq!(
        store
            .get_scope(&primary.id, &line_a.id)
            .unwrap()
            .unwrap()
            .agent_id
            .as_deref(),
        Some(agent_a.id.as_str())
    );
}

#[test]
fn conversation_references_persist_read_only_and_writable_access() {
    use fovea_store::{ProjectReference, StoreError};
    let tmp = TempDir::new("references");
    let root = tmp.join("data");
    let first_repo = tmp.join("first");
    let second_repo = tmp.join("second");
    std::fs::create_dir_all(&first_repo).unwrap();
    std::fs::create_dir_all(&second_repo).unwrap();
    let store = Store::open(&root).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Cross project task").unwrap();
    let primary = store
        .create_project(&home.id, "Primary", first_repo.to_str().unwrap())
        .unwrap();
    let reference = store
        .create_project(&home.id, "Reference", second_repo.to_str().unwrap())
        .unwrap();
    let mut scope = ConversationScope {
        line_id: line.id.clone(),
        project_id: Some(primary.id.clone()),
        ..ConversationScope::default()
    };
    let saved = store.set_scope(&home.id, &scope).unwrap();
    assert_eq!(saved.workspace_generation, 1);
    assert!(saved.reference_projects.is_empty());

    scope.workspace_generation = saved.workspace_generation;
    scope.reference_projects = vec![ProjectReference {
        project_id: reference.id.clone(),
        access: "read_only".into(),
    }];
    let saved = store.set_scope(&home.id, &scope).unwrap();
    assert_eq!(saved.workspace_generation, 2);
    assert_eq!(saved.reference_projects[0].project_id, reference.id);
    assert_eq!(
        store
            .get_scope(&home.id, &line.id)
            .unwrap()
            .unwrap()
            .reference_projects,
        scope.reference_projects
    );

    scope.workspace_generation = saved.workspace_generation;
    scope.reference_projects[0].access = "writable".into();
    let saved = store.set_scope(&home.id, &scope).unwrap();
    assert_eq!(saved.reference_projects[0].access, "writable");

    let mut invalid = scope.clone();
    invalid.workspace_generation = saved.workspace_generation;
    invalid.reference_projects = vec![ProjectReference {
        project_id: primary.id.clone(),
        access: "read_only".into(),
    }];
    assert!(matches!(
        store.set_scope(&home.id, &invalid),
        Err(StoreError::InvalidInput(_))
    ));
}

#[test]
fn conflict_in_last_source_rolls_back_earlier_sources_and_catalog_retry_is_safe() {
    let tmp = TempDir::new("atomic-workspace");
    let mut store = Store::open(tmp.path()).unwrap();
    let root = store.default_home().unwrap();
    let first = store.create_home("First").unwrap();
    let last = store.create_home("Last").unwrap();
    let original = store.create_line(&root.id, "Original").unwrap();
    store.create_line(&first.id, "First").unwrap();
    let collision = store.create_line(&last.id, "Last").unwrap();
    let last_db = store.home_dir(&last.id).unwrap().join("home.db");
    let root_db = store.home_dir(&root.id).unwrap().join("home.db");
    drop(store);
    let catalog = std::fs::read(tmp.join("catalog.json")).unwrap();
    let change = |id: &str| {
        rusqlite::Connection::open(&last_db)
            .unwrap()
            .execute("UPDATE lines SET id=?1", [id])
            .unwrap();
    };
    change(&original.id);
    assert!(Store::open(tmp.path()).is_err());
    let count: i64 = rusqlite::Connection::open(root_db)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM lines", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    change(&collision.id);
    assert_eq!(
        Store::open(tmp.path())
            .unwrap()
            .list_lines(&root.id)
            .unwrap()
            .len(),
        3
    );
    std::fs::write(tmp.join("catalog.json"), catalog).unwrap();
    assert_eq!(
        Store::open(tmp.path())
            .unwrap()
            .list_lines(&root.id)
            .unwrap()
            .len(),
        3
    );
}
