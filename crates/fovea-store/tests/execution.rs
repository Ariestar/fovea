mod common;

use common::TempDir;
use fovea_store::{ConversationScope, MessageRole, RunStatus, Store, StoreError};

#[test]
fn projects_agents_scopes_sessions_and_runs_round_trip_through_bundles() {
    let tmp = TempDir::new("execution");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Worktree chat").unwrap();
    let project_dir = tmp.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let executable = tmp.join("coder");
    let project = store
        .create_project(&home.id, "Demo", &project_dir.to_string_lossy())
        .unwrap();
    let agent = store
        .create_agent(
            &home.id,
            None,
            "Coder",
            &executable.to_string_lossy(),
            &["--acp".to_string()],
            Some(&project.id),
            Some("model-a"),
            "ask",
        )
        .unwrap();
    let duplicate = store.create_project(&home.id, "Again", &project_dir.to_string_lossy());
    assert!(matches!(duplicate, Err(StoreError::InvalidInput(_))));
    assert!(store.delete_project(&home.id, &project.id).is_err());

    let scope = ConversationScope {
        line_id: line.id.clone(),
        project_id: Some(project.id.clone()),
        worktree_path: Some("/tmp/worktree".to_string()),
        worktree_branch: Some(format!("fovea/{}", line.id)),
        agent_id: Some(agent.id.clone()),
        model: Some("override".to_string()),
        permission_mode: Some("full_access".to_string()),
    };
    store.set_scope(&home.id, &scope).unwrap();
    assert_eq!(store.get_scope(&home.id, &line.id).unwrap(), Some(scope));

    store
        .save_agent_session(&home.id, &line.id, &agent.id, "/tmp/worktree", "acp-123")
        .unwrap();
    assert_eq!(
        store
            .agent_session(&home.id, &line.id, &agent.id, "/tmp/worktree")
            .unwrap()
            .as_deref(),
        Some("acp-123")
    );
    store
        .save_agent_session(
            &home.id,
            &line.id,
            "other-agent",
            "/tmp/worktree",
            "acp-other",
        )
        .unwrap();
    assert_eq!(
        store
            .clear_agent_session(&home.id, &line.id, &agent.id)
            .unwrap(),
        1
    );
    assert_eq!(
        store
            .agent_session(&home.id, &line.id, &agent.id, "/tmp/worktree")
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .agent_session(&home.id, &line.id, "other-agent", "/tmp/worktree")
            .unwrap()
            .as_deref(),
        Some("acp-other")
    );

    let user = store
        .add_message(&home.id, &line.id, MessageRole::User, "run it")
        .unwrap();
    store
        .create_run(
            &home.id,
            "run-1",
            &line.id,
            &user.id,
            &agent.id,
            Some("override"),
            "full_access",
        )
        .unwrap();
    store
        .update_run(
            &home.id,
            "run-1",
            RunStatus::Completed,
            None,
            "done",
            r#"[{"callId":"c1","title":"Build","status":"completed"}]"#,
            Some(r#"[{"content":"Build","status":"completed"}]"#),
            None,
        )
        .unwrap();
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, RunStatus::Completed);
    assert_eq!(runs[0].text, "done");

    // A run still marked running when the store reopens is interrupted.
    store
        .create_run(
            &home.id, "run-2", &line.id, &user.id, &agent.id, None, "ask",
        )
        .unwrap();
    drop(store);
    let store = Store::open(&data).unwrap();
    let runs = store.list_runs(&home.id, &line.id).unwrap();
    let interrupted = runs.iter().find(|run| run.id == "run-2").unwrap();
    assert_eq!(interrupted.status, RunStatus::Interrupted);

    // Export carries execution config, scopes, and run history into a new data root.
    let bundle = tmp.join("home.fovea.json");
    store.export_home(&home.id, &bundle).unwrap();
    drop(store);
    let restored_root = tmp.join("restored");
    let imported = Store::import_home(&restored_root, &bundle).unwrap();
    let restored = Store::open(&restored_root).unwrap();
    let restored_home = restored.get_home(&imported.home.id).unwrap();
    let projects = restored.list_projects(&restored_home.id).unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].path, project_dir.to_string_lossy());
    let agents = restored.list_agents(&restored_home.id).unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].model.as_deref(), Some("model-a"));
    assert_eq!(
        restored
            .list_runs(&restored_home.id, &line.id)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        restored
            .get_scope(&restored_home.id, &line.id)
            .unwrap()
            .unwrap()
            .worktree_branch
            .as_deref(),
        Some(format!("fovea/{}", line.id).as_str())
    );
}
