import { test, expect } from "nsh/test";
import { attentionModel, attentionPageSize } from "./selection";
import type { InstructionView, PersistedRun } from "../../model";

function instruction(id: string, status: InstructionView["status"], title = id): InstructionView {
  return {
    id, workspaceId: "h", title, description: null, requiredCapability: null, status,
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

function persistedRun(
  id: string,
  conversationId: string,
  updatedAt: string,
  overrides: Partial<PersistedRun> = {},
): PersistedRun {
  return {
    id,
    conversationId,
    userMessageId: `user-${id}`,
    assistantMessageId: `assistant-${id}`,
    agentId: "agent",
    model: null,
    status: "completed",
    error: null,
    text: `Result ${id}`,
    tools: [],
    plan: null,
    createdAt: updatedAt,
    updatedAt,
    ...overrides,
  };
}

test("completed real Runs collapse by conversation and versioned read surfaces a new Run", () => {
  const first = persistedRun("run-1", "conv-a", "2026-12-03T09:01:00Z");
  const second = persistedRun("run-2", "conv-a", "2026-12-03T09:02:00Z", { text: "" });
  const other = persistedRun("run-3", "conv-b", "2026-12-03T09:03:00Z");
  const failed = persistedRun("run-4", "conv-b", "2026-12-03T09:04:00Z", { status: "failed" });
  const runs = [
    {
      conversationId: "conv-a",
      conversationTitle: "Alpha",
      projectName: "Demo",
      agentNames: { agent: "Claude Code" },
      messages: [
        { id: "assistant-run-2", role: "assistant" as const, text: "Alpha result" },
      ],
      runs: [first, second],
    },
    {
      conversationId: "conv-b",
      conversationTitle: "Beta",
      projectName: null,
      agentNames: { agent: "Reviewer" },
      messages: [],
      runs: [other, failed],
    },
  ];

  const model = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [],
    settled: [],
    runs,
    deadlines: {},
    deferred: {},
    read: [],
  });
  expect(model.results.map((entry) => entry.id)).toEqual([
    "result:runs:conv-b",
    "result:runs:conv-a",
  ]);
  const alpha = model.results.find((entry) => entry.id === "result:runs:conv-a");
  expect(alpha?.count).toBe(2);
  expect(alpha?.context).toBe("Demo · Claude Code");
  expect(alpha?.summary).toBe("Alpha result");
  expect(alpha?.readKeys).toHaveLength(2);

  const read = [...(alpha?.readKeys ?? [])];
  const afterRead = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [],
    settled: [],
    runs,
    deadlines: {},
    deferred: {},
    read,
  });
  expect(afterRead.results.map((entry) => entry.id)).toEqual(["result:runs:conv-b"]);

  const third = persistedRun("run-5", "conv-a", "2026-12-03T09:05:00Z");
  const afterNewRun = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [],
    settled: [],
    runs: [{ ...runs[0], runs: [first, second, third] }],
    deadlines: {},
    deferred: {},
    read,
  });
  expect(afterNewRun.results.map((entry) => entry.id)).toEqual(["result:runs:conv-a"]);
  expect(afterNewRun.results[0].count).toBe(1);
});

test("versioned read and deferred decisions resurface when the condition changes", () => {
  const first = instruction("docs", "completed");
  const firstKey = `result:docs@v1:completed:${first.updatedAt}:`;
  const read = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [],
    settled: [first],
    deadlines: {},
    deferred: {},
    read: [firstKey],
  });
  expect(read.results).toHaveLength(0);

  const next = { ...first, specVersion: 2, updatedAt: 20 };
  const reopened = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [],
    settled: [next],
    deadlines: {},
    deferred: {},
    read: [firstKey],
  });
  expect(reopened.results.map((entry) => entry.id)).toEqual(["result:docs"]);

  const decision = instruction("blocked", "needsHuman");
  const deferred = {
    "instruction:blocked@v1:needsHuman:1:": 200,
  };
  expect(
    attentionModel({
      now: 100,
      needsHuman: [decision],
      permissions: [],
      settled: [],
      deadlines: {},
      deferred,
      read: [],
    }).decisions,
  ).toHaveLength(0);
  const changed = { ...decision, updatedAt: 2 };
  const model = attentionModel({
    now: 100,
    needsHuman: [changed],
    permissions: [],
    settled: [],
    deadlines: {},
    deferred,
    read: [],
  });
  expect(model.decisions.map((entry) => entry.id)).toEqual(["instruction:blocked"]);
  expect(model.deferred).toHaveLength(0);
});

test("permission decisions carry the workspace, run and source needed for inline action", () => {
  const model = attentionModel({
    now: 100,
    needsHuman: [],
    permissions: [{
      requestId: "perm-1",
      workspaceId: "workspace-a",
      conversationId: "conv-a",
      runId: "run-a",
      agentName: "Claude Code",
      conversationTitle: "Attention shell",
      title: "Allow write?",
    }],
    settled: [],
    deadlines: {},
    deferred: {},
    read: [],
  });
  expect(model.decisions[0].permission).toEqual({
    workspaceId: "workspace-a",
    conversationId: "conv-a",
    runId: "run-a",
    requestId: "perm-1",
    conversationTitle: "Attention shell",
    title: "Allow write?",
    agentName: "Claude Code",
  });
});
