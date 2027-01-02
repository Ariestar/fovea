import { expect, test } from "nsh/test";
import {
  conversationTree,
  conversationKey,
  contextMessages,
  criteriaFromLines,
  dedupeMessages,
  mergeToolCall,
  mergeWithPending,
  newestFirst,
  parseReturnTime,
  reentryIndex,
  titleFromText,
  toAgent,
  toAttention,
  toConversation,
  toGitStatus,
  toHorizon,
  toInstruction,
  toPlanEntries,
  toPrStatus,
  toMerge,
  toMergeList,
  upsertPermissionPrompt,
  withInstruction,
} from "./model";
import type { ChatMessage, Conversation, PendingMessage, ToolCall } from "./model";
import { setLocale } from "nsh/i18n";

setLocale("zh-CN");

const lines = [
  {
    id: "line_a",
    title: "根想法",
    parent_line_id: null,
    selected_message_ids: [],
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "line_b",
    title: "分叉",
    parent_line_id: "line_a",
    selected_message_ids: ["m1", "m3"],
    created_at: "2026-01-02T00:00:00Z",
  },
  {
    id: "line_c",
    title: "另一根",
    parent_line_id: null,
    selected_message_ids: [],
    created_at: "2026-01-03T00:00:00Z",
  },
];

test("maps fovead's snake_case lines", () => {
  const conversation = toConversation(lines[1]);
  expect(conversation?.id).toBe("line_b");
  expect(conversation?.parentId).toBe("line_a");
  expect(conversation?.contextMessageIds).toEqual(["m1", "m3"]);
  expect(toConversation({ id: "x" })).toBe(null);
  expect(toConversation(null)).toBe(null);
});

test("builds branch depth and keeps every line", () => {
  const conversations = lines.map((line) => toConversation(line) as Conversation);
  const tree = conversationTree(conversations);
  expect(tree.length).toBe(3);
  expect(tree[0].conversation.id).toBe("line_a");
  expect(tree[0].depth).toBe(0);
  expect(tree[1].conversation.id).toBe("line_b");
  expect(tree[1].depth).toBe(1);
  expect(tree[1].parentTitle).toBe("根想法");
  expect(tree[2].depth).toBe(0);
});

test("a dangling parent becomes a root instead of vanishing", () => {
  const conversations = [
    toConversation({
      id: "x",
      title: "孤儿",
      parent_line_id: "gone",
      selected_message_ids: [],
      created_at: "2026-01-01T00:00:00Z",
    }) as Conversation,
  ];
  const tree = conversationTree(conversations);
  expect(tree.length).toBe(1);
  expect(tree[0].depth).toBe(0);
});

test("newest first is stable on equal times", () => {
  const conversations = lines.map((line) => toConversation(line) as Conversation);
  const sorted = newestFirst(conversations);
  expect(sorted[0].id).toBe("line_c");
  expect(sorted[2].id).toBe("line_a");
});

test("pending echoes disappear only once the server shows them", () => {
  const server: ChatMessage[] = [
    { id: "m1", role: "user", text: "同一句话" },
    { id: "m2", role: "assistant", text: "旧回复" },
  ];
  const pending: PendingMessage[] = [{ id: "p1", text: "同一句话", baseline: 2 }];
  const merged = mergeWithPending(server, pending);
  expect(merged.length).toBe(3);
  expect(merged[2].pending).toBe(true);

  const withStored = mergeWithPending(
    [...server, { id: "m3", role: "user", text: "同一句话" }],
    pending,
  );
  expect(withStored.length).toBe(3);
  expect(withStored[2].id).toBe("m3");
});

test("reentry marker clamps to the visible messages", () => {
  const messages: ChatMessage[] = [
    { id: "1", role: "user", text: "a" },
    { id: "2", role: "assistant", text: "b" },
  ];
  expect(reentryIndex(0, messages)).toBe(0);
  expect(reentryIndex(1, messages)).toBe(1);
  expect(reentryIndex(9, messages)).toBe(2);
});

test("titles come from the first line, bounded", () => {
  expect(titleFromText("  第一行\n第二行 ")).toBe("第一行");
  expect(titleFromText("   ")).toBe("新想法");
  const long = titleFromText("字".repeat(80));
  expect(long.length).toBe(48);
  expect(long.endsWith("…")).toBe(true);
});

test("branch context keeps the picked order and counts missing ids", () => {
  const messages: ChatMessage[] = [
    { id: "m1", role: "user", text: "一" },
    { id: "m2", role: "assistant", text: "二" },
    { id: "m3", role: "user", text: "三" },
  ];
  const picked = contextMessages(messages, ["m3", "m1", "gone"]);
  expect(picked.picked.map((message) => message.id)).toEqual(["m3", "m1"]);
  expect(picked.missing).toBe(1);
});

test("keys split and dedupe keeps order", () => {
  expect(conversationKey("h", "c")).toBe("h:c");
  const messages: ChatMessage[] = [
    { id: "1", role: "user", text: "a" },
    { id: "1", role: "user", text: "a" },
    { id: "2", role: "assistant", text: "b" },
  ];
  expect(dedupeMessages(messages).length).toBe(2);
});

test("maps Agent model from agents.list and ignores removed permission fields", () => {
  const agent = toAgent({
    id: "a1",
    name: "Claude Code",
    workspaceId: "h1",
    model: "claude-sonnet-5-6",
    permissionMode: "ask",
  });
  expect(agent).toEqual({
    id: "a1",
    name: "Claude Code",
    workspaceId: "h1",
    model: "claude-sonnet-5-6",
  });
  expect(toAgent({ id: "a2", name: "Reviewer", permissionMode: "full_access" })).toEqual({
    id: "a2",
    name: "Reviewer",
  });
});

test("tool snapshots update by callId and keep the existing order", () => {
  const first: ToolCall = {
    callId: "c1",
    title: "运行测试",
    kind: "execute",
    status: "in_progress",
    details: "bun test",
  };
  const second: ToolCall = { callId: "c2", title: "读取文件" };
  const updated = mergeToolCall([first, second], {
    callId: "c1",
    title: "运行测试",
    status: "completed",
  });
  expect(updated.length).toBe(2);
  expect(updated[0]).toEqual({
    callId: "c1",
    title: "运行测试",
    kind: "execute",
    status: "completed",
    details: "bun test",
  });
  expect(updated[1].callId).toBe("c2");
  const appended = mergeToolCall(updated, { callId: "c3", title: "新工具", status: "pending" });
  expect(appended.map((tool) => tool.callId)).toEqual(["c1", "c2", "c3"]);
});

test("duplicate permission events keep the pending decision state", () => {
  const options = [
    { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
    { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
  ];
  const first = upsertPermissionPrompt([], {
    requestId: "r1",
    title: "允许运行命令？",
    options,
  });
  expect(first[0].busy).toBe(false);
  expect(first[0].pendingOptionId).toBe(null);
  const busy = [{ ...first[0], busy: true, pendingOptionId: "allow_once" }];
  const duplicate = upsertPermissionPrompt(busy, {
    requestId: "r1",
    title: "允许运行命令？",
    options: options.slice(0, 1),
  });
  expect(duplicate.length).toBe(1);
  expect(duplicate[0].busy).toBe(true);
  expect(duplicate[0].pendingOptionId).toBe("allow_once");
  expect(duplicate[0].options.length).toBe(1);
});

function instructionWire(id: string, status: string, reason: string | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    workspaceId: "h1",
    title: `指令 ${id}`,
    description: null,
    requiredCapability: null,
    status,
    waitingOn: status === "needsHuman" ? "human" : "machine",
    reason,
    detail: null,
    neededCapability: null,
    availableActions: ["update", "cancel"],
    maxAttempts: 2,
    attempts: 0,
    attemptsRemaining: 2,
    dependencies: [{ kind: "condition", key: "pr-1" }],
    dependencyStates: [{ kind: "condition", key: "pr-1", status: "pending", detail: null }],
    acceptanceCriteria: [{ id: "build", description: "build passes" }],
    acceptanceState: "none",
    outputArtifact: null,
    latestAcceptance: null,
    specVersion: 1,
    lastError: null,
    createdAt: 10,
    updatedAt: 10,
    completedAt: null,
    cancelledAt: null,
    ...extra,
  };
}

test("attention parsing keeps the backend groups, counts, criteria and rejects broken data", () => {
  const wire = {
    workspaceId: "h1",
    needsHuman: [instructionWire("i1", "needsHuman", "permissionRequired", {
      neededCapability: "doc.update",
      detail: "capability 'doc.update' has not been granted",
    })],
    machine: [instructionWire("i2", "waitingMachine", "conditionsPending")],
    settled: [instructionWire("i3", "completed", null, { availableActions: [], acceptanceState: "passed" })],
    counts: { needsHuman: 1, machine: 1, settled: 1 },
    horizon: null,
  };
  const snapshot = toAttention(wire);
  expect(snapshot).not.toBe(null);
  expect(snapshot?.counts).toEqual({ needsHuman: 1, machine: 1, settled: 1 });
  expect(snapshot?.needsHuman[0].neededCapability).toBe("doc.update");
  expect(snapshot?.needsHuman[0].acceptanceCriteria).toEqual([{ id: "build", description: "build passes" }]);
  expect(snapshot?.machine[0].dependencyStates[0]).toEqual({
    kind: "condition",
    key: "pr-1",
    status: "pending",
    detail: null,
  });
  expect(snapshot?.settled[0].acceptanceState).toBe("passed");

  // Unknown statuses or malformed group arrays are dropped, never invented.
  expect(toInstruction(instructionWire("bad", "mystery", null))).toBe(null);
  expect(toAttention({ workspaceId: "h1", needsHuman: [], counts: {} })).toBe(null);
  expect(toAttention({ workspaceId: "h1", needsHuman: [instructionWire("bad", "mystery", null)], machine: [], settled: [] })).toBe(null);
});

test("fresh backend instructions regroup a snapshot and preserve human priority", () => {
  const base = toAttention(
    {
      workspaceId: "h1",
      needsHuman: [instructionWire("p", "needsHuman", "permissionRequired")],
      machine: [instructionWire("m", "waitingMachine", "conditionsPending")],
      settled: [],
      counts: { needsHuman: 1, machine: 1, settled: 0 },
      horizon: null,
    },
  );
  expect(base).not.toBe(null);
  if (!base) return;
  const failed = toInstruction(instructionWire("f", "needsHuman", "dependencyFailed", { createdAt: 20 }));
  const cancelled = toInstruction(instructionWire("m", "cancelled", "cancelled", { availableActions: [], createdAt: 30 }));
  const ready = toInstruction(instructionWire("r", "ready", null));
  expect(failed).not.toBe(null);
  expect(cancelled).not.toBe(null);
  expect(ready).not.toBe(null);
  if (!failed || !cancelled || !ready) return;
  const next = withInstruction(withInstruction(withInstruction(base, failed), cancelled), ready);
  expect(next.needsHuman.map((item) => item.id)).toEqual(["f", "p"]);
  expect(next.machine.map((item) => item.id)).toEqual(["r"]);
  expect(next.settled.map((item) => item.id)).toEqual(["m"]);
  expect(next.counts).toEqual({ needsHuman: 2, machine: 1, settled: 1 });
  // Cancelling the last machine item removes it from machine.
  const cleared = withInstruction(next, { ...ready, status: "cancelled", availableActions: [], updatedAt: 40 });
  expect(cleared.machine.length).toBe(0);
  expect(cleared.settled[0].id).toBe("r");
});

test("criteria lines become real criteria without prefilled standards", () => {
  expect(criteriaFromLines("  docs build passes \n\n links resolve\r\n")).toEqual([
    { id: "criterion-1", description: "docs build passes" },
    { id: "criterion-2", description: "links resolve" },
  ]);
  expect(criteriaFromLines("  \n ")).toEqual([]);
});

test("merge values map from the conversations.merge(s) wire shape", () => {
  const merge = toMerge({
    id: "m1",
    sourceId: "s1",
    targetId: "t1",
    summary: "结论",
    messageIds: ["msg1"],
    createdAt: "2026-12-03T09:00:00Z",
  });
  expect(merge).toEqual({
    id: "m1",
    sourceId: "s1",
    targetId: "t1",
    summary: "结论",
    messageIds: ["msg1"],
    createdAt: "2026-12-03T09:00:00Z",
  });
  expect(toMergeList({ merges: [merge] })).toEqual([merge]);
  expect(toMergeList({ merges: [{ id: "broken" }] })).toBe(null);
  expect(toMergeList([])).toBe(null);
});


test("Git status requires both staging flags and preserves partial staging", () => {
  const status = { isGit: true, branch: "main", hasUpstream: true, ahead: 0, behind: 0 };
  const file = { path: "src/main.ts", status: "MM", staged: true };
  expect(toGitStatus(status)).toBe(null);
  expect(toGitStatus({ ...status, files: [file] })).toBe(null);
  const partial = { ...file, unstaged: true };
  expect(toGitStatus({ ...status, files: [partial] })?.files).toEqual([partial]);
});


test("Strict decoders reject missing status fields and malformed persisted entries", () => {
  const status = { isGit: true, branch: "main", hasUpstream: true, ahead: 0, behind: 0, files: [] };
  expect(toGitStatus({ isGit: true, branch: "main", files: [] })).toBe(null);
  expect(toGitStatus({ ...status, ahead: 1.5 })).toBe(null);
  expect(toPlanEntries([{ content: "ok" }, { status: "running" }])).toBe(null);
  const pr = {
    available: true, provider: "github", repository: "o/r", branch: "b", number: 1,
    title: "t", body: null, baseRefName: "main", author: "a", url: null,
    mergeState: "clean", mergeable: true, reviewDecision: null, reasons: [], headOid: "h",
    commitList: [], files: [],
    checks: { pending: 0, failing: 0, successful: 0, skipped: 0, total: 0, contexts: [] },
  };
  expect(toPrStatus(pr)).not.toBe(null);
  expect(toPrStatus({ ...pr, additions: 4 })?.additions).toBe(4);
  expect(toPrStatus({ ...pr, files: [{ path: "a" }] })).toBe(null);
  expect(toPrStatus({ available: false, provider: "github", detail: "missing" })?.available).toBe(false);
});

test("attention horizon decoding and return time parsing are strict", () => {
  const horizon = {
    workspaceId: "h1",
    returnAt: "2027-01-02T14:30:00.000Z",
    reserveSeconds: 180,
    intent: "先看发布清单",
    createdAt: "2027-01-02T14:00:00.000Z",
  };
  expect(toHorizon(horizon)).toEqual(horizon);
  expect(toHorizon({ ...horizon, reserveSeconds: -1 })).toBe(null);
  expect(toHorizon({ ...horizon, reserveSeconds: 1.5 })).toBe(null);
  expect(toHorizon({ ...horizon, returnAt: "not-a-date" })).toBe(null);
  expect(toHorizon({ ...horizon, intent: 7 })).toBe(null);
  expect(toAttention({
    workspaceId: "h1",
    needsHuman: [],
    machine: [],
    settled: [],
    counts: { needsHuman: 0, machine: 0, settled: 0 },
  })).toBe(null);

  const now = new Date(2027, 0, 2, 14, 0, 0, 0).getTime();
  const sameDay = parseReturnTime("14:30", now);
  expect(sameDay).not.toBe(null);
  expect(new Date(sameDay ?? 0).getDate()).toBe(2);
  expect(new Date(sameDay ?? 0).getHours()).toBe(14);
  expect(new Date(sameDay ?? 0).getMinutes()).toBe(30);
  const nextDay = parseReturnTime("13:00", now);
  expect(nextDay).not.toBe(null);
  expect(new Date(nextDay ?? 0).getDate()).toBe(3);
  expect(parseReturnTime("24:00", now)).toBe(null);
  expect(parseReturnTime("14:70", now)).toBe(null);
  expect(parseReturnTime("later", now)).toBe(null);
});
