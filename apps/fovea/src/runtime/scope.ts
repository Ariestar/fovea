import type { Conversation } from "../model";

/** Workspace identity and execution scope frozen for a conversation. */
export interface WorkspaceScope {
  projectId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  workspaceGeneration: number | null;
}

export function workspaceScopeOf(
  conversation: Conversation | null | undefined,
): WorkspaceScope {
  if (!conversation) {
    return {
      projectId: null,
      worktreePath: null,
      worktreeBranch: null,
      workspaceGeneration: null,
    };
  }
  return {
    projectId: conversation.projectId ?? null,
    worktreePath: conversation.worktreePath ?? null,
    worktreeBranch: conversation.worktreeBranch ?? null,
    workspaceGeneration: conversation.workspaceGeneration ?? 0,
  };
}
