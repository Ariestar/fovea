import { parsePermissionOptions, parsePlanEntries } from "./records";
import {
  asCount,
  asOptionalString,
  asNonEmptyString as asString,
  asRecord,
  asStringArray,
  asTimestamp,
} from "./validation";
import { t } from "nsh/i18n";
/** Pure data shapes and derivations; no signals, sockets or rendering here. */

export interface AgentInfo {
  adapter?: string;
  id: string;
  name: string;
  workspaceId?: string;
  /** Model reported by `agents.list`; absent when the backend does not say. */
  model?: string;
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
export type ReferenceAccess = "read_only" | "writable";

export interface ProjectReference {
  projectId: string;
  access: ReferenceAccess;
}

export function parseProjectReferences(value: unknown): ProjectReference[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const result: ProjectReference[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw) return null;
    const projectId = asString(raw.projectId);
    const access = raw.access;
    if (!projectId || (access !== "read_only" && access !== "writable") || seen.has(projectId)) return null;
    seen.add(projectId);
    result.push({ projectId, access });
  }
  return result;
}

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
  referenceProjects?: ProjectReference[];
  agentId?: string;
  model?: string;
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
  status: PersistedRunStatus;
  error: string | null;
  text: string;
  tools: ToolCall[];
  plan: PlanEntry[] | null;
  createdAt: string | null;
  updatedAt: string | null;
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
  workspaceId: string;
  conversationId: string;
  agentId: string;
  agentName: string;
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
  if (raw.parent_line_id !== null && typeof raw.parent_line_id !== "string") return null;
  if (!Array.isArray(raw.selected_message_ids) || raw.selected_message_ids.some((item) => typeof item !== "string")) {
    return null;
  }
  const createdAt = asString(raw.created_at);
  if (!createdAt) return null;
  const optionalString = (key: string): string | undefined | null => {
    const item = raw[key];
    if (item === undefined || item === null) return undefined;
    return typeof item === "string" ? item : null;
  };
  const projectId = optionalString("projectId");
  const worktreePath = optionalString("worktreePath");
  const worktreeBranch = optionalString("worktreeBranch");
  const referenceProjects = parseProjectReferences(raw.referenceProjects);
  if (referenceProjects === null) return null;
  const agentId = optionalString("agentId");
  const model = optionalString("model");
  if (
    projectId === null ||
    worktreePath === null ||
    worktreeBranch === null ||
    agentId === null ||
    model === null
  ) {
    return null;
  }
  let workspaceGeneration: number | undefined;
  if (raw.workspaceGeneration !== undefined) {
    if (typeof raw.workspaceGeneration !== "number" || !Number.isSafeInteger(raw.workspaceGeneration) || raw.workspaceGeneration < 0) {
      return null;
    }
    workspaceGeneration = raw.workspaceGeneration;
  }
  return {
    id,
    title,
    parentId: raw.parent_line_id,
    contextMessageIds: raw.selected_message_ids as string[],
    createdAt,
    ...(projectId ? { projectId } : {}),
    ...(workspaceGeneration !== undefined ? { workspaceGeneration } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(referenceProjects.length ? { referenceProjects } : {}),
    ...(agentId ? { agentId } : {}),
    ...(model ? { model } : {}),
  };
}

export function toAgent(value: unknown): AgentInfo | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = asString(raw.id);
  const name = asString(raw.name);
  if (!id || !name) return null;
  const workspaceId = asString(raw.workspaceId);
  const model = asString(raw.model);
  const workspaceRaw = asRecord(raw.workspace);
  const workspaceName = workspaceRaw ? asString(workspaceRaw.name) : null;
  const workspacePath = workspaceRaw ? asString(workspaceRaw.path) : null;
  const projectId = asString(raw.projectId);
  const executable = asString(raw.executable);
  const args = Array.isArray(raw.args) ? asStringArray(raw.args) : undefined;
  const createdAt = asString(raw.createdAt);
  return {
    id,
    name,
    ...(workspaceId ? { workspaceId } : {}),
    ...(model ? { model } : {}),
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
  referenceProjects: ProjectReference[];
  agentId: string | null;
  model: string | null;
}

export function toScopeFields(value: unknown): ScopeFields {
  const raw = asRecord(value);
  if (!raw) throw new Error("invalid scope fields");
  const references = parseProjectReferences(raw.referenceProjects);
  if (references === null) throw new Error("invalid scope referenceProjects");
  return {
    workspaceGeneration: readWorkspaceGeneration(raw.workspaceGeneration),
    projectId: asString(raw.projectId),
    worktreePath: asString(raw.worktreePath),
    worktreeBranch: asString(raw.worktreeBranch),
    referenceProjects: references,
    agentId: asString(raw.agentId),
    model: asString(raw.model),
  };
}

export function toProject(value: unknown): ProjectInfo | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asString(raw.id);
  const name = asString(raw.name);
  const path = asString(raw.path);
  if (!id || !name || !path) return null;
  const createdAt = asString(raw.createdAt);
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

export function toToolCalls(value: unknown): ToolCall[] | null {
  if (!Array.isArray(value)) return null;
  const tools: ToolCall[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw) return null;
    const callId = asString(raw.callId);
    if (!callId || typeof raw.title !== "string") return null;
    const kind = asOptionalString(raw.kind);
    const status = asOptionalString(raw.status);
    const details = asOptionalString(raw.details);
    if (kind === undefined || status === undefined || details === undefined) return null;
    tools.push({
      callId,
      title: raw.title,
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(details ? { details } : {}),
    });
  }
  return tools;
}

export function toPlanEntries(value: unknown): PlanEntry[] | null {
  const parsed = parsePlanEntries(value);
  return parsed.ok ? parsed.value : null;
}

export function toPermissionSnapshots(value: unknown): PermissionPrompt[] | null {
  if (!Array.isArray(value)) return null;
  const prompts: PermissionPrompt[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    if (!raw) return null;
    const requestId = asString(raw.requestId);
    const title = asString(raw.title);
    if (!requestId || !title) return null;
    const parsedOptions = parsePermissionOptions(raw.options);
    if (!parsedOptions.ok) return null;
    const kind = asOptionalString(raw.kind);
    const details = asOptionalString(raw.details);
    if (kind === undefined || details === undefined) return null;
    if (raw.diffs !== undefined && raw.diffs !== null && !Array.isArray(raw.diffs)) return null;
    if (raw.locations !== undefined && raw.locations !== null && !Array.isArray(raw.locations)) return null;
    const diffs: PermissionDiff[] = [];
    for (const item of (raw.diffs as unknown[] | null | undefined) ?? []) {
      const parsed = toPermissionDiff(item);
      if (!parsed) return null;
      diffs.push(parsed);
    }
    const locations: PermissionLocation[] = [];
    for (const item of (raw.locations as unknown[] | null | undefined) ?? []) {
      const parsed = toPermissionLocation(item);
      if (!parsed) return null;
      locations.push(parsed);
    }
    prompts.push({
      requestId,
      title,
      ...(kind ? { kind } : {}),
      ...(details ? { details } : {}),
      ...(diffs.length > 0 ? { diffs } : {}),
      ...(locations.length > 0 ? { locations } : {}),
      options: parsedOptions.value,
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
  const conversationId = asString(raw.conversationId);
  const userMessageId = asString(raw.userMessageId);
  const agentId = asString(raw.agentId);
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
  const assistantMessageId =
    raw.assistantMessageId === null ? null : asString(raw.assistantMessageId);
  const model = raw.model === null ? null : asString(raw.model);
  const error = raw.error === null ? null : asString(raw.error);
  const text = typeof raw.text === "string" ? raw.text : null;
  const createdAt = asString(raw.createdAt);
  const updatedAt = asString(raw.updatedAt);
  if (
    assistantMessageId === undefined ||
    model === undefined ||
    error === undefined ||
    text === null ||
    !Array.isArray(raw.tools) ||
    !(raw.plan === null || Array.isArray(raw.plan)) ||
    !createdAt ||
    !updatedAt
  ) {
    return null;
  }
  const tools = toToolCalls(raw.tools);
  const plan = raw.plan === null ? null : toPlanEntries(raw.plan);
  if (!tools || (raw.plan !== null && plan === null)) return null;
  return {
    id,
    conversationId,
    userMessageId,
    assistantMessageId,
    agentId,
    model,
    status,
    error,
    text,
    tools,
    plan,
    createdAt,
    updatedAt,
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

export function conversationKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`;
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
export interface CriterionResultView {
  criterionId: string;
  passed: boolean;
}

export interface AcceptanceRecordView {
  id: number;
  instructionId: string;
  specVersion: number;
  artifactId: string;
  version: number;
  digest: string;
  passed: boolean;
  results: CriterionResultView[];
  evidence: unknown;
  verifiedBy: string;
  createdAt: number;
}

export interface ArtifactView {
  artifactId: string;
  version: number;
  digest: string;
  contentRef: string | null;
  instructionId: string | null;
  createdAt: number;
}

export interface InstructionView {
  id: string;
  workspaceId: string;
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
  outputArtifact: ArtifactView | null;
  latestAcceptance: AcceptanceRecordView | null;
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

export interface RunDigestEvidence {
  total: number;
  completed: number;
  failed: number;
  hasPatch: boolean;
}

export type RunDigest = Pick<PersistedRun, "id" | "conversationId" | "userMessageId" | "assistantMessageId" | "agentId" | "text" | "updatedAt"> & {
  evidence?: RunDigestEvidence;
};

export interface AttentionHorizon {
  workspaceId: string;
  returnAt: string;
  reserveSeconds: number;
  intent: string | null;
  createdAt: string;
}

export interface AttentionSnapshot {
  results?: RunDigest[];
  workspaceId: string;
  needsHuman: InstructionView[];
  machine: InstructionView[];
  settled: InstructionView[];
  counts: AttentionCounts;
  horizon: AttentionHorizon | null;
}

/** Maps the workspace attention horizon from `attention.list` or horizon RPCs. */
export function toHorizon(value: unknown): AttentionHorizon | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const workspaceId = asString(raw.workspaceId);
  const returnAt = asString(raw.returnAt);
  const createdAt = asString(raw.createdAt);
  if (!workspaceId || !returnAt || !createdAt) return null;
  if (!Number.isFinite(Date.parse(returnAt)) || !Number.isFinite(Date.parse(createdAt))) return null;
  if (
    typeof raw.reserveSeconds !== "number" ||
    !Number.isInteger(raw.reserveSeconds) ||
    raw.reserveSeconds < 0 ||
    raw.reserveSeconds > 86_400
  ) {
    return null;
  }
  if (raw.intent !== null && typeof raw.intent !== "string") return null;
  return {
    workspaceId,
    returnAt,
    reserveSeconds: raw.reserveSeconds,
    intent: raw.intent,
    createdAt,
  };
}

/** Formats a local wall-clock `HH:mm` label. */
export function formatClock(value: string | number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Parses an optional `HH:mm` local return time into the next ISO occurrence. */
export function parseReturnTime(text: string, now = Date.now()): string | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  const date = new Date(now);
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  return date.toISOString();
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


function toDependency(value: unknown): InstructionDependency | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (raw.kind === "condition") {
    const key = asString(raw.key);
    return key ? { kind: "condition", key } : null;
  }
  if (raw.kind === "instruction") {
    const instructionId = asString(raw.instructionId);
    return instructionId ? { kind: "instruction", instructionId } : null;
  }
  return null;
}

function toDependencyState(value: unknown): DependencyStateView | null {
  const raw = asRecord(value);
  if (!raw) return null;
  if (typeof raw.status !== "string" || !DEPENDENCY_STATUSES.includes(raw.status)) return null;
  const detail = asString(raw.detail);
  if (raw.kind === "condition") {
    const key = asString(raw.key);
    if (!key) return null;
    return { kind: "condition", key, status: raw.status as DependencyStatus, detail };
  }
  if (raw.kind === "instruction") {
    const instructionId = asString(raw.instructionId);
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

function toArtifactView(value: unknown): ArtifactView | null | undefined {
  if (value === null) return null;
  const raw = asRecord(value);
  if (!raw) return undefined;
  const artifactId = asString(raw.artifactId);
  const digest = asString(raw.digest);
  if (!artifactId || !digest) return undefined;
  if (
    typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1 ||
    typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)
  ) return undefined;
  const contentRef = raw.contentRef === null ? null : asString(raw.contentRef);
  const instructionId = raw.instructionId === null ? null : asString(raw.instructionId);
  if (contentRef === undefined || instructionId === undefined) return undefined;
  return {
    artifactId,
    version: raw.version,
    digest,
    contentRef,
    instructionId,
    createdAt: raw.createdAt,
  };
}

function toAcceptanceRecordView(value: unknown): AcceptanceRecordView | null | undefined {
  if (value === null) return null;
  const raw = asRecord(value);
  if (!raw) return undefined;
  const instructionId = asString(raw.instructionId);
  const artifactId = asString(raw.artifactId);
  const digest = asString(raw.digest);
  const verifiedBy = asString(raw.verifiedBy);
  if (!instructionId || !artifactId || !digest || !verifiedBy || !Array.isArray(raw.results)) return undefined;
  if (
    typeof raw.id !== "number" || !Number.isSafeInteger(raw.id) ||
    typeof raw.specVersion !== "number" || !Number.isSafeInteger(raw.specVersion) ||
    typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) ||
    typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt) ||
    typeof raw.passed !== "boolean"
  ) return undefined;
  const results: CriterionResultView[] = [];
  for (const item of raw.results) {
    const row = asRecord(item);
    const criterionId = row ? asString(row.criterionId) : null;
    if (!row || !criterionId || typeof row.passed !== "boolean") return undefined;
    results.push({ criterionId, passed: row.passed });
  }
  return {
    id: raw.id,
    instructionId,
    specVersion: raw.specVersion,
    artifactId,
    version: raw.version,
    digest,
    passed: raw.passed,
    results,
    evidence: raw.evidence ?? null,
    verifiedBy,
    createdAt: raw.createdAt,
  };
}

/** Maps one `InstructionView` from `attention.list` / `instructions.*`; invalid records are dropped. */
export function toInstruction(value: unknown): InstructionView | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = asString(raw.id);
  const workspaceId = asString(raw.workspaceId);
  if (!id || !workspaceId || typeof raw.title !== "string") return null;
  if (typeof raw.status !== "string" || !INSTRUCTION_STATUSES.includes(raw.status)) return null;
  const reason =
    raw.reason === null
      ? null
      : typeof raw.reason === "string" && INSTRUCTION_REASONS.includes(raw.reason)
        ? (raw.reason as InstructionReason)
        : undefined;
  if (reason === undefined) return null;
  const waitingOn =
    raw.waitingOn === null
      ? null
      : raw.waitingOn === "human" || raw.waitingOn === "machine"
        ? raw.waitingOn
        : undefined;
  if (waitingOn === undefined) return null;
  const acceptanceState =
    typeof raw.acceptanceState === "string" && ACCEPTANCE_STATES.includes(raw.acceptanceState)
      ? (raw.acceptanceState as AcceptanceState)
      : null;
  if (acceptanceState === null) return null;
  const outputArtifact = toArtifactView(raw.outputArtifact);
  const latestAcceptance = toAcceptanceRecordView(raw.latestAcceptance);
  if (outputArtifact === undefined || latestAcceptance === undefined) return null;
  const rawMaxAttempts = asCount(raw.maxAttempts);
  const attempts = asCount(raw.attempts);
  const attemptsRemaining = asCount(raw.attemptsRemaining);
  const specVersion = asCount(raw.specVersion);
  const createdAt = asTimestamp(raw.createdAt);
  const updatedAt = asTimestamp(raw.updatedAt);
  const completedAt = raw.completedAt === null ? null : asTimestamp(raw.completedAt);
  const cancelledAt = raw.cancelledAt === null ? null : asTimestamp(raw.cancelledAt);
  if (
    rawMaxAttempts === null ||
    attempts === null ||
    attemptsRemaining === null ||
    specVersion === null ||
    createdAt === null ||
    updatedAt === null ||
    completedAt === undefined ||
    cancelledAt === undefined
  ) {
    return null;
  }
  const description = asOptionalString(raw.description);
  const requiredCapability = asOptionalString(raw.requiredCapability);
  const detail = asOptionalString(raw.detail);
  const neededCapability = asOptionalString(raw.neededCapability);
  const lastError = asOptionalString(raw.lastError);
  if (
    description === undefined ||
    requiredCapability === undefined ||
    detail === undefined ||
    neededCapability === undefined ||
    lastError === undefined
  ) {
    return null;
  }
  if (!Array.isArray(raw.availableActions) || raw.availableActions.some((item) => typeof item !== "string")) {
    return null;
  }
  if (!Array.isArray(raw.dependencies) || !Array.isArray(raw.dependencyStates) || !Array.isArray(raw.acceptanceCriteria)) {
    return null;
  }
  const dependencies: InstructionDependency[] = [];
  for (const item of raw.dependencies) {
    const parsed = toDependency(item);
    if (!parsed) return null;
    dependencies.push(parsed);
  }
  const dependencyStates: DependencyStateView[] = [];
  for (const item of raw.dependencyStates) {
    const parsed = toDependencyState(item);
    if (!parsed) return null;
    dependencyStates.push(parsed);
  }
  const acceptanceCriteria: AcceptanceCriterion[] = [];
  for (const item of raw.acceptanceCriteria) {
    const parsed = toCriterion(item);
    if (!parsed) return null;
    acceptanceCriteria.push(parsed);
  }
  return {
    id,
    workspaceId,
    title: raw.title,
    description,
    requiredCapability,
    status: raw.status as InstructionStatus,
    waitingOn,
    reason,
    detail,
    neededCapability,
    availableActions: raw.availableActions as string[],
    maxAttempts: rawMaxAttempts,
    attempts,
    attemptsRemaining,
    dependencies,
    dependencyStates,
    acceptanceCriteria,
    acceptanceState,
    outputArtifact,
    latestAcceptance,
    specVersion,
    lastError,
    createdAt,
    updatedAt,
    completedAt,
    cancelledAt,
  };
}

/** Maps `attention.list`; returns null when the response is not the expected grouped shape. */
export function toAttention(value: unknown): AttentionSnapshot | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const workspaceId = asString(raw.workspaceId);
  if (!workspaceId) return null;
  if (!Array.isArray(raw.needsHuman) || !Array.isArray(raw.machine) || !Array.isArray(raw.settled)) {
    return null;
  }
  const mapGroup = (items: unknown[]): InstructionView[] | null => {
    const parsed: InstructionView[] = [];
    for (const item of items) {
      const instruction = toInstruction(item);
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
  if (!countsRaw) return null;
  const needsHumanCount = asCount(countsRaw.needsHuman);
  const machineCount = asCount(countsRaw.machine);
  const settledCount = asCount(countsRaw.settled);
  if (needsHumanCount === null || machineCount === null || settledCount === null) return null;
  const results: RunDigest[] = [];
  if (raw.results !== undefined) {
    if (!Array.isArray(raw.results)) return null;
    for (const entry of raw.results) {
      const row = asRecord(entry);
      if (!row || typeof row.id !== "string" || !row.id || typeof row.conversationId !== "string" ||
        typeof row.userMessageId !== "string" || typeof row.assistantMessageId !== "string" ||
        typeof row.agentId !== "string" || typeof row.text !== "string" || typeof row.updatedAt !== "string") return null;
      let evidence: RunDigestEvidence | undefined;
      if (row.evidence !== undefined && row.evidence !== null) {
        const rawEvidence = asRecord(row.evidence);
        if (!rawEvidence || typeof rawEvidence.total !== "number" ||
          typeof rawEvidence.completed !== "number" || typeof rawEvidence.failed !== "number" ||
          typeof rawEvidence.hasPatch !== "boolean") return null;
        evidence = {
          total: rawEvidence.total,
          completed: rawEvidence.completed,
          failed: rawEvidence.failed,
          hasPatch: rawEvidence.hasPatch,
        };
      }
      results.push({ id: row.id, conversationId: row.conversationId, userMessageId: row.userMessageId,
        assistantMessageId: row.assistantMessageId, agentId: row.agentId, text: row.text, updatedAt: row.updatedAt,
        ...(evidence ? { evidence } : {}) });
    }
  }
  const horizon = raw.horizon === null ? null : toHorizon(raw.horizon);
  if (raw.horizon !== null && horizon?.workspaceId !== workspaceId) return null;
  return {
    ...(results.length ? { results } : {}),
    workspaceId,
    needsHuman,
    machine,
    settled,
    counts: {
      needsHuman: needsHumanCount,
      machine: machineCount,
      settled: settledCount,
    },
    horizon,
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
  const id = asString(raw.id);
  const sourceId = asString(raw.sourceId);
  const targetId = asString(raw.targetId);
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
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  commits: number | null;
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
  if (raw.branch !== null && typeof raw.branch !== "string") return null;
  if (typeof raw.hasUpstream !== "boolean") return null;
  const ahead = asCount(raw.ahead);
  const behind = asCount(raw.behind);
  if (ahead === null || behind === null || !Array.isArray(raw.files)) return null;
  const files: GitChange[] = [];
  for (const item of raw.files) {
    const file = asRecord(item);
    if (!file || typeof file.path !== "string" || typeof file.status !== "string" ||
        typeof file.staged !== "boolean" || typeof file.unstaged !== "boolean") return null;
    files.push({ path: file.path, status: file.status, staged: file.staged, unstaged: file.unstaged });
  }
  return {
    isGit: raw.isGit,
    branch: raw.branch,
    hasUpstream: raw.hasUpstream,
    ahead,
    behind,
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
  if (!raw.available) {
    if (typeof raw.detail !== "string") return null;
    return {
      available: false,
      provider: raw.provider,
      detail: raw.detail,
      repository: null,
      branch: null,
      number: null,
      title: null,
      body: null,
      baseRefName: null,
      author: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      commits: null,
      commitList: [],
      files: [],
      url: null,
      mergeState: "unavailable",
      mergeable: null,
      reviewDecision: null,
      reasons: [],
      headOid: null,
      checks: { pending: 0, failing: 0, successful: 0, skipped: 0, total: 0, contexts: [] },
    };
  }
  const optionalString = (key: string): string | null | undefined => {
    const item = raw[key];
    if (item === undefined || item === null) return null;
    return typeof item === "string" ? item : undefined;
  };
  const optionalCount = (key: string): number | null | undefined => {
    const item = raw[key];
    if (item === undefined || item === null) return null;
    return asCount(item) ?? undefined;
  };
  const repository = optionalString("repository");
  const branch = optionalString("branch");
  const title = optionalString("title");
  const body = optionalString("body");
  const baseRefName = optionalString("baseRefName");
  const author = optionalString("author");
  const url = optionalString("url");
  const headOid = optionalString("headOid");
  const reviewDecision = optionalString("reviewDecision");
  const additions = optionalCount("additions");
  const deletions = optionalCount("deletions");
  const changedFiles = optionalCount("changedFiles");
  const commits = optionalCount("commits");
  if (repository === undefined || branch === undefined || title === undefined ||
      body === undefined || baseRefName === undefined || author === undefined ||
      url === undefined || headOid === undefined || reviewDecision === undefined ||
      additions === undefined || deletions === undefined || changedFiles === undefined ||
      commits === undefined) return null;
  const rawNumber = raw.number;
  const number = rawNumber === undefined || rawNumber === null ? null : asCount(rawNumber);
  if (number === null && rawNumber !== undefined && rawNumber !== null) return null;
  if (raw.mergeable !== undefined && raw.mergeable !== null && typeof raw.mergeable !== "boolean") return null;
  if (typeof raw.mergeState !== "string") return null;
  if (raw.detail !== undefined && raw.detail !== null && typeof raw.detail !== "string") return null;
  const commitItems = raw.commitList ?? [];
  if (!Array.isArray(commitItems)) return null;
  const commitList: PrStatus["commitList"] = [];
  for (const item of commitItems) {
    const entry = asRecord(item);
    if (!entry || typeof entry.oid !== "string" || typeof entry.subject !== "string") return null;
    commitList.push({ oid: entry.oid, subject: entry.subject });
  }
  const fileItems = raw.files ?? [];
  if (!Array.isArray(fileItems)) return null;
  const files: PrStatus["files"] = [];
  for (const item of fileItems) {
    const entry = asRecord(item);
    const fileAdditions = asCount(entry?.additions);
    const fileDeletions = asCount(entry?.deletions);
    if (!entry || typeof entry.path !== "string" || fileAdditions === null ||
        fileDeletions === null || typeof entry.changeType !== "string") return null;
    files.push({
      path: entry.path,
      additions: fileAdditions,
      deletions: fileDeletions,
      changeType: entry.changeType,
    });
  }
  if (!Array.isArray(raw.reasons)) return null;
  const rawReasons = raw.reasons;
  const reasons: PrReasons[] = [];
  for (const item of rawReasons) {
    const entry = asRecord(item);
    if (!entry || typeof entry.code !== "string" || typeof entry.message !== "string") return null;
    reasons.push({ code: entry.code, message: entry.message });
  }
  const checksRaw = asRecord(raw.checks);
  if (!checksRaw || !Array.isArray(checksRaw.contexts)) return null;
  const checkCounts = ["pending", "failing", "successful", "skipped", "total"] as const;
  const counts: Record<string, number> = {};
  for (const key of checkCounts) {
    const count = asCount(checksRaw[key]);
    if (count === null) return null;
    counts[key] = count;
  }
  const contexts: PrCheckContext[] = [];
  for (const item of checksRaw.contexts) {
    const entry = asRecord(item);
    if (!entry || typeof entry.name !== "string" ||
        typeof entry.raw !== "string" ||
        (entry.state !== "pending" && entry.state !== "failing" &&
         entry.state !== "successful" && entry.state !== "skipped")) return null;
    contexts.push({ name: entry.name, state: entry.state, raw: entry.raw });
  }
  return {
    available: raw.available,
    provider: raw.provider,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    repository,
    branch,
    number,
    title,
    body,
    baseRefName,
    author,
    additions,
    deletions,
    changedFiles,
    commits,
    commitList,
    files,
    url,
    mergeState: raw.mergeState,
    mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
    reviewDecision,
    reasons,
    headOid,
    checks: {
      pending: counts.pending,
      failing: counts.failing,
      successful: counts.successful,
      skipped: counts.skipped,
      total: counts.total,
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
