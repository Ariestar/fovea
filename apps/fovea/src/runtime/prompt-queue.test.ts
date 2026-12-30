import { expect, test } from "nsh/test";
import type { QueuedPromptTarget } from "../store/types";
import {
  buildPromptRequest,
  createQueuedPrompt,
  diffPromptTarget,
  PromptQueueRuntime,
} from "./prompt-queue";

function target(overrides: Partial<QueuedPromptTarget> = {}): QueuedPromptTarget {
  return {
    homeId: "home-1",
    conversationId: "conv-1",
    agentId: "agent-a",
    agentName: "Agent A",
    permissionMode: "ask",
    model: "model-1",
    config: [{ id: "thought_level", value: "high" }],
    mode: "plan",
    projectId: "project-1",
    worktreePath: null,
    worktreeBranch: null,
    workspaceGeneration: 2,
    ...overrides,
  };
}

test("prompt requests carry the frozen target and workspace generation", () => {
  const request = buildPromptRequest("run-1", target({ workspaceGeneration: 0 }), "hello");
  expect(request).toEqual({
    type: "prompt",
    id: "run-1",
    homeId: "home-1",
    conversationId: "conv-1",
    agentId: "agent-a",
    text: "hello",
    permissionMode: "ask",
    model: "model-1",
    config: [{ id: "thought_level", value: "high" }],
    mode: "plan",
    workspaceGeneration: 0,
  });
  const bare = buildPromptRequest(
    "run-2",
    target({
      permissionMode: null,
      model: null,
      config: [],
      mode: null,
      workspaceGeneration: null,
    }),
    "plain",
  );
  expect(bare.permissionMode).toBe(undefined);
  expect(bare.model).toBe(undefined);
  expect(bare.config).toBe(undefined);
  expect(bare.mode).toBe(undefined);
  expect(bare.workspaceGeneration).toBe(undefined);
});

test("target drift reports the first changed execution setting", () => {
  const frozen = target();
  expect(diffPromptTarget(frozen, target())).toBe(null);
  expect(diffPromptTarget(frozen, target({ agentId: "agent-b" }))).toBe("agentId");
  expect(diffPromptTarget(frozen, target({ permissionMode: "full_access" }))).toBe(
    "permissionMode",
  );
  expect(diffPromptTarget(frozen, target({ model: "model-2" }))).toBe("model");
  expect(diffPromptTarget(frozen, target({ mode: "default" }))).toBe("mode");
  expect(
    diffPromptTarget(frozen, target({ config: [{ id: "thought_level", value: "low" }] })),
  ).toBe("config");
  expect(diffPromptTarget(frozen, target({ projectId: "project-2" }))).toBe("projectId");
  expect(diffPromptTarget(frozen, target({ worktreePath: "/w/a" }))).toBe("worktreePath");
  expect(diffPromptTarget(frozen, target({ worktreeBranch: "fovea/a" }))).toBe(
    "worktreeBranch",
  );
  expect(diffPromptTarget(frozen, target({ workspaceGeneration: 3 }))).toBe(
    "workspaceGeneration",
  );
});

test("queue keeps order, pauses items, and refuses to change a paused item", () => {
  const queue = new PromptQueueRuntime();
  const first = createQueuedPrompt("q1", "first", target());
  const second = createQueuedPrompt("q2", "second", target());
  queue.enqueue("home-1:conv-1", first);
  queue.enqueue("home-1:conv-1", second);
  expect(queue.items("home-1:conv-1").map((item) => item.id)).toEqual(["q1", "q2"]);
  expect(queue.first("home-1:conv-1")?.id).toBe("q1");
  expect(queue.all().length).toBe(2);
  expect(queue.find("q2")?.key).toBe("home-1:conv-1");

  queue.pause("q1", "target-changed:model");
  expect(queue.first("home-1:conv-1")?.paused).toBe(true);
  expect(queue.first("home-1:conv-1")?.pausedReason).toBe("target-changed:model");
  queue.pause("q1", "later");
  expect(queue.first("home-1:conv-1")?.pausedReason).toBe("target-changed:model");
  expect(queue.items("home-1:conv-1")[1].paused).toBe(false);

  const removed = queue.remove("q2");
  expect(removed?.item.text).toBe("second");
  expect(queue.items("home-1:conv-1").map((item) => item.id)).toEqual(["q1"]);
  queue.prepend("home-1:conv-1", second);
  expect(queue.items("home-1:conv-1").map((item) => item.id)).toEqual(["q2", "q1"]);
  queue.remove("q2");
  queue.remove("q1");
  expect(queue.items("home-1:conv-1")).toEqual([]);
});
