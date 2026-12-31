import type {
  AcceptanceCriterion,
  AgentInfo,
  AttentionSnapshot,
  ChatMessage,
  Conversation,
  ConversationMerge,
  GitBranch,
  GitCommit,
  GitCommitDiff,
  GitDiff,
  GitStatus,
  HomeInfo,
  InstructionView,
  MessageSearchHit,
  PendingMessage,
  PermissionPrompt,
  PersistedRun,
  PlanEntry,
  ProjectInfo,
  ReadingPosition,
  Run,
  RunNote,
  StashItem,
  ToolCall,
  WorkspaceFile,
  WorkspaceIndex,
  WorkspaceListing,
} from "../model";
import type { AgentCapabilityCache, ThemeMode, UiPrefs } from "../persistence";
import type { PermissionMode, TransportConfig, TransportLike } from "../protocol";
import type { ReconnectOptions } from "../connection";

export type SendOutcome = "prompted" | "queued" | "stashed" | "busy" | "no-agent" | "ignored";

/** Execution target and settings frozen when a prompt enters the queue. */
export interface QueuedPromptTarget {
  homeId: string;
  conversationId: string;
  agentId: string;
  agentName: string;
  permissionMode: PermissionMode | null;
  model: string | null;
  config: { id: string; value: string }[];
  mode: string | null;
  projectId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  workspaceGeneration: number | null;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  /** Frozen target; automatic dispatch never re-reads the current UI selection. */
  target: QueuedPromptTarget;
  /** Set when scope or settings changed after enqueue, blocking automatic send. */
  paused: boolean;
  pausedReason: string | null;
}

/** One permission request with its full cross-Home identity. */
export interface PendingPermissionRequest {
  homeId: string;
  conversationId: string;
  conversationTitle: string;
  runId: string;
  agentId: string;
  agentName: string;
  requestId: string;
  title: string;
}

export interface BranchContext {
  parentId: string;
  parentTitle: string;
  picked: ChatMessage[];
  missing: number;
}

export interface ReentryState {
  key: string;
  seenCount: number;
  total: number;
  at: number;
}

export interface InstructionCreateInput {
  title: string;
  description?: string;
  conditionKey?: string;
  requiredCapability?: string;
  acceptanceCriteria: AcceptanceCriterion[];
  maxAttempts?: number;
}

export interface InstructionResult {
  instruction: InstructionView | null;
  error: string | null;
}

export interface MergeResult {
  merge: ConversationMerge | null;
  error: string | null;
}

export type TerminalStatus = "starting" | "running" | "reconnecting" | "exited" | "error";

export interface TerminalSession {
  id: string;
  homeId: string;
  agentId: string;
  /** Workspace target the shell was started in (home, agent, conversation or project). */
  scopeKey: string;
  /** Retained output; oldest characters drop once it exceeds the cap. */
  output: string;
  /** Number of characters dropped from the front of `output`. */
  outputStart: number;
  status: TerminalStatus;
  exitCode: number | null;
  error: string | null;
}

export const MAX_TERMINAL_OUTPUT = 512 * 1024;
export const TERMINAL_TRIM_CHARS = 128 * 1024;

export interface AgentCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface ProjectProbe {
  projectId: string;
  name: string;
  path: string;
  exists: boolean;
  ok: boolean;
  detail: string | null;
}

export interface DetectedAgent {
  id: string;
  name: string;
  executable: string;
  args: string[];
}

export interface AgentProbe {
  agentId: string;
  executable: string;
  exists: boolean;
  ok: boolean;
  version: string | null;
  detail: string | null;
}

export interface AgentIntegrations {
  agentId: string;
  adapter: string | null;
  commands?: AgentCommand[];
  models?: AgentModelConfig["models"];
  modes?: AgentModeOption[];
  mcpServers: string[];
  skills: string[];
  detail: string | null;
}

export interface AgentConfigOption {
  id: string;
  name: string;
  current: string | null;
  values: { value: string; name: string }[];
}

export interface AgentModeOption {
  id: string;
  name: string;
  description: string;
}

export interface AgentModelConfig {
  current: string | null;
  models: { value: string; name: string }[];
  options: AgentConfigOption[];
  mode: string | null;
  modes: AgentModeOption[];
}

export interface StoreOptions {
  connect(config: TransportConfig): TransportLike;
  prefs: UiPrefs;
  persist?(prefs: UiPrefs): void;
  now?(): number;
  /** Override reconnect backoff/timers for tests. */
  reconnect?: ReconnectOptions;
}
