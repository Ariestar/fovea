import { conversationKey } from "../model";
import type { ChatMessage, InstructionView, PersistedRun } from "../model";
import type { FoveaStore } from "../store";
import { deriveInstructionEvidence, deriveRunEvidence, missingEvidenceLabels } from "./evidence";
import { buildInstructionGraph } from "./graph";
import { applyPolicy, horizonPhase } from "./policy";
import type {
  AttentionEntry,
  AttentionModelInput,
  AttentionModelResult,
  Outcome,
  ReentrySummary,
  RunOutcomeInput,
} from "./types";

export * from "./types";
export { attentionCostSeconds, attentionPreferenceFactor, emptyAttentionHistory, historyBucketKey, recordAttentionAction } from "./history";
export { buildInstructionGraph } from "./graph";
export { deriveInstructionEvidence, deriveRunEvidence } from "./evidence";
export {
  applyPolicy,
  applyMmrPenalty,
  DEFAULT_ATTENTION_BUDGET_SECONDS,
  groupDecisions,
  horizonPhase,
  orderKey,
  rankStable,
  selectWithinBudget,
} from "./policy";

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

export function attentionModel(input: AttentionModelInput): AttentionModelResult {
  const now = input.now;
  const horizon = input.horizon ?? null;
  const phase = horizonPhase(horizon, now);
  const since = horizon ? Date.parse(horizon.createdAt) : Number.NaN;
  const during = (time: number) =>
    Boolean(horizon) && Number.isFinite(since) && time >= since && time <= now;
  const allInstructions = new Map<string, InstructionView>();
  for (const item of [...input.needsHuman, ...(input.machine ?? []), ...input.settled]) {
    allInstructions.set(item.id, item);
  }
  const graph = buildInstructionGraph([...allInstructions.values()]);

  const decisions: AttentionEntry[] = [];
  const deferredDecisions: AttentionEntry[] = [];
  for (const prompt of input.permissions) {
    const id = `permission:${prompt.requestId}`;
    const permission = prompt.workspaceId && prompt.conversationId && prompt.runId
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
      decisionKey: `permission:${prompt.requestId}`,
      effects: {
        directlyUnblocks: permission ? [permission.conversationId] : [prompt.requestId],
        downstreamAffected: [],
        blockedWaiters: 1,
        deadlineAt: null,
        slackMs: null,
        missingEvidence: [],
        risk: 10,
      },
    };
    if (isDeferred(entry, input.deferred, now)) deferredDecisions.push(entry);
    else decisions.push(entry);
  }
  for (const item of input.needsHuman) {
    if (item.status !== "needsHuman") continue;
    const id = `instruction:${item.id}`;
    const effects = graph.effects(item.id);
    const deadline = input.deadlines[item.id] ?? Number.POSITIVE_INFINITY;
    const entry: AttentionEntry = {
      id,
      versionKey: `${id}@${instructionVersion(item)}`,
      kind: "decision",
      sourceKind: "instruction",
      instructionId: item.id,
      title: item.title,
      context: item.requiredCapability ?? item.neededCapability ?? item.detail ?? "",
      ...(item.detail ? { summary: excerpt(item.detail) ?? item.detail } : {}),
      reason: item.reason ?? "decision",
      deadline,
      updatedAt: item.updatedAt,
      decisionKey: graph.decisionKeyFor(item),
      effects: {
        ...effects,
        deadlineAt: Number.isFinite(deadline) ? deadline : null,
        slackMs: Number.isFinite(deadline) ? deadline - now : null,
        missingEvidence: [],
        risk: 0,
      },
    };
    if (isDeferred(entry, input.deferred, now)) deferredDecisions.push(entry);
    else decisions.push(entry);
  }

  let completed = 0;
  const results: AttentionEntry[] = [];
  const deferredResults: AttentionEntry[] = [];
  for (const item of input.settled) {
    if (item.status !== "completed") continue;
    const id = `result:${item.id}`;
    const versionKey = `${id}@${instructionVersion(item)}`;
    const legacyRead = item.specVersion <= 1 && input.read.includes(id);
    if (input.read.includes(versionKey) || legacyRead) continue;
    const evidence = deriveInstructionEvidence(item);
    const deadline = input.deadlines[item.id] ?? Number.POSITIVE_INFINITY;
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
      deadline,
      updatedAt: item.completedAt ?? item.updatedAt,
      readKeys: [versionKey],
      recent: during(item.completedAt ?? item.updatedAt),
      evidence,
      effects: {
        directlyUnblocks: [],
        downstreamAffected: [],
        blockedWaiters: 0,
        deadlineAt: Number.isFinite(deadline) ? deadline : null,
        slackMs: Number.isFinite(deadline) ? deadline - now : null,
        missingEvidence: missingEvidenceLabels(evidence),
        risk: 0,
      },
    };
    if (isDeferred(entry, input.deferred, now)) deferredResults.push(entry);
    else {
      results.push(entry);
      if (during(entry.updatedAt)) completed++;
    }
  }

  for (const group of input.runs ?? []) {
    const unread = group.runs
      .filter((run) => run.status === "completed")
      .filter((run) => !input.read.includes(runVersion(run)))
      .sort((left, right) => runUpdatedAt(right) - runUpdatedAt(left));
    if (unread.length === 0) continue;
    const latest = unread[0]!;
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
    const evidence = deriveRunEvidence(latest);
    const id = `result:runs:${group.conversationId}`;
    const updatedAt = runUpdatedAt(latest);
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
      deadline: Number.POSITIVE_INFINITY,
      updatedAt,
      count: unread.length,
      readKeys: keys,
      recent: during(updatedAt),
      evidence,
      effects: {
        directlyUnblocks: [],
        downstreamAffected: [],
        blockedWaiters: 0,
        deadlineAt: null,
        slackMs: null,
        missingEvidence: missingEvidenceLabels(evidence),
        risk: 0,
      },
    };
    if (isDeferred(entry, input.deferred, now)) deferredResults.push(entry);
    else {
      results.push(entry);
      if (horizon) completed += unread.filter((run) => during(runUpdatedAt(run))).length;
    }
  }

  const workspaceId = input.workspaceId ?? horizon?.workspaceId ?? "workspace";
  const applied = applyPolicy(decisions, results, {
    now,
    workspaceId,
    horizon,
    history: input.history,
    previousOrder: input.previousOrder,
    budgetSeconds: input.budgetSeconds,
  });
  const recentVisible = applied.results.filter((entry) => entry.recent);
  const reentry: ReentrySummary | null =
    horizon && phase !== "present"
      ? {
          since: horizon.createdAt,
          until: horizon.returnAt,
          intent: horizon.intent,
          conversations: new Set(
            recentVisible.map((entry) => entry.conversationId).filter((id): id is string => Boolean(id)),
          ).size,
          completed,
          recentRows: recentVisible.length,
          pendingDecisions: applied.decisions.length,
          pausedQueue: input.pausedQueue ?? 0,
          running: input.running ?? 0,
          latest: recentVisible[0] ?? null,
        }
      : null;
  return {
    decisions: applied.decisions,
    results: applied.results,
    deferred: [...deferredDecisions, ...deferredResults],
    totalDecisions: applied.decisions.length,
    totalResults: applied.results.length,
    phase,
    reentry,
    budget: applied.budget,
    order: applied.order,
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
    list.push({ ...digest, status: "completed" });
    summaries.set(digest.conversationId, list);
  }
  const inputs: RunOutcomeInput[] = [];
  for (const conversation of conversations) {
    const loaded = persisted[conversationKey(home, conversation.id)] ?? [];
    const recent = summaries.get(conversation.id) ?? [];
    const merged = new Map<string, Outcome>();
    for (const run of recent) merged.set(run.id, { ...run });
    for (const run of loaded) {
      const previous = merged.get(run.id);
      merged.set(run.id, {
        ...previous,
        ...run,
        ...(previous?.evidence ? { evidence: previous.evidence } : {}),
      });
    }
    const runs = [...merged.values()];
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
