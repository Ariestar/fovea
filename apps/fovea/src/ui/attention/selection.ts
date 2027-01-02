import { conversationKey } from "../../model";
import type { ChatMessage, InstructionView, PersistedRun, RunDigest } from "../../model";
import type { FoveaStore } from "../../store";

export type AttentionSourceKind = "instruction" | "permission" | "run" | "directive";

export interface AttentionPermission {
  workspaceId: string;
  conversationId: string;
  runId: string;
  requestId: string;
  conversationTitle: string;
  title: string;
  agentName: string;
}

/** A decision or completed result shown in the left attention queue. */
export interface AttentionEntry {
  /** Stable identity for tests and list keys. */
  id: string;
  /** Versioned preference key: a changed condition or result becomes a fresh entry. */
  versionKey: string;
  kind: "decision" | "result";
  sourceKind: AttentionSourceKind;
  instructionId?: string;
  permission?: AttentionPermission;
  conversationId?: string;
  messageId?: string | null;
  title: string;
  context: string;
  summary?: string;
  reason: string;
  deadline: number;
  updatedAt: number;
  count?: number;
  readKeys?: string[];
}

export interface PermissionEntry {
  requestId: string;
  conversationTitle: string;
  title: string;
  workspaceId?: string;
  conversationId?: string;
  runId?: string;
  agentName?: string;
}

type Outcome = RunDigest & Pick<PersistedRun, "status"> & Partial<Pick<PersistedRun, "createdAt" | "error">>;

export interface RunOutcomeInput {
  conversationId: string;
  conversationTitle: string;
  projectName: string | null;
  agentNames: Record<string, string>;
  messages: ChatMessage[];
  runs: Outcome[];
}

export const attentionPageSize = 3;

function instructionVersion(item: InstructionView): string {
  return `v${item.specVersion}:${item.status}:${item.updatedAt}:${item.reason ?? ""}`;
}

function runVersion(run: Outcome): string {
  return `result:run:${run.id}@${run.updatedAt ?? run.createdAt ?? "unknown"}`;
}

function runUpdatedAt(run: Outcome): number {
  const raw = run.updatedAt ?? run.createdAt;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function excerpt(value: string | null | undefined): string | null {
  const clean = value?.replace(/\s+/g, " ").trim() ?? "";
  if (!clean) return null;
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

function isDeferred(
  entry: Pick<AttentionEntry, "id" | "versionKey">,
  deferred: Record<string, number>,
  now: number,
): boolean {
  return (deferred[entry.versionKey] ?? 0) > now || (deferred[entry.id] ?? 0) > now;
}

function sortDecisions(entries: AttentionEntry[]): void {
  entries.sort((left, right) => {
    if (left.reason === "dependencyFailed" && right.reason !== "dependencyFailed") return -1;
    if (right.reason === "dependencyFailed" && left.reason !== "dependencyFailed") return 1;
    const leftDeadline = Number.isFinite(left.deadline) ? left.deadline : Number.MAX_SAFE_INTEGER;
    const rightDeadline = Number.isFinite(right.deadline) ? right.deadline : Number.MAX_SAFE_INTEGER;
    return leftDeadline - rightDeadline;
  });
}

function sortResults(entries: AttentionEntry[]): void {
  entries.sort((left, right) => right.updatedAt - left.updatedAt || right.deadline - left.deadline);
}

/**
 * Builds the bounded attention model. Running machine tasks never become
 * attention. Completed real Runs collapse into one entry per conversation;
 * scheduler results remain individual entries. Read state and deferral are
 * both versioned, so a changed result or condition becomes visible again.
 */
export function attentionModel(input: {
  now: number;
  needsHuman: InstructionView[];
  permissions: PermissionEntry[];
  settled: InstructionView[];
  runs?: RunOutcomeInput[];
  deadlines: Record<string, number>;
  deferred: Record<string, number>;
  read: string[];
}): {
  decisions: AttentionEntry[];
  results: AttentionEntry[];
  deferred: AttentionEntry[];
  totalDecisions: number;
  totalResults: number;
} {
  const decisions: AttentionEntry[] = [];
  const deferredDecisions: AttentionEntry[] = [];
  for (const prompt of input.permissions) {
    const id = `permission:${prompt.requestId}`;
    const permission: AttentionPermission | undefined =
      prompt.workspaceId && prompt.conversationId && prompt.runId
        ? {
            workspaceId: prompt.workspaceId,
            conversationId: prompt.conversationId,
            runId: prompt.runId,
            requestId: prompt.requestId,
            conversationTitle: prompt.conversationTitle,
            title: prompt.title,
            agentName: prompt.agentName ?? "",
          }
        : undefined;
    const entry: AttentionEntry = {
      id,
      versionKey: `${id}@${prompt.runId ?? "run"}:${prompt.title}`,
      kind: "decision",
      sourceKind: "permission",
      ...(permission ? { permission } : {}),
      ...(prompt.conversationId ? { conversationId: prompt.conversationId } : {}),
      title: prompt.title,
      context: prompt.conversationTitle,
      reason: "permission",
      deadline: Number.POSITIVE_INFINITY,
      updatedAt: 0,
    };
    if (isDeferred(entry, input.deferred, input.now)) deferredDecisions.push(entry);
    else decisions.push(entry);
  }
  for (const item of input.needsHuman) {
    if (item.status !== "needsHuman") continue;
    const id = `instruction:${item.id}`;
    const entry: AttentionEntry = {
      id,
      versionKey: `${id}@${instructionVersion(item)}`,
      kind: "decision",
      sourceKind: "instruction",
      instructionId: item.id,
      title: item.title,
      context: item.requiredCapability ?? item.detail ?? "",
      ...(item.detail ? { summary: excerpt(item.detail) ?? item.detail } : {}),
      reason: item.reason ?? "decision",
      deadline: input.deadlines[item.id] ?? Number.POSITIVE_INFINITY,
      updatedAt: item.updatedAt,
    };
    if (isDeferred(entry, input.deferred, input.now)) deferredDecisions.push(entry);
    else decisions.push(entry);
  }
  sortDecisions(decisions);
  sortDecisions(deferredDecisions);

  const results: AttentionEntry[] = [];
  const deferredResults: AttentionEntry[] = [];
  for (const item of input.settled) {
    if (item.status !== "completed") continue;
    const id = `result:${item.id}`;
    const versionKey = `${id}@${instructionVersion(item)}`;
    const legacyRead = item.specVersion <= 1 && input.read.includes(id);
    if (input.read.includes(versionKey) || legacyRead) continue;
    const entry: AttentionEntry = {
      id,
      versionKey,
      kind: "result",
      sourceKind: "directive",
      instructionId: item.id,
      title: item.title,
      context: item.detail ?? "",
      ...(item.detail ? { summary: excerpt(item.detail) ?? item.detail } : {}),
      reason: "completed",
      deadline: item.completedAt ?? item.updatedAt,
      updatedAt: item.completedAt ?? item.updatedAt,
      readKeys: [versionKey],
    };
    if (isDeferred(entry, input.deferred, input.now)) deferredResults.push(entry);
    else results.push(entry);
  }

  for (const group of input.runs ?? []) {
    const unread = group.runs
      .filter((run) => run.status === "completed")
      .filter((run) => !input.read.includes(runVersion(run)))
      .sort((left, right) => runUpdatedAt(right) - runUpdatedAt(left));
    if (unread.length === 0) continue;
    const latest = unread[0];
    const latestMessage = latest.assistantMessageId
      ? group.messages.find((message) => message.id === latest.assistantMessageId)
      : null;
    const summary =
      excerpt(latest.text) ??
      excerpt(latestMessage?.text) ??
      excerpt(latest.error) ??
      null;
    const agent = group.agentNames[latest.agentId] ?? latest.agentId;
    const keys = unread.map(runVersion).sort();
    const id = `result:runs:${group.conversationId}`;
    const entry: AttentionEntry = {
      id,
      versionKey: `${id}@${keys.join("+")}`,
      kind: "result",
      sourceKind: "run",
      conversationId: group.conversationId,
      messageId: latest.assistantMessageId ?? latest.userMessageId,
      title: group.conversationTitle,
      context: [group.projectName, agent].filter(Boolean).join(" · "),
      ...(summary ? { summary } : {}),
      reason: "runCompleted",
      deadline: runUpdatedAt(latest),
      updatedAt: runUpdatedAt(latest),
      count: unread.length,
      readKeys: keys,
    };
    if (isDeferred(entry, input.deferred, input.now)) deferredResults.push(entry);
    else results.push(entry);
  }
  sortResults(results);
  sortResults(deferredResults);

  return {
    decisions,
    results,
    deferred: [...deferredDecisions, ...deferredResults],
    totalDecisions: decisions.length,
    totalResults: results.length,
  };
}

/** Collects real persisted Run outcomes for the open workspace. */
export function runOutcomeInputs(store: FoveaStore): RunOutcomeInput[] {
  const home = store.workspaceId();
  if (!home) return [];
  const conversations = store.conversations();
  if (conversations.length === 0) return [];
  const projects = new Map(store.projects().map((project) => [project.id, project.name]));
  const agents = new Map(store.agents().map((agent) => [agent.id, agent.name]));
  const persisted = store.persistedRuns();
  const summaries = new Map<string, Outcome[]>();
  for (const digest of store.attention()?.results ?? []) {
    const list = summaries.get(digest.conversationId) ?? [];
    list.push({...digest, status: "completed"});
    summaries.set(digest.conversationId, list);
  }
  const inputs: RunOutcomeInput[] = [];
  for (const conversation of conversations) {
    const loaded = persisted[conversationKey(home, conversation.id)] ?? [];
    const recent = summaries.get(conversation.id) ?? [];
    const runs = [...new Map([...recent, ...loaded].map((run) => [run.id, run])).values()];
    if (!runs.some((run) => run.status === "completed")) continue;
    inputs.push({
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      projectName: conversation.projectId ? projects.get(conversation.projectId) ?? null : null,
      agentNames: Object.fromEntries(
        runs.map((run) => [run.agentId, agents.get(run.agentId) ?? run.agentId]),
      ),
      messages: store.messagesFor(home, conversation.id),
      runs,
    });
  }
  return inputs;
}
