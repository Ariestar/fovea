import { expect, test } from "nsh/test";
import type { InstructionView } from "../model";
import { attentionModel } from "./model";
import { buildInstructionGraph } from "./graph";
import { deriveInstructionEvidence, deriveRunEvidence } from "./evidence";
import { attentionCostSeconds, attentionPreferenceFactor, emptyAttentionHistory, recordAttentionAction } from "./history";
import { applyMmrPenalty, rankStable, selectWithinBudget } from "./policy";
import type { AttentionEntry, AttentionHistoryData } from "./types";

function instruction(
  id: string,
  status: InstructionView["status"],
  extra: Partial<InstructionView> = {},
): InstructionView {
  const completed = status === "completed";
  return {
    id,
    workspaceId: "w",
    title: id,
    description: null,
    requiredCapability: null,
    status,
    waitingOn: status === "needsHuman" ? "human" : status === "waitingMachine" ? "machine" : null,
    reason: null,
    detail: null,
    neededCapability: null,
    availableActions: [],
    maxAttempts: 1,
    attempts: 0,
    attemptsRemaining: 1,
    dependencies: [],
    dependencyStates: [],
    acceptanceCriteria: [],
    acceptanceState: "none",
    outputArtifact: null,
    latestAcceptance: null,
    specVersion: 1,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: completed ? 1 : null,
    cancelledAt: null,
    ...extra,
  };
}

function baseInput(overrides: Partial<Parameters<typeof attentionModel>[0]> = {}) {
  return {
    now: 1_000_000,
    workspaceId: "w",
    needsHuman: [],
    machine: [],
    permissions: [],
    settled: [],
    deadlines: {},
    deferred: {},
    read: [],
    ...overrides,
  };
}

test("dependency graph propagates direct and transitive blocking", () => {
  const root = instruction("root", "needsHuman", { reason: "permissionRequired", neededCapability: "deploy" });
  const middle = instruction("middle", "waitingMachine", {
    dependencies: [{ kind: "instruction", instructionId: "root" }],
  });
  const leaf = instruction("leaf", "waitingMachine", {
    dependencies: [{ kind: "instruction", instructionId: "middle" }],
  });
  const graph = buildInstructionGraph([root, middle, leaf]);
  expect(graph.effects("root")).toEqual({
    directlyUnblocks: ["middle"],
    downstreamAffected: ["leaf"],
    blockedWaiters: 2,
  });
  expect(graph.effects("middle").directlyUnblocks).toEqual(["leaf"]);
  expect(graph.effects("leaf").blockedWaiters).toBe(0);
});

test("identical capability decisions collapse into one intervention with group versioning", () => {
  const first = instruction("first", "needsHuman", { reason: "permissionRequired", neededCapability: "deploy", updatedAt: 10 });
  const second = instruction("second", "needsHuman", { reason: "permissionRequired", neededCapability: "deploy", updatedAt: 20 });
  const model = attentionModel(baseInput({ needsHuman: [first, second] }));
  expect(model.decisions).toHaveLength(1);
  const group = model.decisions[0]!;
  expect(group.id).toBe("group:capability:deploy");
  expect(group.count).toBe(2);
  expect(group.children?.map((entry) => entry.id)).toEqual(["instruction:first", "instruction:second"]);
  expect(group.priority?.costSeconds).toBe(30);
  const changed = attentionModel(baseInput({
    needsHuman: [first, { ...second, updatedAt: 21 }],
  }));
  expect(changed.decisions[0]!.versionKey).not.toBe(group.versionKey);
});

test("instructions blocked by the same failed upstream collapse into one decision", () => {
  const blocked = (id: string): InstructionView => instruction(id, "needsHuman", {
    reason: "dependencyFailed",
    dependencies: [{ kind: "instruction", instructionId: "upstream" }],
    dependencyStates: [{ kind: "instruction", instructionId: "upstream", status: "failed", detail: "boom" }],
  });
  const model = attentionModel(baseInput({ needsHuman: [blocked("left"), blocked("right")] }));
  expect(model.decisions).toHaveLength(1);
  expect(model.decisions[0]!.id).toBe("group:dependency-failed:instruction:upstream");
  expect(model.decisions[0]!.children?.map((entry) => entry.id)).toEqual([
    "instruction:left",
    "instruction:right",
  ]);
  expect(model.decisions[0]!.priority?.explanationKey).toBe("dependencyFailed");
});

test("policy values unblocking work, deadlines, horizon pressure and explains why", () => {
  const root = instruction("root", "needsHuman", { reason: "permissionRequired", neededCapability: "deploy" });
  const direct = instruction("direct", "waitingMachine", {
    dependencies: [{ kind: "instruction", instructionId: "root" }],
  });
  const beyond = instruction("beyond", "waitingMachine", {
    dependencies: [{ kind: "instruction", instructionId: "direct" }],
  });
  const blocked = attentionModel(baseInput({ needsHuman: [root], machine: [direct, beyond] }));
  expect(blocked.decisions[0]!.priority?.explanationKey).toBe("unblocks");
  expect(blocked.decisions[0]!.priority?.factors.blocking).toBe(28);
  expect(blocked.decisions[0]!.priority?.factors.downstream).toBe(5);

  const now = 1_000_000;
  const urgent = instruction("urgent", "needsHuman", { reason: "dependencyFailed", updatedAt: 1 });
  const relaxed = instruction("relaxed", "needsHuman", { reason: "dependencyFailed", updatedAt: 2 });
  const deadlineModel = attentionModel(baseInput({
    now,
    needsHuman: [relaxed, urgent],
    deadlines: { urgent: now + 2 * 60_000, relaxed: now + 20 * 60_000 },
    horizon: {
      workspaceId: "w",
      returnAt: new Date(now + 10 * 60_000).toISOString(),
      reserveSeconds: 60,
      intent: null,
      createdAt: new Date(now - 1_000).toISOString(),
    },
  }));
  expect(deadlineModel.decisions.map((entry) => entry.instructionId)).toEqual(["urgent", "relaxed"]);
  expect(deadlineModel.decisions[0]!.priority?.explanationKey).toBe("horizonDeadline");
  expect(deadlineModel.decisions[1]!.priority?.explanationKey).toBe("deadlineSoon");
  expect(deadlineModel.decisions[0]!.priority!.factors.deadline).toBe(40);
  const present = attentionModel(baseInput({
    now,
    needsHuman: [urgent],
    machine: [instruction("waiting", "waitingMachine", {
      dependencies: [{ kind: "instruction", instructionId: "urgent" }],
    })],
    deadlines: { urgent: now + 2 * 60_000 },
  }));
  const awayBoost = attentionModel(baseInput({
    now,
    needsHuman: [urgent],
    machine: [instruction("waiting", "waitingMachine", {
      dependencies: [{ kind: "instruction", instructionId: "urgent" }],
    })],
    deadlines: { urgent: now + 20 * 60_000 },
    horizon: {
      workspaceId: "w",
      returnAt: new Date(now + 30 * 60_000).toISOString(),
      reserveSeconds: 60,
      intent: null,
      createdAt: new Date(now - 1_000).toISOString(),
    },
  }));
  expect(present.decisions[0]!.priority!.factors.horizon).toBe(0);
  expect(awayBoost.decisions[0]!.priority!.factors.horizon).toBeGreaterThan(0);
});

test("acceptance evidence is version-bound and classifies gaps", () => {
  const artifact = { artifactId: "art", version: 2, digest: "d2", contentRef: null, instructionId: "i", createdAt: 10 };
  const criteria = [
    { id: "build", description: "build passes" },
    { id: "test", description: "tests pass" },
  ];
  const passed = instruction("i", "completed", {
    acceptanceCriteria: criteria,
    acceptanceState: "passed",
    outputArtifact: artifact,
    latestAcceptance: {
      id: 1, instructionId: "i", specVersion: 1, artifactId: "art", version: 2, digest: "d2", passed: true,
      results: [{ criterionId: "build", passed: true }, { criterionId: "test", passed: true }],
      evidence: null, verifiedBy: "ci", createdAt: 20,
    },
  });
  expect(deriveInstructionEvidence(passed)).toMatchObject({ state: "verified", verified: 2, failed: 0, missing: 0, stale: 0 });
  expect(deriveInstructionEvidence({ ...passed, specVersion: 2 })).toMatchObject({ state: "incomplete", stale: 2 });
  expect(deriveInstructionEvidence({
    ...passed,
    acceptanceState: "failed",
    latestAcceptance: { ...passed.latestAcceptance!, results: [{ criterionId: "build", passed: false }, { criterionId: "test", passed: true }] },
  })).toMatchObject({ state: "failed", failed: 1, verified: 1 });
  expect(deriveInstructionEvidence({ ...passed, latestAcceptance: null })).toMatchObject({ state: "incomplete", missing: 2 });
  expect(deriveInstructionEvidence({ ...passed, acceptanceCriteria: [] })).toMatchObject({ state: "unknown" });
  expect(deriveRunEvidence({
    tools: [{ callId: "a", title: "run tests", status: "completed" }, { callId: "b", title: "lint", status: "failed" }],
  })).toMatchObject({ state: "failed", verified: 1, failed: 1, missing: 0 });
  expect(deriveRunEvidence({ tools: [] })).toMatchObject({ state: "unknown" });
});

test("stable ranking uses hysteresis and 0-1 knapsack selects the best value within budget", () => {
  const entry = (id: string, value: number, costSeconds: number): AttentionEntry => ({
    id,
    versionKey: `${id}@v`,
    kind: "decision",
    sourceKind: "instruction",
    title: id,
    context: "",
    reason: "needsDecision",
    deadline: Number.POSITIVE_INFINITY,
    updatedAt: 1,
    priority: {
      value, costSeconds, ratio: value / costSeconds, bucket: Math.floor(value / 10),
      factors: { base: 0, blocking: 0, downstream: 0, deadline: 0, horizon: 0, risk: 0, evidence: 0, preference: 1 },
      explanationKey: "needsDecision",
      explanationParams: {},
    },
  });
  const a = entry("a", 12, 20);
  const b = entry("b", 11, 20);
  expect(rankStable([a, b], ["b::b@v", "a::a@v"]).map((item) => item.id)).toEqual(["b", "a"]);
  expect(rankStable([entry("a", 35, 20), b], ["b::b@v", "a::a@v"]).map((item) => item.id)).toEqual(["a", "b"]);

  const budget = selectWithinBudget(
    [entry("cheap", 90, 20), entry("mid", 70, 30), entry("big", 100, 60)],
    60,
  );
  expect(budget.selectedIds).toEqual(["cheap", "mid"]);
  expect(budget.skippedIds).toEqual(["big"]);
  expect(budget.usedSeconds).toBe(50);
});

test("near-duplicate results are damped by MMR without changing identity", () => {
  const entry = (id: string): AttentionEntry => ({
    id,
    versionKey: `${id}@v1`,
    kind: "result",
    sourceKind: "directive",
    title: "Fix login session",
    summary: "Fix login session regression",
    context: "",
    reason: "completed",
    deadline: Number.POSITIVE_INFINITY,
    updatedAt: 1,
    priority: {
      value: 40, costSeconds: 25, ratio: 1.6, bucket: 4,
      factors: { base: 5, blocking: 0, downstream: 0, deadline: 0, horizon: 0, risk: 0, evidence: 25, preference: 1 },
      explanationKey: "evidenceFailed",
      explanationParams: { count: 1 },
    },
  });
  const [first, second] = applyMmrPenalty([entry("a"), entry("b")]);
  expect(first!.priority!.value).toBe(40);
  expect(second!.priority!.value).toBeLessThan(40);
  expect(second!.id).toBe("b");
  expect(second!.versionKey).toBe("b@v1");
});

test("history estimates cost and bounded preference from handled and deferred actions", () => {
  let history: AttentionHistoryData = emptyAttentionHistory();
  history = recordAttentionAction(history, "w:result:run:runCompleted", "read", 40);
  history = recordAttentionAction(history, "w:result:run:runCompleted", "read", 60);
  expect(attentionCostSeconds(history, "w:result:run:runCompleted", 30)).toBe(50);
  expect(attentionPreferenceFactor(history, "w:result:run:runCompleted")).toBeGreaterThan(1);
  history = recordAttentionAction(history, "w:decision:instruction:decision", "defer");
  history = recordAttentionAction(history, "w:decision:instruction:decision", "defer");
  expect(attentionPreferenceFactor(history, "w:decision:instruction:decision")).toBeLessThan(1);
  const model = attentionModel(baseInput({
    needsHuman: [instruction("late", "needsHuman", { reason: null })],
    history,
  }));
  expect(model.decisions[0]!.priority!.factors.preference).toBeLessThan(1);
});
