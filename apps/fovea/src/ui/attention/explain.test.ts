import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import type { InstructionView } from "../../model";
import { explainInstruction, waitingAge } from "./explain";

setLocale("en");

function makeInstruction(
  input: Pick<InstructionView, "id" | "title" | "status"> & Partial<InstructionView>,
): InstructionView {
  const maxAttempts = input.maxAttempts ?? 3;
  const attempts = input.attempts ?? 0;
  return {
    workspaceId: "home_1",
    description: null,
    requiredCapability: null,
    waitingOn: null,
    reason: null,
    detail: null,
    neededCapability: null,
    availableActions: [],
    dependencies: [],
    dependencyStates: [],
    acceptanceCriteria: [],
    acceptanceState: "none",
    outputArtifact: null,
    latestAcceptance: null,
    specVersion: 1,
    lastError: null,
    createdAt: 100,
    updatedAt: 200,
    completedAt: null,
    cancelledAt: null,
    ...input,
    maxAttempts,
    attempts,
    attemptsRemaining: input.attemptsRemaining ?? Math.max(0, maxAttempts - attempts),
  };
}

test("explains a human permission gate and offers only real actions", () => {
  const item = makeInstruction({
    id: "i_perm",
    title: "Update docs with final summary",
    status: "needsHuman",
    waitingOn: "human",
    reason: "permissionRequired",
    requiredCapability: "doc.update",
    neededCapability: "doc.update",
    detail: "capability doc.update has not been granted",
    availableActions: ["update", "cancel"],
    acceptanceCriteria: [{ id: "build", description: "CI build passes" }],
  });

  const explanation = explainInstruction(item);

  expect(explanation.whyNow).toEqual({
    lane: "needsHuman",
    summary: "Missing permission · doc.update",
    detail: "capability doc.update has not been granted",
  });
  expect(explanation.responsibility).toEqual({ owner: "human", label: "Needs you" });
  expect(explanation.nextSteps).toEqual([
    { action: "update", label: "Edit", tone: "primary" },
    { action: "cancel", label: "Cancel directive", tone: "danger" },
  ]);
  expect(explanation.evidence.find((entry) => entry.id === "acceptance")).toEqual({
    id: "acceptance",
    label: "Acceptance criteria",
    value: "Not checked",
    tone: "muted",
  });
  expect(explanation.evidence.find((entry) => entry.id === "attempts")).toEqual({
    id: "attempts",
    label: "Attempts",
    value: "Used 0 / 3 · 3 left",
    tone: "muted",
  });
});

test("explains an upstream failure as human responsibility without inventing update", () => {
  const item = makeInstruction({
    id: "i_dep",
    title: "Publish release notes",
    status: "needsHuman",
    waitingOn: "human",
    reason: "dependencyFailed",
    detail: "condition pr-42 failed",
    lastError: "upstream directive failed",
    availableActions: ["cancel"],
    dependencyStates: [
      { kind: "condition", key: "pr-42", status: "failed", detail: "closed without merge" },
    ],
  });

  const explanation = explainInstruction(item);

  expect(explanation.whyNow).toEqual({
    lane: "needsHuman",
    summary: "Upstream failed",
    detail: "condition pr-42 failed",
  });
  expect(explanation.responsibility).toEqual({ owner: "human", label: "Needs you" });
  expect(explanation.nextSteps).toEqual([
    { action: "cancel", label: "Cancel directive", tone: "danger" },
  ]);
  expect(explanation.evidence.find((entry) => entry.id === "dependencies")).toEqual({
    id: "dependencies",
    label: "Condition",
    value: "Upstream failed",
    tone: "danger",
  });
});

test("explains a machine wait from pending dependencies", () => {
  const item = makeInstruction({
    id: "i_wait",
    title: "Sync release branch",
    status: "waitingMachine",
    waitingOn: "machine",
    reason: "conditionsPending",
    availableActions: ["update", "cancel"],
    dependencyStates: [
      { kind: "condition", key: "pr-42", status: "pending", detail: null },
      { kind: "instruction", instructionId: "i_prev", status: "satisfied", detail: null },
    ],
  });

  const explanation = explainInstruction(item);

  expect(explanation.whyNow).toEqual({
    lane: "machine",
    summary: "Waiting · pr-42",
    detail: null,
  });
  expect(explanation.responsibility).toEqual({ owner: "machine", label: "Quietly running" });
  expect(explanation.nextSteps.map((step) => step.action)).toEqual(["update", "cancel"]);
  expect(explanation.evidence.find((entry) => entry.id === "dependencies")).toEqual({
    id: "dependencies",
    label: "Condition",
    value: "Waiting on condition",
    tone: "warn",
  });
});

test("explains completed and cancelled instructions as settled with nobody responsible", () => {
  const completed = makeInstruction({
    id: "i_done",
    title: "Write changelog",
    status: "completed",
    maxAttempts: 1,
    attempts: 1,
    acceptanceState: "passed",
    completedAt: 300,
  });
  const cancelled = makeInstruction({
    id: "i_cancel",
    title: "Backport patch",
    status: "cancelled",
    reason: "cancelled",
    detail: "cancelled by user",
    cancelledAt: 300,
  });

  const done = explainInstruction(completed);
  expect(done.whyNow).toEqual({ lane: "settled", summary: "Completed", detail: null });
  expect(done.responsibility).toEqual({ owner: "nobody", label: "Settled" });
  expect(done.nextSteps).toEqual([]);
  expect(done.evidence.find((entry) => entry.id === "acceptance")).toEqual({
    id: "acceptance",
    label: "Acceptance criteria",
    value: "Passed",
    tone: "ok",
  });
  expect(done.evidence.find((entry) => entry.id === "attempts")?.tone).toBe("muted");

  const stopped = explainInstruction(cancelled);
  expect(stopped.whyNow).toEqual({
    lane: "settled",
    summary: "Cancelled",
    detail: "cancelled by user",
  });
  expect(stopped.responsibility).toEqual({ owner: "nobody", label: "Settled" });
  expect(stopped.nextSteps).toEqual([]);
});

test("surfaces stale acceptance and exhausted attempts as evidence", () => {
  const item = makeInstruction({
    id: "i_stale",
    title: "Regenerate API docs",
    status: "failed",
    reason: "retryExhausted",
    lastError: "agent exited with code 1",
    maxAttempts: 3,
    attempts: 3,
    attemptsRemaining: 0,
    acceptanceState: "stale",
    acceptanceCriteria: [{ id: "build", description: "CI build passes" }],
    availableActions: [],
  });

  const explanation = explainInstruction(item);

  expect(explanation.whyNow).toEqual({
    lane: "settled",
    summary: "Failed",
    detail: "agent exited with code 1",
  });
  expect(explanation.responsibility).toEqual({ owner: "nobody", label: "Settled" });
  expect(explanation.nextSteps).toEqual([]);
  expect(explanation.evidence.find((entry) => entry.id === "acceptance")).toEqual({
    id: "acceptance",
    label: "Acceptance criteria",
    value: "Stale",
    tone: "warn",
  });
  expect(explanation.evidence.find((entry) => entry.id === "attempts")).toEqual({
    id: "attempts",
    label: "Attempts",
    value: "Used 3 / 3 · 0 left",
    tone: "danger",
  });
});

test("ready retryPending uses lastError and never invents actions", () => {
  const ready = makeInstruction({
    id: "i_retry",
    title: "Run tests",
    status: "ready",
    waitingOn: "machine",
    reason: "retryPending",
    lastError: "previous attempt failed",
    availableActions: ["retry", "approve", "cancel"],
  });

  const retry = explainInstruction(ready);
  expect(retry.whyNow).toEqual({
    lane: "machine",
    summary: "Waiting to retry",
    detail: "previous attempt failed",
  });
  expect(retry.responsibility).toEqual({ owner: "machine", label: "Quietly running" });
  expect(retry.nextSteps).toEqual([
    { action: "retry", label: "Retry", tone: "primary" },
    { action: "approve", label: "approve", tone: "primary" },
    { action: "cancel", label: "Cancel directive", tone: "danger" },
  ]);

  const running = explainInstruction(
    makeInstruction({
      id: "i_run",
      title: "Build",
      status: "running",
      waitingOn: "machine",
      reason: "running",
      attempts: 2,
      maxAttempts: 3,
      availableActions: ["cancel"],
    }),
  );
  expect(running.whyNow.summary).toBe("Running · attempt 2/3");
  expect(running.nextSteps.map((step) => step.action)).toEqual(["cancel"]);
});

test("waiting age formats only real elapsed time", async () => {
  expect(waitingAge(1_000, 59_000)).toBeNull();
  expect(waitingAge(1_000, 61_000)).toBe("1m");
  expect(waitingAge(0, 3 * 3600 * 1000)).toBe("3h");
  expect(waitingAge(0, 49 * 3600 * 1000)).toBe("2d");
});
