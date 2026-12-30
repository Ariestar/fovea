import { expect, test } from "nsh/test";
import type { Run } from "../model";
import { parseActiveRun, RunRuntime } from "./runs";

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    homeId: "home-1",
    conversationId: "conv-1",
    agentId: "agent-a",
    agentName: "Agent A",
    userText: "hello",
    text: "",
    status: "streaming",
    startedAt: 1,
    tools: [],
    plan: null,
    thoughts: "",
    permissions: [],
    ...overrides,
  };
}

test("runs are indexed by id and multiple agents in one conversation update independently", () => {
  const runtime = new RunRuntime();
  runtime.put(makeRun("run-a"));
  runtime.put(makeRun("run-b", { agentId: "agent-b", agentName: "Agent B" }));

  expect(Object.keys(runtime.runs()).sort()).toEqual(["run-a", "run-b"]);
  expect(runtime.forConversation("home-1", "conv-1").map((run) => run.id)).toEqual([
    "run-a",
    "run-b",
  ]);
  expect(runtime.hasConversation("home-1", "conv-1")).toBe(true);
  expect(runtime.get("run-b")?.agentName).toBe("Agent B");

  const delta = runtime.applyEvent({ type: "delta", id: "run-a", text: "A1", seq: 1 });
  expect(delta?.kind).toBe("updated");
  expect(runtime.get("run-a")?.text).toBe("A1");
  expect(runtime.get("run-b")?.text).toBe("");

  const permission = runtime.applyEvent({
    type: "permission",
    id: "run-b",
    requestId: "req-b",
    title: "Allow B?",
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  });
  expect(permission?.kind).toBe("permission");
  expect(runtime.get("run-b")?.permissions.length).toBe(1);
  expect(runtime.get("run-a")?.permissions.length).toBe(0);
});

test("permission decisions and cancellation are scoped to one run", () => {
  const runtime = new RunRuntime();
  runtime.put(makeRun("run-a"));
  runtime.put(makeRun("run-b"));
  for (const id of ["run-a", "run-b"]) {
    runtime.applyEvent({
      type: "permission",
      id,
      requestId: `req-${id}`,
      title: `Allow ${id}?`,
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
  }

  expect(runtime.decidePermission("run-a", "req-run-a", "not-offered")).toBe(null);
  const decision = runtime.decidePermission("run-a", "req-run-a", "allow");
  expect(decision).toEqual({ runId: "run-a", requestId: "req-run-a", optionId: "allow" });
  expect(runtime.get("run-a")?.permissions[0].busy).toBe(true);
  expect(runtime.get("run-a")?.permissions[0].pendingOptionId).toBe("allow");
  expect(runtime.get("run-b")?.permissions[0].busy).toBe(false);
  expect(runtime.decidePermission("run-a", "req-run-a", "allow")).toBe(null);

  runtime.failPermission("run-a", "req-run-a", "request gone");
  expect(runtime.get("run-a")?.permissions[0].busy).toBe(false);
  expect(runtime.get("run-a")?.permissions[0].error).toBe("request gone");

  expect(runtime.markCancelling("run-a")).toBe(true);
  expect(runtime.markCancelling("run-a")).toBe(false);
  expect(runtime.get("run-a")?.status).toBe("cancelling");
  expect(runtime.get("run-b")?.status).toBe("streaming");
  expect(runtime.decidePermission("run-a", "req-run-a", "allow")).toBe(null);
});

test("finishing one run keeps siblings and returns its terminal event", () => {
  const runtime = new RunRuntime();
  runtime.put(makeRun("run-a"));
  runtime.put(makeRun("run-b"));
  runtime.applyEvent({ type: "delta", id: "run-a", text: "A", seq: 1 });

  const finished = runtime.applyEvent({ type: "done", id: "run-a", seq: 2 });
  expect(finished?.kind).toBe("finished");
  expect(finished?.kind === "finished" ? finished.error : "x").toBe(null);
  expect(runtime.get("run-a")).toBe(null);
  expect(runtime.get("run-b")?.id).toBe("run-b");
  expect(runtime.forConversation("home-1", "conv-1").length).toBe(1);

  const failed = runtime.applyEvent({
    type: "error",
    id: "run-b",
    message: "boom",
    seq: 2,
  });
  expect(failed?.kind === "finished" ? failed.error : null).toBe("boom");
  expect(runtime.all()).toEqual([]);
});

test("parseActiveRun reads every valid snapshot and rejects malformed entries", () => {
  const parsed = parseActiveRun(
    {
      id: "run-1",
      conversationId: "conv-1",
      agentId: "agent-a",
      seq: 4,
      text: "partial",
      tools: [{ callId: "t1", title: "Read", status: "in_progress" }],
      plan: [{ content: "Inspect", status: "in_progress" }],
      permissions: [
        {
          requestId: "req-1",
          title: "Allow?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
    {
      homeId: "home-1",
      conversationId: "conv-1",
      agentName: (agentId) => `Name ${agentId}`,
      now: 10,
    },
  );
  expect(parsed?.seq).toBe(4);
  expect(parsed?.run.id).toBe("run-1");
  expect(parsed?.run.agentName).toBe("Name agent-a");
  expect(parsed?.run.tools[0].title).toBe("Read");
  expect(parsed?.run.permissions[0].requestId).toBe("req-1");

  expect(
    parseActiveRun(
      { id: "run-1", agentId: "agent-a", seq: -1 },
      {
        homeId: "home-1",
        conversationId: "conv-1",
        agentName: (agentId) => agentId,
        now: 10,
      },
    ),
  ).toBe(null);
});
