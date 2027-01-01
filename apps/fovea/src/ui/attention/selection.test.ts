import { test, expect } from "nsh/test";
import { attentionModel, attentionPageSize } from "./selection";
import type { InstructionView } from "../../model";

function instruction(id: string, status: InstructionView["status"], title = id): InstructionView {
  return {
    id, homeId: "h", title, description: null, requiredCapability: null, status,
    waitingOn: null, reason: null, detail: null, neededCapability: null,
    availableActions: [], maxAttempts: 1, attempts: 0, attemptsRemaining: 1,
    dependencies: [], dependencyStates: [], acceptanceCriteria: [],
    acceptanceState: "none", specVersion: 1, lastError: null,
    createdAt: 1, updatedAt: 1, completedAt: status === "completed" ? 10 : null, cancelledAt: null,
  };
}

test("attention only contains decisions and unread completed results", () => {
  const model = attentionModel({
    now: 100,
    needsHuman: [instruction("d1", "needsHuman"), instruction("m1", "waitingMachine")],
    permissions: [{ requestId: "p1", conversationTitle: "Task", title: "Allow write" }],
    settled: [instruction("done", "completed"), instruction("failed", "failed"), instruction("old", "completed")],
    deadlines: {}, deferred: { "permission:p1": 200 }, read: ["result:old"],
  });
  expect(model.decisions.map((item) => item.id)).toEqual(["instruction:d1"]);
  expect(model.results.map((item) => item.id)).toEqual(["result:done"]);
  expect(model.totalDecisions).toBe(1);
  expect(model.totalResults).toBe(1);
  expect(attentionPageSize).toBeGreaterThan(0);
});

test("deferred attention returns after its deadline", () => {
  const input = {
    needsHuman: [instruction("d1", "needsHuman")], permissions: [],
    settled: [instruction("done", "completed")], deadlines: {}, read: [],
    deferred: { "instruction:d1": 200, "result:done": 200 }, now: 100,
  };
  expect(attentionModel(input).decisions).toHaveLength(0);
  expect(attentionModel({ ...input, now: 201 }).decisions).toHaveLength(1);
  expect(attentionModel({ ...input, now: 201 }).results).toHaveLength(1);
});
