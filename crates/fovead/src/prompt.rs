//! Builds the text sent to the agent for one prompt.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use fovea_store::{AttentionHorizon, Line, Message, Store};

/// Builds the text sent to the agent for one prompt.
///
/// A forked conversation carries selected message ids from its parent line.
/// Those messages are read in selection order and prepended once, on the
/// branch's first prompt, as a context block; later prompts rely on the ACP
/// session's own history. The user's stored message stays exactly the original text.
pub(crate) fn agent_prompt_text(
    store: &Store,
    workspace_id: &str,
    line: &Line,
    text: &str,
) -> Result<String> {
    if line.selected_message_ids.is_empty()
        || !store.list_messages(workspace_id, &line.id)?.is_empty()
    {
        return Ok(text.to_owned());
    }
    let parent_id = line
        .parent_line_id
        .as_deref()
        .context("conversation has selected context but no parent conversation")?;
    let parent_messages = store
        .list_messages(workspace_id, parent_id)
        .with_context(|| {
            format!("failed to load selected context from parent conversation {parent_id}")
        })?;
    let by_id: BTreeMap<&str, &Message> = parent_messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let mut agent_text = String::new();
    agent_text.push_str("[Selected context]\n");
    for message_id in &line.selected_message_ids {
        let message = by_id.get(message_id.as_str()).with_context(|| {
            format!(
                "selected context message {message_id} is missing from parent conversation {parent_id}"
            )
        })?;
        agent_text.push_str(message.role.as_str());
        agent_text.push_str(": ");
        agent_text.push_str(&message.content);
        agent_text.push_str("\n\n");
    }
    agent_text.push_str("[User message]\n");
    agent_text.push_str(text);
    Ok(agent_text)
}

/// Short time-budget context derived from the active horizon. The wire prompt
/// request stays unchanged; only the agent text carries this note.
pub(crate) fn horizon_prompt_context(horizon: &AttentionHorizon) -> Option<String> {
    if horizon.is_returned() {
        return None;
    }
    let (return_clock, wrap_clock) = horizon.return_and_wrap_clocks()?;
    Some(format!(
        "[Attention horizon]\nThe person returns at {return_clock}; wrap up, summarize, and keep evidence before {wrap_clock}."
    ))
}

/// Lists referenced projects and their explicit access level for the agent.
pub(crate) fn reference_prompt_context(
    store: &Store,
    workspace_id: &str,
    references: &[fovea_store::ProjectReference],
) -> Result<Option<String>> {
    if references.is_empty() {
        return Ok(None);
    }
    let mut context = String::from("[Projects in context]\n");
    for reference in references {
        let project = store.get_project(workspace_id, &reference.project_id)?;
        let access = if reference.access == "writable" {
            "writable: user authorized changes in this project"
        } else {
            "read-only: inspect and cite only, do not modify files or Git state"
        };
        context.push_str(&format!(
            "- {}: {} ({})\n",
            project.name, project.path, access
        ));
    }
    context.push_str("[User message]\n");
    Ok(Some(context))
}

#[cfg(test)]
mod tests {
    use super::*;
    use fovea_store::MessageRole;

    #[test]
    fn slash_commands_reach_the_native_agent_verbatim() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Root").unwrap();
        assert_eq!(
            agent_prompt_text(&store, &home.id, &line, "/review src").unwrap(),
            "/review src"
        );
    }

    #[test]
    fn reference_context_exposes_paths_and_access_levels() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let home = store.default_home().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let read = store
            .create_project(&home.id, "Read repo", first.to_str().unwrap())
            .unwrap();
        let write = store
            .create_project(&home.id, "Write repo", second.to_str().unwrap())
            .unwrap();
        let context = reference_prompt_context(
            &store,
            &home.id,
            &[
                fovea_store::ProjectReference {
                    project_id: read.id,
                    access: "read_only".into(),
                },
                fovea_store::ProjectReference {
                    project_id: write.id,
                    access: "writable".into(),
                },
            ],
        )
        .unwrap()
        .unwrap();
        assert!(context.contains("[Projects in context]"));
        assert!(context.contains("Read repo"));
        assert!(context.contains("read-only"));
        assert!(context.contains("Write repo"));
        assert!(context.contains("writable"));
        assert!(context.contains("[User message]"));
    }

    #[test]
    fn selected_context_text_uses_only_selected_messages_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let home = store.default_home().unwrap();
        let parent = store.create_line(&home.id, "Parent").unwrap();
        let kept = store
            .add_message(&home.id, &parent.id, MessageRole::User, "kept")
            .unwrap();
        store
            .add_message(&home.id, &parent.id, MessageRole::User, "unselected")
            .unwrap();
        let child = store
            .fork_line(
                &home.id,
                &parent.id,
                "Child",
                std::slice::from_ref(&kept.id),
            )
            .unwrap();

        assert_eq!(
            agent_prompt_text(&store, &home.id, &child, "question").unwrap(),
            "[Selected context]\nuser: kept\n\n[User message]\nquestion"
        );
        let root = store.create_line(&home.id, "Root").unwrap();
        assert_eq!(
            agent_prompt_text(&store, &home.id, &root, "original").unwrap(),
            "original"
        );

        let mut missing = child.clone();
        missing.selected_message_ids = vec!["msg_00000000-0000-4000-8000-000000000000".into()];
        let error = agent_prompt_text(&store, &home.id, &missing, "question").unwrap_err();
        assert!(
            format!("{error:#}").contains("missing from parent conversation"),
            "unexpected error: {error:#}"
        );
        let mut orphan = child;
        orphan.parent_line_id = None;
        let error = agent_prompt_text(&store, &home.id, &orphan, "question").unwrap_err();
        assert!(
            format!("{error:#}").contains("no parent conversation"),
            "unexpected error: {error:#}"
        );
    }
}
