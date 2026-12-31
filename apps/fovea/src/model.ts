import type { PermissionMode } from "./transport";
import { t } from "nsh/i18n";
/** Pure data shapes and derivations; no signals, sockets or rendering here. */

export interface HomeInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AgentInfo {
  adapter?: string;
  id: string;
  name: string;
  homeId?: string;
  /** Model reported by `agents.list`; absent when the backend does not say. */
  model?: string;
  /** Permission policy reported by `agents.list`; absent when undeclared. */
  permissionMode?: PermissionMode;
  /** Configured working directory of the agent, shown/read through workspace RPCs. */
  workspace?: { name: string; path: string };
  projectId?: string;
  /** The daemon resolved an installed interactive CLI for this profile. */
  interactive?: boolean;
  executable?: string;
  args?: string[];
  createdAt?: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  createdAt?: string;
}
export interface ToolCall {
  callId: string;
  title: string;
  kind?: string;
  status?: string;
  details?: string;
}
export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}
export interface PermissionDiff {
  path: string;
  patch: string;
}
export interface PermissionLocation {
  path: string;
  line?: number;
}
/** A permission request waiting in the active run; answers are per requestId. */
export interface PermissionPrompt {
  requestId: string;
  title: string;
  kind?: string;
  details?: string;
  diffs?: PermissionDiff[];
  locations?: PermissionLocation[];
  options: PermissionOption[];
  busy: boolean;
  pendingOptionId: string | null;
  error: string | null;
}

/** A conversation as fovead's store keeps it (`Line`). */
export interface Conversation {
  id: string;
  title: string;
  parentId: string | null;
  contextMessageIds: string[];
  createdAt: string | null;
  projectId?: string;
  workspaceGeneration?: number;
  worktreePath?: string;
  worktreeBranch?: string;
  agentId?: string;
  model?: string;
  permissionMode?: PermissionMode;
}

export type PersistedRunStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** One persisted run summary from `runs.list`, attached to the assistant message. */
export interface PersistedRun {
  id: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string | null;
  agentId: string;
  model: string | null;
  permissionMode: PermissionMode;
  status: PersistedRunStatus;
  error: string | null;
  text: string;
  tools: ToolCall[];
  plan: PlanEntry[] | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ActiveRunSnapshot {
  id: string;
  homeId: string;
  conversationId: string;
  agentId: string;
  seq: number;
  text: string;
  tools: ToolCall[];
  plan: PlanEntry[] | null;
  permissions: PermissionPrompt[];
}

export type MessageRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: MessageRole;
  text: string;
  /** A local user echo, not yet in the server list. */
  pending?: boolean;
}

export interface PendingMessage {
  id: string;
  text: string;
  /** Count of server messages when the prompt went out. */
  baseline: number;
}

export type RunStatus = "streaming" | "cancelling";

export interface Run {
  id: string;
  homeId: string;
  conversationId: string;
  agentId: string;
  agentName: string;
  permissionMode?: PermissionMode;
  userText: string;
  text: string;
  status: RunStatus;
  startedAt: number;
  /** Tool-call snapshots updated in place by callId. */
  tools: ToolCall[];
  /** Latest plan reported for this run, or null when none arrived. */
  plan: PlanEntry[] | null;
  /** Streamed agent reasoning/thought text, when the agent reports it. */
  thoughts: string;
  /** Permission requests waiting for an explicit decision. */
  permissions: PermissionPrompt[];
}

export type RunNoteKind = "error" | "cancelled" | "disconnected";

export interface RunNote {
  id: string;
  kind: RunNoteKind;
  message: string;
  at: number;
}

export interface StashItem {
  id: string;
  text: string;
  at: number;
  source: string;
}

export interface ReadingPosition {
  /** Stable across insertion of fork, history and re-entry rows. */
  rowKey?: string;
  index: number;
  offset: number;
}

export interface ConversationNode {
  conversation: Conversation;
  depth: number;
  parentTitle: string | null;
}

const MAX_TITLE = 48;

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Maps one `conversations.*` value. fovead serializes its `Line` with
 * snake_case keys; only `id` and `title` are required.
 */
export function toConversation(value: unknown): Conversation | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = asString(raw.id);
  const title = asString(raw.title);
  if (!id || !title) return null;
  const projectId = asString(raw.projectId) ?? asString(raw.project_id);
  const worktreePath = asString(raw.worktreePath) ?? asString(raw.worktree_path);
  const worktreeBranch = asString(raw.worktreeBranch) ?? asString(raw.worktree_branch);
  const agentId = asString(raw.agentId) ?? asString(raw.agent_id);
  const model = asString(raw.model);
  const permissionMode = toPermissionMode(raw.permissionMode ?? raw.permission_mode);
  return {
    id,
    title,
    parentId: asString(raw.parent_line_id) ?? asString(raw.parentId),
    contextMessageIds: asStringArray(raw.selected_message_ids ?? raw.selectedMessageIds),
    createdAt: asString(raw.created_at) ?? asString(raw.createdAt),
    ...(projectId ? { projectId } : {}),
    workspaceGeneration: readWorkspaceGeneration(raw.workspaceGeneration),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(agentId ? { agentId } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

export function toHome(value: unknown): HomeInfo | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = asString(raw.id);
  const name = asString(raw.name);
  if (!id || !name) return null;
  return { id, name, isDefault: raw.isDefault === true };
}

export function toPermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "ask") return "ask";
  if (normalized === "full_access" || normalized === "fullaccess") return "full_access";
  return undefined;
}
export function toAgent(value: unknown): AgentInfo | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = asString(raw.id);
  const name = asString(raw.name);
  if (!id || !name) return null;
  const homeId = asString(raw.homeId) ?? asString(raw.home_id);
  const model = asString(raw.model);
  const permissionMode = toPermissionMode(raw.permissionMode ?? raw.permission_mode);
  const workspaceRaw = asRecord(raw.workspace);
  const workspaceName = workspaceRaw ? asString(workspaceRaw.name) : null;
  const workspacePath = workspaceRaw ? asString(workspaceRaw.path) : null;
  const projectId = asString(raw.projectId) ?? asString(raw.project_id);
  const executable = asString(raw.executable);
  const args = Array.isArray(raw.args) ? asStringArray(raw.args) : undefined;
  const createdAt = asString(raw.createdAt) ?? asString(raw.created_at);
  return {
    id,
    name,
    ...(homeId ? { homeId } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(workspaceName && workspacePath ? { workspace: { name: workspaceName, path: workspacePath } } : {}),
    ...(projectId ? { projectId } : {}),
    ...(typeof raw.adapter === "string" ? { adapter: raw.adapter } : {}),
    ...(raw.interactive === true ? { interactive: true } : {}),
    ...(executable ? { executable } : {}),
    ...(args ? { args } : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}

function readWorkspaceGeneration(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("invalid workspaceGeneration");
  }
  return value;
}

export interface ScopeFields {
  workspaceGeneration: number;
  projectId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  agentId: string | null;
  model: string | null;
  permissionMode: PermissionMode | null;
}

export function toScopeFields(value: unknown): ScopeFields {
  const raw = asRecord(value);
  const mode = raw ? toPermissionMode(raw.permissionMode ?? raw.permission_mode) : undefined;
  return {
    workspaceGeneration: readWorkspaceGeneration(raw?.workspaceGeneration),
    projectId: raw ? (asString(raw.projectId) ?? asString(raw.project_id)) : null,
    worktreePath: raw ? (asString(raw.worktreePath) ?? asString(raw.worktree_path)) : null,
    worktreeBranch: raw ? (asString(raw.worktreeBranch) ?? asString(raw.worktree_branch)) : null,
    agentId: raw ? (asString(raw.agentId) ?? asString(raw.agent_id)) : null,
    model: raw ? asString(raw.model) : null,
    permissionMode: mode ?? null,
  };
}

export function toProject(value: unknown): ProjectInfo | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asString(raw.id);
  const name = asString(raw.name);
  const path = asString(raw.path);
  if (!id || !name || !path) return null;
  const createdAt = asString(raw.createdAt) ?? asString(raw.created_at);
  return { id, name, path, ...(createdAt ? { createdAt } : {}) };
}

export function toPermissionDiff(value: unknown): PermissionDiff | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.path !== "string" || typeof raw.patch !== "string") return null;
  return { path: raw.path, patch: raw.patch };
}

export function toPermissionLocation(value: unknown): PermissionLocation | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.path !== "string") return null;
  const line = typeof raw.line === "number" && Number.isSafeInteger(raw.line) ? raw.line : undefined;
  return { path: raw.path, ...(line !== undefined ? { line } : {}) };
}

export function toToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const tools: ToolCall[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw) continue;
    const callId = asString(raw.callId);
    const title = typeof raw.title === "string" ? raw.title : callId;
    if (!callId || title === null) continue;
    const kind = asString(raw.kind);
    const status = asString(raw.status);
    const details = asString(raw.details);
    tools.push({
      callId,
      title,
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(details ? { details } : {}),
    });
  }
  return tools;
}

export function toPlanEntries(value: unknown): PlanEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: PlanEntry[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw || typeof raw.content !== "string") continue;
    const priority = asString(raw.priority);
    const status = asString(raw.status);
    entries.push({
      content: raw.content,
      ...(priority ? { priority } : {}),
      ...(status ? { status } : {}),
    });
  }
  return entries;
}

export function toPermissionSnapshots(value: unknown): PermissionPrompt[] {
  if (!Array.isArray(value)) return [];
  const prompts: PermissionPrompt[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw) continue;
    const requestId = asString(raw.requestId);
    const title = asString(raw.title);
    if (!requestId || !title) continue;
    const options: PermissionOption[] = [];
    if (Array.isArray(raw.options)) {
      for (const option of raw.options) {
        const entry = asRecord(option);
        const optionId = entry ? asString(entry.optionId) : null;
        if (!entry || !optionId) continue;
        options.push({
          optionId,
          name: asString(entry.name) ?? optionId,
          kind: asString(entry.kind) ?? "",
        });
      }
    }
    const kind = asString(raw.kind);
    const details = asString(raw.details);
    const diffs = Array.isArray(raw.diffs)
      ? raw.diffs.map(toPermissionDiff).filter((diff): diff is PermissionDiff => diff !== null)
      : [];
    const locations = Array.isArray(raw.locations)
      ? raw.locations
          .map(toPermissionLocation)
          .filter((location): location is PermissionLocation => location !== null)
      : [];
    prompts.push({
      requestId,
      title,
      ...(kind ? { kind } : {}),
      ...(details ? { details } : {}),
      ...(diffs.length > 0 ? { diffs } : {}),
      ...(locations.length > 0 ? { locations } : {}),
      options,
      busy: false,
      pendingOptionId: null,
      error: null,
    });
  }
  return prompts;
}

export function toPersistedRun(value: unknown): PersistedRun | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asString(raw.id);
  const conversationId = asString(raw.conversationId) ?? asString(raw.conversation_id);
  const userMessageId = asString(raw.userMessageId) ?? asString(raw.user_message_id);
  const agentId = asString(raw.agentId) ?? asString(raw.agent_id);
  const status = raw.status;
  if (
    !id ||
    !conversationId ||
    !userMessageId ||
    !agentId ||
    (status !== "running" &&
      status !== "completed" &&
      status !== "failed" &&
      status !== "cancelled" &&
      status !== "interrupted")
  ) {
    return null;
  }
  const permissionMode = toPermissionMode(raw.permissionMode) ?? "ask";
  const assistantMessageId =
    asString(raw.assistantMessageId) ?? asString(raw.assistant_message_id);
  const model = asString(raw.model);
  const error = asString(raw.error);
  return {
    id,
    conversationId,
    userMessageId,
    assistantMessageId,
    agentId,
    model,
    permissionMode,
    status,
    error,
    text: typeof raw.text === "string" ? raw.text : "",
    tools: toToolCalls(raw.tools),
    plan: toPlanEntries(raw.plan),
    createdAt: asString(raw.createdAt) ?? asString(raw.created_at),
    updatedAt: asString(raw.updatedAt) ?? asString(raw.updated_at),
  };
}

export function toMessage(value: unknown): ChatMessage | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = asString(raw.id);
  const text = typeof raw.text === "string" ? raw.text : null;
  const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
  if (!id || text === null || !role) return null;
  return { id, role, text };
}

export function conversationKey(homeId: string, conversationId: string): string {
  return `${homeId}:${conversationId}`;
}

export function splitKey(key: string): { homeId: string; conversationId: string } | null {
  const at = key.indexOf(":");
  if (at <= 0 || at === key.length - 1) return null;
  return { homeId: key.slice(0, at), conversationId: key.slice(at + 1) };
}

/** Depth-first order, keeping the store's creation order among siblings. */
export function conversationTree(conversations: readonly Conversation[]): ConversationNode[] {
  const byParent = new Map<string | null, Conversation[]>();
  const ids = new Set(conversations.map((item) => item.id));
  for (const conversation of conversations) {
    const parent = conversation.parentId && ids.has(conversation.parentId) ? conversation.parentId : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(conversation);
    byParent.set(parent, siblings);
  }
  const nodes: ConversationNode[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number, parentTitle: string | null) => {
    for (const conversation of byParent.get(parentId) ?? []) {
      if (seen.has(conversation.id)) continue;
      seen.add(conversation.id);
      nodes.push({ conversation, depth, parentTitle });
      walk(conversation.id, depth + 1, conversation.title);
    }
  };
  walk(null, 0, null);
  // A cycle or a dangling parent sorts after the roots rather than vanishing.
  for (const conversation of conversations) {
    if (!seen.has(conversation.id)) {
      nodes.push({ conversation, depth: 0, parentTitle: null });
    }
  }
  return nodes;
}

export function isAncestor(
  conversations: readonly Conversation[],
  ancestorId: string,
  candidateId: string,
): boolean {
  let cursor = conversations.find((item) => item.id === candidateId) ?? null;
  const guard = new Set<string>();
  while (cursor?.parentId) {
    if (guard.has(cursor.parentId)) return false;
    if (cursor.parentId === ancestorId) return true;
    guard.add(cursor.parentId);
    cursor = conversations.find((item) => item.id === cursor?.parentId) ?? null;
  }
  return false;
}

/** Newest conversation first for a home, by creation time then store order. */
export function newestFirst(conversations: readonly Conversation[]): Conversation[] {
  return conversations
    .map((conversation, index) => ({ conversation, index }))
    .sort((a, b) => {
      const left = a.conversation.createdAt ?? "";
      const right = b.conversation.createdAt ?? "";
      if (left !== right) return right.localeCompare(left);
      return b.index - a.index;
    })
    .map((item) => item.conversation);
}

/**
 * Server messages plus local user echoes that the server has not shown yet.
 * Each echo only looks at server messages after the baseline recorded when it
 * was sent, so an older message with the same text never hides it.
 */
export function mergeWithPending(
  server: readonly ChatMessage[],
  pending: readonly PendingMessage[],
): ChatMessage[] {
  if (pending.length === 0) return server.slice();
  const used = new Set<number>();
  const merged = server.slice();
  for (const echo of pending) {
    let matched = false;
    for (let index = Math.max(0, echo.baseline); index < server.length; index += 1) {
      if (used.has(index)) continue;
      const message = server[index];
      if (message.role === "user" && message.text === echo.text) {
        used.add(index);
        matched = true;
        break;
      }
    }
    if (!matched) {
      merged.push({ id: echo.id, role: "user", text: echo.text, pending: true });
    }
  }
  return merged;
}

/** Where the re-entry marker goes: the first message the person had not seen. */
export function reentryIndex(seenCount: number, messages: readonly ChatMessage[]): number {
  if (seenCount < 0) return messages.length;
  return Math.min(seenCount, messages.length);
}

export function titleFromText(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (!line) return t("branch.untitledIdea");
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
}

export function contextMessages(
  messages: readonly ChatMessage[],
  ids: readonly string[],
): { picked: ChatMessage[]; missing: number } {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const picked: ChatMessage[] = [];
  let missing = 0;
  for (const id of ids) {
    const message = byId.get(id);
    if (message) picked.push(message);
    else missing += 1;
  }
  return { picked, missing };
}

/** Applies a tool snapshot by callId: unknown calls append, known calls update in place. */
export function mergeToolCall(
  tools: readonly ToolCall[],
  update: ToolCall,
): ToolCall[] {
  const index = tools.findIndex((tool) => tool.callId === update.callId);
  if (index < 0) return [...tools, update];
  return tools.map((tool, at) => {
    if (at !== index) return tool;
    return {
      ...tool,
      title: update.title,
      ...(update.kind !== undefined ? { kind: update.kind } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.details !== undefined ? { details: update.details } : {}),
    };
  });
}
/** Adds or refreshes a permission request; a duplicate keeps its pending state. */
export function upsertPermissionPrompt(
  prompts: readonly PermissionPrompt[],
  incoming: {
    requestId: string;
    title: string;
    kind?: string;
    details?: string;
    diffs?: PermissionDiff[];
    locations?: PermissionLocation[];
    options: PermissionOption[];
  },
): PermissionPrompt[] {
  const preview = {
    ...(incoming.kind ? { kind: incoming.kind } : {}),
    ...(incoming.details ? { details: incoming.details } : {}),
    ...(incoming.diffs && incoming.diffs.length > 0 ? { diffs: incoming.diffs } : {}),
    ...(incoming.locations && incoming.locations.length > 0
      ? { locations: incoming.locations }
      : {}),
  };
  const index = prompts.findIndex((prompt) => prompt.requestId === incoming.requestId);
  if (index < 0) {
    return [
      ...prompts,
      {
        requestId: incoming.requestId,
        title: incoming.title,
        ...preview,
        options: incoming.options,
        busy: false,
        pendingOptionId: null,
        error: null,
      },
    ];
  }
  return prompts.map((prompt, at) =>
    at === index
      ? { ...prompt, title: incoming.title, ...preview, options: incoming.options }
      : prompt,
  );
}
export function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

export function hostOf(url: string): string {
  const trimmed = url.trim();
  const withoutScheme = trimmed.replace(/^[a-z]+:\/\//i, "");
  return withoutScheme.split(/[/?#]/, 1)[0] || trimmed;
}

export function elapsedLabel(startedAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

export function dedupeMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  const result: ChatMessage[] = [];
  for (const message of messages) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    result.push(message);
  }
  return result;
}

// ------------------------------------------------- attention & branch merges

export type InstructionStatus =
  | "waitingMachine"
  | "needsHuman"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";
export type InstructionReason =
  | "conditionsPending"
  | "dependencyFailed"
  | "permissionRequired"
  | "retryPending"
  | "running"
  | "retryExhausted"
  | "cancelled";
export type AcceptanceState = "none" | "passed" | "failed" | "stale";
export type DependencyStatus = "pending" | "satisfied" | "failed";

export interface InstructionDependency {
  kind: "condition" | "instruction";
  key?: string;
  instructionId?: string;
}

export interface DependencyStateView {
  kind: "condition" | "instruction";
  key?: string;
  instructionId?: string;
  status: DependencyStatus;
  detail: string | null;
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
}

/** The scheduler's read model, mapped from the camelCase `attention.list` wire shape. */
export interface InstructionView {
  id: string;
  homeId: string;
  title: string;
  description: string | null;
  requiredCapability: string | null;
  status: InstructionStatus;
  waitingOn: "human" | "machine" | null;
  reason: InstructionReason | null;
  detail: string | null;
  neededCapability: string | null;
  availableActions: string[];
  maxAttempts: number;
  attempts: number;
  attemptsRemaining: number;
  dependencies: InstructionDependency[];
  dependencyStates: DependencyStateView[];
  acceptanceCriteria: AcceptanceCriterion[];
  acceptanceState: AcceptanceState;
  specVersion: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  cancelledAt: number | null;
}

export interface AttentionCounts {
  needsHuman: number;
  machine: number;
  settled: number;
}

export interface AttentionSnapshot {
  homeId: string;
  needsHuman: InstructionView[];
  machine: InstructionView[];
  settled: InstructionView[];
  counts: AttentionCounts;
}

/** A persisted merge of one branch's conclusion into its parent conversation. */
export interface ConversationMerge {
  id: string;
  sourceId: string;
  targetId: string;
  summary: string;
  messageIds: string[];
  createdAt: string;
}

const INSTRUCTION_STATUSES: readonly string[] = [
  "waitingMachine",
  "needsHuman",
  "ready",
  "running",
  "completed",
  "failed",
  "cancelled",
];
const INSTRUCTION_REASONS: readonly string[] = [
  "conditionsPending",
  "dependencyFailed",
  "permissionRequired",
  "retryPending",
  "running",
  "retryExhausted",
  "cancelled",
];
const ACCEPTANCE_STATES: readonly string[] = ["none", "passed", "failed", "stale"];
const DEPENDENCY_STATUSES: readonly string[] = ["pending", "satisfied", "failed"];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function asTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toDependency(value: unknown): InstructionDependency | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (raw.kind === "condition") {
    const key = asNullableString(raw.key);
    return key ? { kind: "condition", key } : null;
  }
  if (raw.kind === "instruction") {
    const instructionId = asNullableString(raw.instructionId);
    return instructionId ? { kind: "instruction", instructionId } : null;
  }
  return null;
}

function toDependencyState(value: unknown): DependencyStateView | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (typeof raw.status !== "string" || !DEPENDENCY_STATUSES.includes(raw.status)) return null;
  const detail = asNullableString(raw.detail);
  if (raw.kind === "condition") {
    const key = asNullableString(raw.key);
    if (!key) return null;
    return { kind: "condition", key, status: raw.status as DependencyStatus, detail };
  }
  if (raw.kind === "instruction") {
    const instructionId = asNullableString(raw.instructionId);
    if (!instructionId) return null;
    return { kind: "instruction", instructionId, status: raw.status as DependencyStatus, detail };
  }
  return null;
}

function toCriterion(value: unknown): AcceptanceCriterion | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (typeof raw.id !== "string" || typeof raw.description !== "string") return null;
  if (!raw.id.trim() || !raw.description.trim()) return null;
  return { id: raw.id, description: raw.description };
}

/** Maps one `InstructionView` from `attention.list` / `instructions.*`; invalid records are dropped. */
export function toInstruction(value: unknown, fallbackHomeId = ""): InstructionView | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asNullableString(raw.id);
  if (!id || typeof raw.title !== "string") return null;
  if (typeof raw.status !== "string" || !INSTRUCTION_STATUSES.includes(raw.status)) return null;
  const reason =
    typeof raw.reason === "string" && INSTRUCTION_REASONS.includes(raw.reason)
      ? (raw.reason as InstructionReason)
      : null;
  const waitingOn = raw.waitingOn === "human" || raw.waitingOn === "machine" ? raw.waitingOn : null;
  const acceptanceState: AcceptanceState =
    typeof raw.acceptanceState === "string" && ACCEPTANCE_STATES.includes(raw.acceptanceState)
      ? (raw.acceptanceState as AcceptanceState)
      : "none";
  const rawMaxAttempts = asCount(raw.maxAttempts, 1);
  const maxAttempts = Math.max(1, rawMaxAttempts);
  const attempts = asCount(raw.attempts, 0);
  const dependencies: InstructionDependency[] = [];
  for (const item of Array.isArray(raw.dependencies) ? raw.dependencies : []) {
    const parsed = toDependency(item);
    if (parsed) dependencies.push(parsed);
  }
  const dependencyStates: DependencyStateView[] = [];
  for (const item of Array.isArray(raw.dependencyStates) ? raw.dependencyStates : []) {
    const parsed = toDependencyState(item);
    if (parsed) dependencyStates.push(parsed);
  }
  const acceptanceCriteria: AcceptanceCriterion[] = [];
  for (const item of Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : []) {
    const parsed = toCriterion(item);
    if (parsed) acceptanceCriteria.push(parsed);
  }
  return {
    id,
    homeId: asNullableString(raw.homeId) ?? fallbackHomeId,
    title: raw.title,
    description: asNullableString(raw.description),
    requiredCapability: asNullableString(raw.requiredCapability),
    status: raw.status as InstructionStatus,
    waitingOn,
    reason,
    detail: asNullableString(raw.detail),
    neededCapability: asNullableString(raw.neededCapability),
    availableActions: asStringArray(raw.availableActions),
    maxAttempts,
    attempts,
    attemptsRemaining: asCount(raw.attemptsRemaining, Math.max(0, maxAttempts - attempts)),
    dependencies,
    dependencyStates,
    acceptanceCriteria,
    acceptanceState,
    specVersion: asCount(raw.specVersion, 0),
    lastError: asNullableString(raw.lastError),
    createdAt: asTimestamp(raw.createdAt) ?? 0,
    updatedAt: asTimestamp(raw.updatedAt) ?? 0,
    completedAt: asTimestamp(raw.completedAt),
    cancelledAt: asTimestamp(raw.cancelledAt),
  };
}

/** Maps `attention.list`; returns null when the response is not the expected grouped shape. */
export function toAttention(value: unknown, fallbackHomeId = ""): AttentionSnapshot | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (!Array.isArray(raw.needsHuman) || !Array.isArray(raw.machine) || !Array.isArray(raw.settled)) {
    return null;
  }
  const mapGroup = (items: unknown[]): InstructionView[] | null => {
    const parsed: InstructionView[] = [];
    for (const item of items) {
      const instruction = toInstruction(item, fallbackHomeId);
      if (!instruction) return null;
      parsed.push(instruction);
    }
    return parsed;
  };
  const needsHuman = mapGroup(raw.needsHuman);
  const machine = mapGroup(raw.machine);
  const settled = mapGroup(raw.settled);
  if (!needsHuman || !machine || !settled) return null;
  const countsRaw = asRecord(raw.counts);
  return {
    homeId: asNullableString(raw.homeId) ?? fallbackHomeId,
    needsHuman,
    machine,
    settled,
    counts: {
      needsHuman: asCount(countsRaw?.needsHuman, needsHuman.length),
      machine: asCount(countsRaw?.machine, machine.length),
      settled: asCount(countsRaw?.settled, settled.length),
    },
  };
}

export function instructionGroup(status: InstructionStatus): "needsHuman" | "machine" | "settled" {
  if (status === "needsHuman") return "needsHuman";
  if (status === "completed" || status === "failed" || status === "cancelled") return "settled";
  return "machine";
}

const HUMAN_RANK: Record<string, number> = { dependencyFailed: 0, permissionRequired: 1 };

/** Applies one fresh backend instruction view to a snapshot, regrouping it by status. */
export function withInstruction(snapshot: AttentionSnapshot, instruction: InstructionView): AttentionSnapshot {
  const needsHuman = snapshot.needsHuman.filter((item) => item.id !== instruction.id);
  const machine = snapshot.machine.filter((item) => item.id !== instruction.id);
  const settled = snapshot.settled.filter((item) => item.id !== instruction.id);
  const group = instructionGroup(instruction.status);
  if (group === "needsHuman") needsHuman.push(instruction);
  else if (group === "machine") machine.push(instruction);
  else settled.unshift(instruction);
  needsHuman.sort(
    (left, right) =>
      (HUMAN_RANK[left.reason ?? ""] ?? 2) - (HUMAN_RANK[right.reason ?? ""] ?? 2) ||
      left.createdAt - right.createdAt,
  );
  return {
    ...snapshot,
    needsHuman,
    machine,
    settled,
    counts: {
      needsHuman: needsHuman.length,
      machine: machine.length,
      settled: settled.length,
    },
  };
}

export function findInstruction(snapshot: AttentionSnapshot | null, id: string): InstructionView | null {
  if (!snapshot) return null;
  return (
    snapshot.needsHuman.find((item) => item.id === id) ??
    snapshot.machine.find((item) => item.id === id) ??
    snapshot.settled.find((item) => item.id === id) ??
    null
  );
}

/** Converts the directive dialog's line-per-criterion text into real criteria input. */
export function criteriaFromLines(text: string): AcceptanceCriterion[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((description, index) => ({ id: `criterion-${index + 1}`, description }));
}

/** Maps one `conversations.merge` value. */
export function toMerge(value: unknown): ConversationMerge | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asNullableString(raw.id);
  const sourceId = asNullableString(raw.sourceId);
  const targetId = asNullableString(raw.targetId);
  if (!id || !sourceId || !targetId || typeof raw.summary !== "string") return null;
  const createdAt =
    typeof raw.createdAt === "string"
      ? raw.createdAt
      : typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? new Date(raw.createdAt).toISOString()
        : "";
  return {
    id,
    sourceId,
    targetId,
    summary: raw.summary,
    messageIds: asStringArray(raw.messageIds),
    createdAt,
  };
}

/** Maps the `{ merges: [...] }` response of `conversations.merges`; null if malformed. */
export function toMergeList(value: unknown): ConversationMerge[] | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.merges)) return null;
  const list: ConversationMerge[] = [];
  for (const item of raw.merges) {
    const merge = toMerge(item);
    if (!merge) return null;
    list.push(merge);
  }
  return list;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
}

export interface WorkspaceListing {
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFile {
  path: string;
  text: string;
  truncated: boolean;
  /** Opaque snapshot used by workspace.write to reject stale saves. */
  revision: string | null;
}

export interface GitChange {
  path: string;
  status: string;
  /** True when the change is staged in the index (porcelain X column). */
  staged: boolean;
  /** True when the working tree differs from the index (porcelain Y column). */
  unstaged: boolean;
}

export interface GitStatus {
  isGit: boolean;
  branch: string | null;
  hasUpstream: boolean;
  ahead: number;
  behind: number;
  files: GitChange[];
}

export interface GitDiff {
  path: string | null;
  patch: string;
  truncated: boolean;
}

export interface GitBranch {
  name: string;
  current: boolean;
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  main: boolean;
  current: boolean;
}

export interface PrCheckContext {
  name: string;
  state: "pending" | "failing" | "successful" | "skipped";
  raw: string;
}

export interface PrReasons {
  code: string;
  message: string;
}

export interface PrStatus {
  available: boolean;
  provider: string;
  detail?: string;
  repository: string | null;
  branch: string | null;
  number: number | null;
  title: string | null;
  body: string | null;
  baseRefName: string | null;
  author: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  commitList: { oid: string; subject: string }[];
  files: { path: string; additions: number; deletions: number; changeType: string }[];
  url: string | null;
  mergeState: string;
  mergeable: boolean | null;
  reviewDecision: string | null;
  reasons: PrReasons[];
  headOid: string | null;
  checks: {
    pending: number;
    failing: number;
    successful: number;
    skipped: number;
    total: number;
    contexts: PrCheckContext[];
  };
}

export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitCommitDiff {
  hash: string;
  patch: string;
  truncated: boolean;
}

export function toWorkspaceListing(value: unknown): WorkspaceListing | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.path !== "string" || !Array.isArray(raw.entries)) return null;
  const entries: WorkspaceEntry[] = [];
  for (const item of raw.entries) {
    const entry = asRecord(item);
    if (!entry || typeof entry.name !== "string" || typeof entry.path !== "string") return null;
    if (entry.kind !== "dir" && entry.kind !== "file") return null;
    entries.push({ name: entry.name, path: entry.path, kind: entry.kind });
  }
  return { path: raw.path, entries, truncated: raw.truncated === true };
}

export interface WorkspaceIndex {
  files: WorkspaceEntry[];
  truncated: boolean;
  nextOffset: number | null;
  total: number;
}

export interface MessageSearchHit {
  conversationId: string;
  messageId: string;
  title: string;
  role: string;
  snippet: string;
}

export function toMessageSearchHits(value: unknown): MessageSearchHit[] | null {
  if (!Array.isArray(value)) return null;
  const hits: MessageSearchHit[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (
      !raw ||
      typeof raw.conversationId !== "string" ||
      typeof raw.messageId !== "string" ||
      typeof raw.title !== "string" ||
      typeof raw.role !== "string" ||
      typeof raw.snippet !== "string"
    ) {
      return null;
    }
    hits.push({
      conversationId: raw.conversationId,
      messageId: raw.messageId,
      title: raw.title,
      role: raw.role,
      snippet: raw.snippet,
    });
  }
  return hits;
}

export interface WorkspaceSearchResult {
  path: string;
  name: string;
  line: number;
  text: string;
}

export interface WorkspaceSearch {
  results: WorkspaceSearchResult[];
  truncated: boolean;
}

export function toWorkspaceIndex(value: unknown): WorkspaceIndex | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.files)) return null;
  const files: WorkspaceEntry[] = [];
  for (const item of raw.files) {
    const entry = asRecord(item);
    if (!entry || typeof entry.name !== "string" || typeof entry.path !== "string") return null;
    files.push({ name: entry.name, path: entry.path, kind: "file" });
  }
  const nextOffset = raw.nextOffset;
  if (nextOffset !== undefined && nextOffset !== null && (typeof nextOffset !== "number" || !Number.isSafeInteger(nextOffset) || nextOffset <= 0)) return null;
  const total = typeof raw.total === "number" ? raw.total : files.length;
  if (!Number.isSafeInteger(total) || total < files.length) return null;
  return { files, truncated: raw.truncated === true, nextOffset: typeof nextOffset === "number" ? nextOffset : null, total };
}

export function toWorkspaceSearch(value: unknown): WorkspaceSearch | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.results)) return null;
  const results: WorkspaceSearchResult[] = [];
  for (const item of raw.results) {
    const result = asRecord(item);
    if (
      !result ||
      typeof result.path !== "string" ||
      typeof result.name !== "string" ||
      typeof result.line !== "number" ||
      typeof result.text !== "string"
    ) {
      return null;
    }
    results.push({
      path: result.path,
      name: result.name,
      line: result.line,
      text: result.text,
    });
  }
  return { results, truncated: raw.truncated === true };
}

export function toWorkspaceFile(value: unknown): WorkspaceFile | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.path !== "string" || typeof raw.text !== "string") return null;
  return {
    path: raw.path,
    text: raw.text,
    truncated: raw.truncated === true,
    revision: typeof raw.revision === "string" ? raw.revision : null,
  };
}

export function toGitStatus(value: unknown): GitStatus | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.isGit !== "boolean") return null;
  const branch = raw.branch === null ? null : typeof raw.branch === "string" ? raw.branch : null;
  const files: GitChange[] = [];
  if (Array.isArray(raw.files)) {
    for (const item of raw.files) {
      const file = asRecord(item);
      if (!file || typeof file.path !== "string" || typeof file.status !== "string") continue;
      // Older daemons omit the staged/unstaged flags; treat such entries as
      // unstaged working-tree changes (matching porcelain's Y-column default).
      const staged = typeof file.staged === "boolean" ? file.staged : false;
      const unstaged = typeof file.unstaged === "boolean" ? file.unstaged : !staged;
      files.push({ path: file.path, status: file.status, staged, unstaged });
    }
  }
  return {
    isGit: raw.isGit,
    branch,
    hasUpstream: typeof raw.hasUpstream === "boolean" ? raw.hasUpstream : true,
    ahead: typeof raw.ahead === "number" ? raw.ahead : 0,
    behind: typeof raw.behind === "number" ? raw.behind : 0,
    files,
  };
}

export function toGitBranches(value: unknown): GitBranch[] | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.branches)) return null;
  const branches: GitBranch[] = [];
  for (const item of raw.branches) {
    const branch = asRecord(item);
    if (!branch || typeof branch.name !== "string" || branch.name.length === 0) return null;
    branches.push({ name: branch.name, current: branch.current === true });
  }
  return branches;
}

export function toPrStatus(value: unknown): PrStatus | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.available !== "boolean" || typeof raw.provider !== "string") return null;
  const checksRaw = asRecord(raw.checks);
  const contexts: PrCheckContext[] = [];
  for (const item of Array.isArray(checksRaw?.contexts) ? checksRaw!.contexts : []) {
    const entry = asRecord(item);
    if (!entry || typeof entry.name !== "string") continue;
    const state = entry.state;
    if (state !== "pending" && state !== "failing" && state !== "successful" && state !== "skipped") continue;
    contexts.push({ name: entry.name, state, raw: typeof entry.raw === "string" ? entry.raw : state });
  }
  const reasons: PrReasons[] = [];
  for (const item of Array.isArray(raw.reasons) ? raw.reasons : []) {
    const entry = asRecord(item);
    if (!entry) continue;
    reasons.push({
      code: typeof entry.code === "string" ? entry.code : "reason",
      message: typeof entry.message === "string" ? entry.message : "",
    });
  }
  const number = typeof raw.number === "number" && Number.isInteger(raw.number) ? raw.number : null;
  return {
    available: raw.available,
    provider: raw.provider,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    repository: typeof raw.repository === "string" ? raw.repository : null,
    branch: typeof raw.branch === "string" ? raw.branch : null,
    number,
    title: typeof raw.title === "string" ? raw.title : null,
    body: typeof raw.body === "string" ? raw.body : null,
    baseRefName: typeof raw.baseRefName === "string" ? raw.baseRefName : null,
    author: typeof raw.author === "string" ? raw.author : null,
    additions: typeof raw.additions === "number" ? raw.additions : 0,
    deletions: typeof raw.deletions === "number" ? raw.deletions : 0,
    changedFiles: typeof raw.changedFiles === "number" ? raw.changedFiles : 0,
    commits: typeof raw.commits === "number" ? raw.commits : 0,
    commitList: Array.isArray(raw.commitList)
      ? raw.commitList.flatMap((item) => {
          const entry = asRecord(item);
          return entry && typeof entry.oid === "string" && typeof entry.subject === "string"
            ? [{ oid: entry.oid, subject: entry.subject }]
            : [];
        })
      : [],
    files: Array.isArray(raw.files)
      ? raw.files.flatMap((item) => {
          const entry = asRecord(item);
          return entry && typeof entry.path === "string"
            ? [{
                path: entry.path,
                additions: typeof entry.additions === "number" ? entry.additions : 0,
                deletions: typeof entry.deletions === "number" ? entry.deletions : 0,
                changeType: typeof entry.changeType === "string" ? entry.changeType : "",
              }]
            : [];
        })
      : [],
    url: typeof raw.url === "string" ? raw.url : null,
    mergeState: typeof raw.mergeState === "string" ? raw.mergeState : "unknown",
    mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
    reviewDecision: typeof raw.reviewDecision === "string" ? raw.reviewDecision : null,
    reasons,
    headOid: typeof raw.headOid === "string" ? raw.headOid : null,
    checks: {
      pending: typeof checksRaw?.pending === "number" ? checksRaw.pending : 0,
      failing: typeof checksRaw?.failing === "number" ? checksRaw.failing : 0,
      successful: typeof checksRaw?.successful === "number" ? checksRaw.successful : 0,
      skipped: typeof checksRaw?.skipped === "number" ? checksRaw.skipped : 0,
      total: typeof checksRaw?.total === "number" ? checksRaw.total : contexts.length,
      contexts,
    },
  };
}

export function toGitWorktrees(value: unknown): GitWorktree[] | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.worktrees)) return null;
  const worktrees: GitWorktree[] = [];
  for (const item of raw.worktrees) {
    const entry = asRecord(item);
    if (!entry || typeof entry.path !== "string" || entry.path.length === 0) return null;
    worktrees.push({
      path: entry.path,
      head: typeof entry.head === "string" ? entry.head : null,
      branch: typeof entry.branch === "string" ? entry.branch : null,
      detached: entry.detached === true,
      main: entry.main === true,
      current: entry.current === true,
    });
  }
  return worktrees;
}

export function toGitLog(value: unknown): GitCommit[] | null {
  const raw = asRecord(value);
  if (!raw || !Array.isArray(raw.commits)) return null;
  const commits: GitCommit[] = [];
  for (const item of raw.commits) {
    const commit = asRecord(item);
    if (
      !commit ||
      typeof commit.hash !== "string" ||
      typeof commit.short !== "string" ||
      typeof commit.subject !== "string" ||
      typeof commit.author !== "string" ||
      typeof commit.date !== "string"
    ) {
      return null;
    }
    commits.push({
      hash: commit.hash,
      short: commit.short,
      subject: commit.subject,
      author: commit.author,
      date: commit.date,
    });
  }
  return commits;
}

export function toGitCommitDiff(value: unknown): GitCommitDiff | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.hash !== "string" || typeof raw.patch !== "string") return null;
  return { hash: raw.hash, patch: raw.patch, truncated: raw.truncated === true };
}

export function toGitDiff(value: unknown): GitDiff | null {
  const raw = asRecord(value);
  if (!raw || typeof raw.patch !== "string") return null;
  const path = raw.path === null || typeof raw.path === "string" ? raw.path : null;
  return { path, patch: raw.patch, truncated: raw.truncated === true };
}
