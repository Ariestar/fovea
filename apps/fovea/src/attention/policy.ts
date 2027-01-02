import type { AttentionHorizon } from "../model";
import { mergeDependencyEffects } from "./graph";
import { attentionCostSeconds, attentionPreferenceFactor, historyBucketKey } from "./history";
import type {
  AttentionBudgetResult,
  AttentionEntry,
  AttentionExplanationKey,
  AttentionHistoryData,
  AttentionPriority,
  HorizonPhase,
} from "./types";

export const DEFAULT_ATTENTION_BUDGET_SECONDS = 120;
const HYSTERESIS_BUCKET = 10;

export interface PolicyContext {
  now: number;
  workspaceId: string;
  horizon: AttentionHorizon | null;
  history?: AttentionHistoryData;
  previousOrder?: string[];
  budgetSeconds?: number;
}

export function horizonPhase(horizon: AttentionHorizon | null, now: number): HorizonPhase {
  if (!horizon) return "present";
  const returnAt = Date.parse(horizon.returnAt);
  if (!Number.isFinite(returnAt)) return "present";
  return now >= returnAt ? "returned" : "away";
}

export function orderKey(entry: Pick<AttentionEntry, "id" | "versionKey">): string {
  return `${entry.id}::${entry.versionKey}`;
}

function localClock(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function fallbackCost(entry: Pick<AttentionEntry, "kind" | "sourceKind">): number {
  if (entry.kind === "decision") return entry.sourceKind === "permission" ? 20 : 30;
  return entry.sourceKind === "run" ? 30 : 25;
}

function unionStrings(values: (string[] | undefined)[]): string[] {
  const result = new Set<string>();
  for (const list of values) for (const value of list ?? []) result.add(value);
  return [...result].sort();
}

/** Collapses instructions that need the exact same human decision. */
export function groupDecisions(entries: AttentionEntry[]): AttentionEntry[] {
  const groups = new Map<string, AttentionEntry[]>();
  const order: string[] = [];
  for (const entry of entries) {
    const key = entry.decisionKey ?? `entry:${entry.id}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      order.push(key);
    }
    list.push(entry);
  }
  return order.map((key) => {
    const members = groups.get(key) ?? [];
    if (members.length <= 1) return members[0]!;
    const representative = members[0]!;
    const deadlines = members.map((member) => member.deadline).filter(Number.isFinite);
    const effects = mergeDependencyEffects(members);
    const combinedEffects = {
      ...effects,
      deadlineAt: deadlines.length > 0 ? Math.min(...deadlines) : null,
      slackMs: null,
      missingEvidence: unionStrings(members.map((member) => member.effects?.missingEvidence)),
      risk: Math.max(...members.map((member) => member.effects?.risk ?? 0)),
    };
    return {
      ...representative,
      id: `group:${key}`,
      versionKey: `group:${key}@${members.map((member) => member.versionKey).sort().join("|")}`,
      instructionId: undefined,
      permission: undefined,
      count: members.length,
      decisionKey: key,
      deadline: deadlines.length > 0 ? Math.min(...deadlines) : Number.POSITIVE_INFINITY,
      updatedAt: Math.max(...members.map((member) => member.updatedAt)),
      children: members,
      effects: combinedEffects,
    };
  });
}

function explanationFor(
  entry: AttentionEntry,
  ctx: PolicyContext,
  slackMs: number | null,
  phase: HorizonPhase,
): { key: AttentionExplanationKey; params: Record<string, string | number> } {
  const effects = entry.effects;
  if (entry.kind === "decision") {
    const direct = effects?.directlyUnblocks.length ?? 0;
    const downstream = effects?.downstreamAffected.length ?? 0;
    if (entry.deadline !== Number.POSITIVE_INFINITY && slackMs !== null) {
      if (slackMs <= 0) return { key: "deadlineOverdue", params: { minutes: Math.ceil(-slackMs / 60_000) } };
      const returnAt = ctx.horizon ? Date.parse(ctx.horizon.returnAt) : Number.NaN;
      if (phase === "away" && Number.isFinite(returnAt) && entry.deadline <= returnAt) {
        return { key: "horizonDeadline", params: { time: localClock(entry.deadline) } };
      }
      if (slackMs <= 30 * 60_000) {
        return { key: "deadlineSoon", params: { minutes: Math.max(1, Math.ceil(slackMs / 60_000)) } };
      }
    }
    if (entry.sourceKind === "permission") {
      return { key: "permissionBlocksRun", params: { count: direct || 1 } };
    }
    if (direct > 0 || downstream > 0) {
      return { key: "unblocks", params: { count: direct + downstream, direct, downstream } };
    }
    if (entry.reason === "dependencyFailed") return { key: "dependencyFailed", params: {} };
    if (entry.reason === "permissionRequired") {
      return { key: "capability", params: { capability: entry.context || "capability" } };
    }
    return { key: "needsDecision", params: {} };
  }
  const evidence = entry.evidence;
  if (evidence?.state === "failed") {
    return { key: "evidenceFailed", params: { count: evidence.failed + evidence.stale } };
  }
  if (evidence?.state === "incomplete") {
    return {
      key: "evidenceIncomplete",
      params: { count: evidence.missing + evidence.stale },
    };
  }
  if (evidence?.state === "unknown") return { key: "evidenceUnknown", params: {} };
  if (evidence?.state === "verified") return { key: "evidenceVerified", params: {} };
  return { key: "runResult", params: { count: entry.count ?? 1 } };
}

function evaluateSingle(
  entry: AttentionEntry,
  ctx: PolicyContext,
  phase: HorizonPhase,
  costOverride?: number,
): AttentionEntry {
  const bucket = historyBucketKey(ctx.workspaceId, entry);
  const effects = entry.effects;
  const direct = effects?.directlyUnblocks.length ?? 0;
  const downstream = effects?.downstreamAffected.length ?? 0;
  const evidence = entry.evidence;
  const deadline = Number.isFinite(entry.deadline) ? entry.deadline : null;
  const slackMs = deadline === null ? null : deadline - ctx.now;

  const base = entry.kind === "decision"
    ? entry.sourceKind === "permission"
      ? 30
      : entry.reason === "permissionRequired"
        ? 24
        : entry.reason === "dependencyFailed"
          ? 20
          : 16
    : 5;
  const blocking = entry.kind === "decision" ? Math.min(140, direct * 28) : 0;
  const downstreamFactor = entry.kind === "decision" ? Math.min(60, downstream * 5) : 0;
  let deadlineFactor = 0;
  if (slackMs !== null) {
    if (slackMs <= 0) deadlineFactor = 45;
    else if (slackMs <= 5 * 60_000) deadlineFactor = 28;
    else if (slackMs <= 30 * 60_000) deadlineFactor = 15;
    else if (slackMs <= 120 * 60_000) deadlineFactor = 6;
    if (phase === "away" && ctx.horizon) {
      const returnAt = Date.parse(ctx.horizon.returnAt);
      if (Number.isFinite(returnAt) && deadline !== null && deadline <= returnAt && slackMs > 0) {
        deadlineFactor += 12;
      }
    }
  }
  const horizonFactor = entry.kind === "decision" && phase === "away" && (effects?.blockedWaiters ?? 0) > 0
    ? Math.min(20, 6 + (effects?.blockedWaiters ?? 0) * 2)
    : 0;
  let risk = entry.kind === "decision"
    ? (entry.sourceKind === "permission" ? 10 : entry.reason === "dependencyFailed" ? 6 : 4)
    : 0;
  risk += effects?.risk ?? 0;
  let evidenceFactor = 0;
  if (entry.kind === "result" && evidence) {
    if (evidence.state === "failed") evidenceFactor = 25 + Math.min(10, evidence.failed * 2);
    else if (evidence.state === "incomplete") evidenceFactor = 18 + Math.min(10, evidence.missing * 2);
    else if (evidence.state === "unknown") evidenceFactor = 10;
    else evidenceFactor = 2;
  }
  const preference = attentionPreferenceFactor(ctx.history, bucket);
  const rawValue = base + blocking + downstreamFactor + deadlineFactor + horizonFactor + risk + evidenceFactor;
  const value = Math.round(rawValue * preference * 100) / 100;
  const costSeconds = costOverride ?? attentionCostSeconds(ctx.history, bucket, fallbackCost(entry));
  const factors = {
    base,
    blocking,
    downstream: downstreamFactor,
    deadline: deadlineFactor,
    horizon: horizonFactor,
    risk,
    evidence: evidenceFactor,
    preference,
  };
  const explanation = explanationFor(entry, ctx, slackMs, phase);
  return {
    ...entry,
    priority: {
      value,
      costSeconds,
      ratio: Math.round((value / Math.max(1, costSeconds)) * 1000) / 1000,
      bucket: Math.floor(value / HYSTERESIS_BUCKET),
      factors,
      explanationKey: explanation.key,
      explanationParams: explanation.params,
    },
  };
}

function textTokens(entry: AttentionEntry): Set<string> {
  const text = `${entry.title} ${entry.summary ?? ""}`.toLowerCase();
  return new Set(text.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 2));
}

function similarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** MMR-style penalty: near-duplicate results keep their identity but yield priority. */
export function applyMmrPenalty(entries: AttentionEntry[]): AttentionEntry[] {
  const sorted = entries.slice().sort((left, right) =>
    (right.priority?.value ?? 0) - (left.priority?.value ?? 0) ||
    orderKey(left).localeCompare(orderKey(right))
  );
  const selected: { tokens: Set<string>; value: number }[] = [];
  const adjusted = new Map<string, AttentionEntry>();
  for (const entry of sorted) {
    const tokens = textTokens(entry);
    let maxSimilarity = 0;
    for (const prior of selected) {
      if (prior.value >= (entry.priority?.value ?? 0)) maxSimilarity = Math.max(maxSimilarity, similarity(tokens, prior.tokens));
    }
    if (maxSimilarity >= 0.5 && entry.priority) {
      const value = Math.round(entry.priority.value * (1 - 0.2 * maxSimilarity) * 100) / 100;
      adjusted.set(entry.id, {
        ...entry,
        priority: {
          ...entry.priority,
          value,
          ratio: Math.round((value / Math.max(1, entry.priority.costSeconds)) * 1000) / 1000,
          bucket: Math.floor(value / HYSTERESIS_BUCKET),
        },
      });
    } else {
      adjusted.set(entry.id, entry);
    }
    selected.push({ tokens, value: entry.priority?.value ?? 0 });
  }
  return entries.map((entry) => adjusted.get(entry.id) ?? entry);
}

function evaluateTree(entry: AttentionEntry, ctx: PolicyContext, phase: HorizonPhase): AttentionEntry {
  if (!entry.children || entry.children.length === 0) return evaluateSingle(entry, ctx, phase);
  const children = entry.children.map((child) => evaluateTree(child, ctx, phase));
  const cost = Math.max(...children.map((child) => child.priority?.costSeconds ?? fallbackCost(child)));
  return evaluateSingle({ ...entry, children }, ctx, phase, cost);
}

/** Rank with a hysteresis bucket: minor score changes keep the previous order. */
export function rankStable(entries: AttentionEntry[], previousOrder?: string[]): AttentionEntry[] {
  const previous = new Map((previousOrder ?? []).map((key, index) => [key, index]));
  return entries.slice().sort((left, right) => {
    const leftPriority = left.priority!;
    const rightPriority = right.priority!;
    if (leftPriority.bucket !== rightPriority.bucket) return rightPriority.bucket - leftPriority.bucket;
    const leftPrevious = previous.get(orderKey(left));
    const rightPrevious = previous.get(orderKey(right));
    if (leftPrevious !== undefined && rightPrevious !== undefined && leftPrevious !== rightPrevious) {
      return leftPrevious - rightPrevious;
    }
    if (leftPrevious !== undefined && rightPrevious === undefined) return -1;
    if (leftPrevious === undefined && rightPrevious !== undefined) return 1;
    if (leftPriority.value !== rightPriority.value) return rightPriority.value - leftPriority.value;
    if (leftPriority.ratio !== rightPriority.ratio) return rightPriority.ratio - leftPriority.ratio;
    const leftDeadline = Number.isFinite(left.deadline) ? left.deadline : Number.MAX_SAFE_INTEGER;
    const rightDeadline = Number.isFinite(right.deadline) ? right.deadline : Number.MAX_SAFE_INTEGER;
    if (leftDeadline !== rightDeadline) return leftDeadline - rightDeadline;
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    return orderKey(left).localeCompare(orderKey(right));
  });
}

/** 0-1 knapsack over a fixed attention budget, maximizing expected intervention value. */
export function selectWithinBudget(
  entries: AttentionEntry[],
  budgetSeconds: number,
): AttentionBudgetResult {
  const limitSeconds = Math.max(0, Math.floor(budgetSeconds));
  const items = entries.filter((entry) => entry.priority && entry.priority.value > 0);
  const capacity = Math.max(0, limitSeconds);
  const values = new Array<number>(capacity + 1).fill(0);
  const take: boolean[][] = items.map(() => new Array<boolean>(capacity + 1).fill(false));
  for (let index = 0; index < items.length; index += 1) {
    const cost = Math.max(1, Math.round(items[index]!.priority!.costSeconds));
    const value = items[index]!.priority!.value;
    for (let available = capacity; available >= cost; available -= 1) {
      const candidate = values[available - cost]! + value;
      if (candidate > values[available]! + 1e-9) {
        values[available] = candidate;
        take[index]![available] = true;
      }
    }
  }
  const chosen = new Set<string>();
  let remaining = capacity;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (take[index]![remaining]) {
      chosen.add(items[index]!.id);
      remaining -= Math.max(1, Math.round(items[index]!.priority!.costSeconds));
    }
  }
  const selectedIds = items.filter((entry) => chosen.has(entry.id)).map((entry) => entry.id);
  const skippedIds = items.filter((entry) => !chosen.has(entry.id)).map((entry) => entry.id);
  const usedSeconds = items
    .filter((entry) => chosen.has(entry.id))
    .reduce((sum, entry) => sum + Math.max(1, Math.round(entry.priority!.costSeconds)), 0);
  return { limitSeconds, usedSeconds, selectedIds, skippedIds };
}

export interface PolicyResult {
  decisions: AttentionEntry[];
  results: AttentionEntry[];
  budget: AttentionBudgetResult;
  order: string[];
}

export function applyPolicy(
  decisions: AttentionEntry[],
  results: AttentionEntry[],
  ctx: PolicyContext,
): PolicyResult {
  const phase = horizonPhase(ctx.horizon, ctx.now);
  const grouped = groupDecisions(decisions).map((entry) => evaluateTree(entry, ctx, phase));
  const evaluatedResults = applyMmrPenalty(results.map((entry) => evaluateTree(entry, ctx, phase)));
  const rankedDecisions = rankStable(grouped, ctx.previousOrder);
  const rankedResults = rankStable(evaluatedResults, ctx.previousOrder);
  const budget = selectWithinBudget(
    [...rankedDecisions, ...rankedResults],
    ctx.budgetSeconds ?? DEFAULT_ATTENTION_BUDGET_SECONDS,
  );
  const order = [...rankedDecisions, ...rankedResults].map(orderKey);
  return { decisions: rankedDecisions, results: rankedResults, budget, order };
}

