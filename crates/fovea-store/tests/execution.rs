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
        workspace_generation: 0,
        agent_id: Some(agent.id.clone()),
        model: Some("override".to_string()),
        permission_mode: Some("full_access".to_string()),
    };
    let saved = store.set_scope(&home.id, &scope).unwrap();
    assert_eq!(saved.workspace_generation, 1);
    assert!(store.set_scope(&home.id, &scope).is_err());
    assert_eq!(
        store.get_scope(&home.id, &line.id).unwrap(),
        Some(ConversationScope {
            workspace_generation: 1,
            ..scope
        })
    );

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

#[test]
fn version_three_home_gets_workspace_generation_without_losing_scope() {
    let tmp = TempDir::new("v3-migration");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Existing scope").unwrap();
    let project = store
        .create_project(&home.id, "Repo", tmp.path().to_string_lossy().as_ref())
        .unwrap();
    let scope = ConversationScope {
        line_id: line.id.clone(),
        project_id: Some(project.id.clone()),
        worktree_path: Some("/saved/worktree".into()),
        worktree_branch: Some("fovea/saved".into()),
        agent_id: None,
        model: Some("kept-model".into()),
        permission_mode: Some("ask".into()),
        workspace_generation: 0,
    };
    store.set_scope(&home.id, &scope).unwrap();
    let db_path = store.home_dir(&home.id).unwrap().join("home.db");
    drop(store);
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch("DROP TABLE run_chunks;
      ALTER TABLE conversation_scopes RENAME TO old_scopes;
      CREATE TABLE conversation_scopes (line_id TEXT PRIMARY KEY REFERENCES lines(id) ON DELETE CASCADE, project_id TEXT REFERENCES projects(id), worktree_path TEXT, worktree_branch TEXT, agent_id TEXT, model TEXT, permission_mode TEXT CHECK (permission_mode IN ('ask', 'full_access') OR permission_mode IS NULL));
      INSERT INTO conversation_scopes SELECT line_id, project_id, worktree_path, worktree_branch, agent_id, model, permission_mode FROM old_scopes;
      DROP TABLE old_scopes; PRAGMA user_version = 3;").unwrap();
    drop(conn);
    let migrated = Store::open(&data).unwrap();
    let loaded = migrated.get_scope(&home.id, &line.id).unwrap().unwrap();
    assert_eq!(loaded.model.as_deref(), Some("kept-model"));
    assert_eq!(loaded.worktree_branch.as_deref(), Some("fovea/saved"));
    assert_eq!(loaded.workspace_generation, 0);
    migrated
        .begin_run(&home.id, "run-v4", &line.id, "agent", None, "ask", "hello")
        .unwrap();
    assert_eq!(migrated.list_runs(&home.id, &line.id).unwrap().len(), 1);
}

#[test]
fn queued_prompts_persist_freeze_resume_and_recover_running() {
    let tmp = TempDir::new("queue");
    let data = tmp.join("data");
    let store = Store::open(&data).unwrap();
    let home = store.default_home().unwrap();
    let line = store.create_line(&home.id, "Queue target").unwrap();
    let request = fovea_store::QueuedPromptRequest {
        id: "queued-1".into(),
        home_id: home.id.clone(),
        conversation_id: line.id.clone(),
        agent_id: "agent".into(),
        text: "continue without the window".into(),
        permission_mode: Some("ask".into()),
        model: Some("model-1".into()),
        config: vec![fovea_store::QueuedConfigValue {
            id: "effort".into(),
            value: "high".into(),
        }],
        mode: Some("plan".into()),
        workspace_generation: Some(0),
    };
    let first = store.enqueue_queued_prompt(&home.id, &request).unwrap();
    assert_eq!(first.status, "queued");
    assert!(store.claim_queued_prompt(&home.id, "queued-1").unwrap());
    assert_eq!(
        store.list_queued_prompts(&home.id).unwrap()[0].status,
        "running"
    );
    assert_eq!(store.pause_running_queued_prompts(&home.id).unwrap(), 1);
    assert!(
        store
            .set_queued_prompt_status(&home.id, "queued-1", "paused", Some("interrupted"))
            .is_ok()
    );
    let mut refrozen = request.clone();
    refrozen.model = Some("model-2".into());
    assert_eq!(
        store
            .refreeze_queued_prompt(&home.id, &refrozen)
            .unwrap()
            .status,
        "queued"
    );
    assert!(
        store.list_queued_prompts(&home.id).unwrap()[0]
            .request_json
            .contains("model-2")
    );
    assert!(store.delete_queued_prompt(&home.id, "queued-1").unwrap());
    assert!(store.list_queued_prompts(&home.id).unwrap().is_empty());
}
