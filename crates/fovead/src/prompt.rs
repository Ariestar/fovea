//! Builds the text sent to the agent for one prompt.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use fovea_store::{Line, Message, Store};

use crate::agent_integrations::Skill;

/// Builds the text sent to the agent for one prompt.
///
/// A forked conversation carries selected message ids from its parent line.
/// Those messages are read in selection order and prepended once, on the
/// branch's first prompt, as a context block; later prompts rely on the ACP
/// session's own history. The user's stored message stays exactly the original text.
pub(crate) fn agent_prompt_text(
    store: &Store,
    home_id: &str,
    line: &Line,
    text: &str,
    skills: &[Skill],
) -> Result<String> {
    let first_prompt = store.list_messages(home_id, &line.id)?.is_empty();
    if !first_prompt {
        return Ok(text.to_owned());
    }
    let mut prefix = String::new();
    if !skills.is_empty() {
        prefix.push_str("[Available skills]\n");
        for (name, description, path) in skills {
            prefix.push_str(&format!("- {name}: {description} ({path})\n"));
        }
        prefix.push('\n');
    }
    if line.selected_message_ids.is_empty() {
        if prefix.is_empty() {
            return Ok(text.to_owned());
        }
        prefix.push_str(text);
        return Ok(prefix);
    }
    let parent_id = line
        .parent_line_id
        .as_deref()
        .context("conversation has selected context but no parent conversation")?;
    let parent_messages = store.list_messages(home_id, parent_id).with_context(|| {
        format!("failed to load selected context from parent conversation {parent_id}")
    })?;
    let by_id: BTreeMap<&str, &Message> = parent_messages
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let mut agent_text = prefix;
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

#[cfg(test)]
mod tests {
    use super::*;
    use fovea_store::MessageRole;

    #[test]
    fn first_prompt_injects_available_skills_once() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("data")).unwrap();
        let home = store.default_home().unwrap();
        let line = store.create_line(&home.id, "Root").unwrap();
        let skills = vec![(
            "review".to_owned(),
            "Review code".to_owned(),
            "/home/user/.claude/skills/review/SKILL.md".to_owned(),
        )];
        let text = agent_prompt_text(&store, &home.id, &line, "look", &skills).unwrap();
        assert!(text.starts_with("[Available skills]\n- review: Review code"));
        assert!(text.ends_with("\n\nlook"));
        store
            .add_message(&home.id, &line.id, MessageRole::User, "first")
            .unwrap();
        assert_eq!(
            agent_prompt_text(&store, &home.id, &line, "second", &skills).unwrap(),
            "second"
        );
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
            agent_prompt_text(&store, &home.id, &child, "question", &[]).unwrap(),
            "[Selected context]\nuser: kept\n\n[User message]\nquestion"
        );
        let root = store.create_line(&home.id, "Root").unwrap();
        assert_eq!(
            agent_prompt_text(&store, &home.id, &root, "original", &[]).unwrap(),
            "original"
        );

        let mut missing = child.clone();
        missing.selected_message_ids = vec!["msg_00000000-0000-4000-8000-000000000000".into()];
        let error = agent_prompt_text(&store, &home.id, &missing, "question", &[]).unwrap_err();
        assert!(
            format!("{error:#}").contains("missing from parent conversation"),
            "unexpected error: {error:#}"
        );
        let mut orphan = child;
        orphan.parent_line_id = None;
        let error = agent_prompt_text(&store, &home.id, &orphan, "question", &[]).unwrap_err();
        assert!(
            format!("{error:#}").contains("no parent conversation"),
            "unexpected error: {error:#}"
        );
    }
}
