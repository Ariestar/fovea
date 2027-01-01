import type { InstructionView } from "../../model";

/** A decision or completed result shown in the left attention queue. */
export interface AttentionEntry {
  id: string;
  kind: "decision" | "result";
  instructionId?: string;
  title: string;
  context: string;
  reason: string;
  deadline: number;
}

export interface PermissionEntry {
  requestId: string;
  conversationTitle: string;
  title: string;
}

export const attentionPageSize = 3;

/**
 * Builds the bounded attention model. Running machine tasks and the full
 * settled ledger never become attention. Deferred items return after their
 * deadline; read results stay out of the queue.
 */
export function attentionModel(input: {
  now: number;
  needsHuman: InstructionView[];
  permissions: PermissionEntry[];
  settled: InstructionView[];
  deadlines: Record<string, number>;
  deferred: Record<string, number>;
  read: string[];
}): { decisions: AttentionEntry[]; results: AttentionEntry[]; totalDecisions: number; totalResults: number } {
  const deferred = (id: string) => (input.deferred[id] ?? 0) > input.now;
  const decisions: AttentionEntry[] = [];
  for (const prompt of input.permissions) {
    const id = `permission:${prompt.requestId}`;
    if (deferred(id)) continue;
    decisions.push({
      id,
      kind: "decision",
      title: prompt.title,
      context: prompt.conversationTitle,
      reason: "permission",
      deadline: Number.POSITIVE_INFINITY,
    });
  }
  for (const item of input.needsHuman) {
    if (item.status !== "needsHuman") continue;
    const id = `instruction:${item.id}`;
    if (deferred(id)) continue;
    decisions.push({
      id,
      kind: "decision",
      instructionId: item.id,
      title: item.title,
      context: item.requiredCapability ?? item.detail ?? "",
      reason: item.reason ?? "decision",
      deadline: input.deadlines[item.id] ?? Number.POSITIVE_INFINITY,
    });
  }
  decisions.sort((left, right) => {
    if (left.reason === "dependencyFailed" && right.reason !== "dependencyFailed") return -1;
    if (right.reason === "dependencyFailed" && left.reason !== "dependencyFailed") return 1;
    return left.deadline - right.deadline;
  });

  const results: AttentionEntry[] = [];
  for (const item of input.settled) {
    if (item.status !== "completed") continue;
    const id = `result:${item.id}`;
    if (deferred(id) || input.read.includes(id)) continue;
    results.push({
      id,
      kind: "result",
      instructionId: item.id,
      title: item.title,
      context: item.detail ?? "",
      reason: "completed",
      deadline: item.completedAt ?? item.updatedAt,
    });
  }
  results.sort((left, right) => right.deadline - left.deadline);
  return {
    decisions,
    results,
    totalDecisions: decisions.length,
    totalResults: results.length,
  };
}
