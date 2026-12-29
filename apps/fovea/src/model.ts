import type { PermissionMode } from "./transport";
/** Pure data shapes and derivations; no signals, sockets or rendering here. */

export interface HomeInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  homeId?: string;
  /** Model reported by `agents.list`; absent when the backend does not say. */
  model?: string;
  /** Permission policy reported by `agents.list`; absent when undeclared. */
  permissionMode?: PermissionMode;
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
/** A permission request waiting in the active run; answers are per requestId. */
export interface PermissionPrompt {
  requestId: string;
  title: string;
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
  return {
    id,
    title,
    parentId: asString(raw.parent_line_id) ?? asString(raw.parentId),
    contextMessageIds: asStringArray(raw.selected_message_ids ?? raw.selectedMessageIds),
    createdAt: asString(raw.created_at) ?? asString(raw.createdAt),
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
  return {
    id,
    name,
    ...(homeId ? { homeId } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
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
  if (!line) return "新想法";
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
  incoming: { requestId: string; title: string; options: PermissionOption[] },
): PermissionPrompt[] {
  const index = prompts.findIndex((prompt) => prompt.requestId === incoming.requestId);
  if (index < 0) {
    return [
      ...prompts,
      {
        requestId: incoming.requestId,
        title: incoming.title,
        options: incoming.options,
        busy: false,
        pendingOptionId: null,
        error: null,
      },
    ];
  }
  return prompts.map((prompt, at) =>
    at === index
      ? { ...prompt, title: incoming.title, options: incoming.options }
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
