//! Resolves stored agent profiles and the working directory of a conversation.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use fovea_store::{AgentProfile, Store};

/// The working directory for a prompt in `conversation_id`: the bound worktree,
/// then the bound project, then the agent's default project.
pub(crate) fn conversation_root(
    store: &Store,
    workspace_id: &str,
    conversation_id: &str,
    agent: &AgentProfile,
) -> Result<PathBuf> {
    let scope = store.get_scope(workspace_id, conversation_id)?;
    if let Some(path) = scope.as_ref().and_then(|scope| scope.worktree_path.clone()) {
        return Ok(PathBuf::from(path));
    }
    let project_id = match scope {
        Some(binding) => binding.project_id,
        None => agent.project_id.clone(),
    };
    let Some(project_id) = project_id else {
        // The ID must be an existing line, never a caller-provided path component.
        let line = store.get_line(workspace_id, conversation_id)?;
        let scratch = store.data_root().join("scratch").join(&line.id);
        std::fs::create_dir_all(&scratch)?;
        return Ok(scratch);
    };
    let project = store.get_project(workspace_id, &project_id)?;
    Ok(PathBuf::from(project.path))
}

/// Resolves the workspace directory for workspace/git/terminal RPCs.
///
/// Explicit `project_id` wins (drafts), then a bound conversation, then the
/// agent's default project.
pub(crate) fn workspace_root(
    store: &Store,
    workspace_id: &str,
    agent_id: &str,
    conversation_id: Option<&str>,
    project_id: Option<&str>,
) -> Result<PathBuf> {
    if let Some(project_id) = project_id {
        return Ok(PathBuf::from(
            store.get_project(workspace_id, project_id)?.path,
        ));
    }
    let agent = store.get_agent(workspace_id, agent_id)?;
    if let Some(conversation_id) = conversation_id {
        return conversation_root(store, workspace_id, conversation_id, &agent);
    }
    let project_id = agent
        .project_id
        .context("agent has no project; assign a project before using the workspace")?;
    Ok(PathBuf::from(
        store.get_project(workspace_id, &project_id)?.path,
    ))
}

/// Converts a stored agent profile into a runtime agent for ACP prompts.
pub(crate) fn runtime_agent(
    agent: &AgentProfile,
    cwd: PathBuf,
    read_only_roots: Vec<PathBuf>,
) -> Result<crate::sessions::Agent> {
    ensure!(
        Path::new(&agent.executable).is_absolute(),
        "agent executable must be absolute"
    );
    Ok(crate::sessions::Agent {
        executable: PathBuf::from(&agent.executable),
        args: agent.args.clone(),
        cwd,
        // Project files cannot grant permission to launch subprocesses. The agent owns trust.
        mcp_servers: Vec::new(),
        read_only_roots,
    })
}
