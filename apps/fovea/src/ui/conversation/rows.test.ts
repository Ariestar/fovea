import { expect, test } from "nsh/test";
import { initialPrefs } from "../../persistence";
import type {
  ChatMessage,
  Conversation,
  PersistedRun,
  Run,
  RunNote,
} from "../../model";
import { FoveaStore } from "../../store";
import { activityExpanded, conversationRows, runHasFailure } from "./rows";
import type { RowSource } from "./rows";

class CountingStore extends FoveaStore {
  historyReads = 0;

  constructor() {
    super({
      connect: () => {
        throw new Error("test store is not connected");
      },
      prefs: initialPrefs(),
      persist: () => {},
    });
  }

  override messagesFor(workspaceId: string, conversationId: string): ChatMessage[] {
    this.historyReads += 1;
    return super.messagesFor(workspaceId, conversationId);
  }
}

function makeStore(messages: ChatMessage[]): CountingStore {
  const store = new CountingStore();
  store.workspaceId.set("h1");
  store.conversationId.set("c1");
  store.messages.set({ "h1:c1": messages });
  const line: Conversation = {
    id: "c1",
    title: "Long thread",
    parentId: null,
    contextMessageIds: [],
    createdAt: null,
  };
  store.conversations.set([line]);
  return store;
}

function activeRun(id: string, text: string, conversationId = "c1"): Run {
  return {
    id,
    workspaceId: "h1",
    conversationId,
    agentId: "a1",
    agentName: "Agent",
    userText: "go",
    text,
    status: "streaming",
    startedAt: 1,
    tools: [],
    plan: null,
    thoughts: "",
    permissions: [],
  };
}

function persistedRun(id: string, extra: Partial<PersistedRun> = {}): PersistedRun {
  return {
    id,
    conversationId: "c1",
    userMessageId: "m1",
    assistantMessageId: null,
    agentId: "a1",
    model: null,
    status: "completed",
    error: null,
    text: "",
    tools: [],
    plan: null,
    createdAt: null,
    updatedAt: null,
    ...extra,
  };
}

function note(id: string): RunNote {
  return { id, kind: "error", message: "oops", at: 1 };
}

function keys(source: RowSource): string[] {
  const list: string[] = [];
  for (let index = 0; index < source.length; index += 1) {
    list.push(source.at(index).key);
  }
  return list;
}

const threeMessages: ChatMessage[] = [
  { id: "m1", role: "user", text: "one" },
  { id: "m2", role: "assistant", text: "two" },
  { id: "m3", role: "user", text: "three" },
];

test("streaming deltas patch only the tail without rebuilding cached history", () => {
  const store = makeStore(threeMessages);
  const rows = conversationRows(store);
  const initial = rows();
  const historyReads = store.historyReads;
  expect(historyReads).toBeGreaterThan(0);
  expect(initial.length).toBe(3);
  const middle = initial.at(1);

  store.runs.set({ r1: activeRun("r1", "a") });
  const streaming = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(streaming)).toEqual(["m1", "m2", "m3", "run-r1"]);
  // Interior history rows keep the same cached row object.
  expect(streaming.at(1)).toBe(middle);
  const first = streaming.at(3);
  expect(first.kind).toBe("run");
  if (first.kind === "run") expect(first.run.text).toBe("a");
  expect(streaming.spliceFrom(initial)).toEqual([2, 1, 2]);

  store.runs.set({ r1: activeRun("r1", "ab") });
  const next = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(next)).toEqual(["m1", "m2", "m3", "run-r1"]);
  expect(next.spliceFrom(streaming)).toEqual([3, 1, 1]);
  for (let index = 1; index < 3; index += 1) {
    expect(next.at(index)).toBe(streaming.at(index));
  }
  const updated = next.at(3);
  expect(updated.kind).toBe("run");
  if (updated.kind === "run") expect(updated.run.text).toBe("ab");

  // Notes live in the streaming tail too and keep their place after runs.
  store.notes.set({ "h1:c1": [note("note-1")] });
  const noted = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(noted)).toEqual(["m1", "m2", "m3", "run-r1", "note-1"]);
  expect(noted.spliceFrom(next)).toEqual([3, 1, 2]);
});

test("several active runs share the tail and end without rebuilding history", () => {
  const store = makeStore([
    { id: "m1", role: "user", text: "one" },
    { id: "m2", role: "assistant", text: "two" },
  ]);
  const rows = conversationRows(store);
  const initial = rows();
  const historyReads = store.historyReads;

  const r2 = activeRun("r2", "second");
  store.runs.set({
    r1: activeRun("r1", "first"),
    other: activeRun("other", "elsewhere", "c2"),
    r2,
  });
  const both = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(both)).toEqual(["m1", "m2", "run-r1", "run-r2"]);
  expect(both.spliceFrom(initial)).toEqual([1, 1, 3]);

  store.runs.set({ r1: activeRun("r1", "first, more"), r2 });
  const streamed = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(streamed.spliceFrom(both)).toEqual([2, 1, 1]);
  const first = streamed.at(2);
  const second = streamed.at(3);
  expect(first.kind).toBe("run");
  expect(second.kind).toBe("run");
  if (first.kind === "run") expect(first.run.text).toBe("first, more");
  if (second.kind === "run") expect(second.run).toBe(r2);

  store.runs.set({ r2 });
  const ended = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(ended)).toEqual(["m1", "m2", "run-r2"]);
  expect(ended.spliceFrom(streamed)).toEqual([2, 1, 0]);

  store.runs.set({});
  const quiet = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(quiet)).toEqual(["m1", "m2"]);
  expect(quiet.spliceFrom(ended)).toEqual([1, 2, 1]);
  expect(quiet.at(1).last).toBe(true);
});

test("history edits invalidate cached rows and keep message anchors resolvable", () => {
  const store = makeStore(threeMessages);
  const rows = conversationRows(store);
  const initial = rows();
  const historyReads = store.historyReads;
  expect(initial.findIndex((row) => row.kind === "message" && row.message.id === "m2")).toBe(1);

  store.runs.set({ r1: activeRun("r1", "stream") });
  const streaming = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(streaming.findIndex((row) => row.kind === "message" && row.message.id === "m2")).toBe(1);

  store.messages.set({
    "h1:c1": [
      { id: "m1", role: "user", text: "one" },
      { id: "m2", role: "assistant", text: "two edited" },
      { id: "m3", role: "user", text: "three" },
    ],
  });
  const edited = rows();
  expect(store.historyReads).toBe(historyReads + 1);
  expect(edited.spliceFrom(streaming)).toEqual([1, 1, 1]);
  const editedRow = edited.at(1);
  expect(editedRow.kind).toBe("message");
  if (editedRow.kind === "message") expect(editedRow.message.text).toBe("two edited");
  expect(edited.findIndex((row) => row.kind === "message" && row.message.id === "m2")).toBe(1);

  store.messages.set({
    "h1:c1": [
      { id: "m1", role: "user", text: "one" },
      { id: "m2", role: "assistant", text: "two edited" },
      { id: "m3", role: "user", text: "three" },
      { id: "m4", role: "assistant", text: "four" },
    ],
  });
  const appended = rows();
  expect(store.historyReads).toBe(historyReads + 2);
  expect(keys(appended)).toEqual(["m1", "m2", "m3", "m4", "run-r1"]);
  expect(appended.spliceFrom(edited)).toEqual([3, 0, 1]);
  expect(appended.findIndex((row) => row.kind === "message" && row.message.id === "m4")).toBe(3);

  store.persistedRuns.set({
    "h1:c1": [persistedRun("run-history", { assistantMessageId: "m2" })],
  });
  const persisted = rows();
  expect(store.historyReads).toBe(historyReads + 3);
  expect(persisted.spliceFrom(appended)).toEqual([1, 1, 1]);
  const persistedRow = persisted.at(1);
  expect(persistedRow.kind).toBe("message");
  if (persistedRow.kind === "message") expect(persistedRow.run?.id).toBe("run-history");
  expect(persisted.findIndex((row) => row.kind === "message" && row.message.id === "m3")).toBe(2);
});

test("pending echoes and re-entry dividers invalidate history and anchors", () => {
  const store = makeStore([
    { id: "m1", role: "user", text: "one" },
    { id: "m2", role: "assistant", text: "two" },
  ]);
  const rows = conversationRows(store);
  const initial = rows();
  const historyReads = store.historyReads;

  store.pendingMessages.set({
    "h1:c1": [{ id: "pending-1", text: "waiting", baseline: 2 }],
  });
  const pending = rows();
  expect(store.historyReads).toBe(historyReads + 1);
  expect(keys(pending)).toEqual(["m1", "m2", "pending-1"]);
  expect(pending.spliceFrom(initial)).toEqual([1, 1, 2]);
  const echo = pending.at(2);
  expect(echo.kind).toBe("message");
  if (echo.kind === "message") expect(echo.message.pending).toBe(true);
  expect(pending.findIndex((row) => row.kind === "message" && row.message.id === "pending-1")).toBe(2);

  store.reentry.set({ key: "h1:c1", seenCount: 1, total: 2, at: 1 });
  const marked = rows();
  expect(store.historyReads).toBe(historyReads + 2);
  expect(keys(marked)).toEqual(["m1", "divider-1", "m2", "pending-1"]);
  expect(marked.findIndex((row) => row.kind === "divider")).toBe(1);
  expect(marked.findIndex((row) => row.kind === "message" && row.message.id === "pending-1")).toBe(3);

  store.reentry.set(null);
  const cleared = rows();
  expect(store.historyReads).toBe(historyReads + 3);
  expect(keys(cleared)).toEqual(["m1", "m2", "pending-1"]);
});

test("active run ids invalidate history only when the run identity changes", () => {
  const store = makeStore([
    { id: "m1", role: "user", text: "one" },
    { id: "m2", role: "assistant", text: "two" },
  ]);
  store.persistedRuns.set({
    "h1:c1": [persistedRun("r1", { assistantMessageId: "m2" })],
  });
  const rows = conversationRows(store);
  const before = rows();
  const historyReads = store.historyReads;
  const attached = before.at(1);
  expect(attached.kind).toBe("message");
  if (attached.kind === "message") expect(attached.run?.id).toBe("r1");

  store.runs.set({ r1: activeRun("r1", "live") });
  const live = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(live)).toEqual(["m1", "m2", "run-r1"]);
  const hidden = live.at(1);
  expect(hidden.kind).toBe("message");
  if (hidden.kind === "message") expect(hidden.run).toBe(undefined);

  store.runs.set({ r1: activeRun("r1", "live, more") });
  const streaming = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(streaming)).toEqual(["m1", "m2", "run-r1"]);

  store.runs.set({});
  const ended = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(ended)).toEqual(["m1", "m2"]);
  const restored = ended.at(1);
  expect(restored.kind).toBe("message");
  if (restored.kind === "message") expect(restored.run?.id).toBe("r1");
});


test("Nested forks keep parent lanes until the last child and rejoin only on merge", () => {
  const store = makeStore(threeMessages);
  const root = store.conversations()[0];
  const branch = (id: string, parentId: string) => ({ ...root, id, parentId, contextMessageIds: ["m1"] });
  store.conversations.set([root, branch("a", "c1"), branch("b", "a"), branch("c", "a"), branch("d", "c1")]);
  const folded = conversationRows(store)();
  expect(keys(folded)).toEqual(["m1", "m2", "m3"]);
  const rows = conversationRows(store, () => new Set(), () => new Set(["a", "b", "c", "d"]));
  const before = rows();
  expect(keys(before)).toEqual(["m1", "fork-a", "fork-b", "fork-c", "fork-d", "m2", "m3"]);
  expect(before.at(2).track?.from).toBe(1);
  expect(before.at(2).track?.through).toEqual([1]);
  expect(before.at(3).track?.through).toEqual([]);
  expect(before.at(4).track?.lane).toBe(1);
  expect(before.at(5).track).toBe(undefined);
  store.merges.set({ "h1:c1": [{ id: "join", sourceId: "a", targetId: "c1", summary: "Merged work",
    messageIds: [], createdAt: "2026-12-01T00:00:00Z" }] });
  const after = rows();
  expect(after.at(4).track?.lane).toBe(2);
  expect(after.at(5).track?.through).toEqual([1]);
  expect(after.at(7).track?.from).toBe(1);
  expect(after.at(7).track?.through).toEqual([]);
  expect(after.spliceFrom(before)?.[0]).toBe(1);
});


test("Child execution tracks stream, isolate homes and reconcile persisted results", () => {
  const store = makeStore(threeMessages);
  const root = store.conversations()[0];
  store.conversations.set([root, { ...root, id: "branch", parentId: root.id, contextMessageIds: ["m1"] }]);
  const run = activeRun("child", "first", "branch");
  run.tools = [{ callId: "command", title: "Run checks", status: "running" }];
  run.plan = [{ content: "Verify" }];
  run.permissions = [{ requestId: "write", title: "Save?", busy: false, options: [], pendingOptionId: null, error: null }];
  store.runDiffReady.set({ child: true });
  store.runs.set({ child: run, foreign: { ...run, id: "foreign", workspaceId: "other" } });
  const complete = persistedRun("child", { conversationId: "branch", text: "final" });
  store.persistedRuns.set({ "h1:branch": [complete] });
  const rows = conversationRows(store, () => new Set(["branch"]), () => new Set(["branch"]));
  const before = rows();
  expect(keys(before).slice(2, -2)).toEqual([
    "execution-child:agent:", "execution-child:plan:", "execution-child:tool:command",
    "execution-child:permission:write", "execution-child:diff:", "execution-child:result:",
  ]);
  expect(before.at(7).track?.continues).toBe(false);
  const reads = store.historyReads;
  store.runs.update((all) => ({ ...all, child: { ...run, text: "streaming" } }));
  expect(rows().spliceFrom(before)).toEqual([0, 0, 0]);
  expect(store.historyReads).toBe(reads);
  store.runs.set({});
  expect(keys(rows()).slice(2, -2)).toEqual(["execution-child:agent:", "execution-child:diff:", "execution-child:result:"]);
});


test("Expanded main-run plan and tools join the transcript as a nested sublayer", () => {
  const store = makeStore(threeMessages);
  const saved = persistedRun("saved", {
    assistantMessageId: "m2",
    plan: [{ content: "Check" }],
    tools: [{ callId: "read", title: "Read file", status: "completed" }],
  });
  store.persistedRuns.set({ "h1:c1": [saved] });
  const collapsed = conversationRows(store)();
  expect(keys(collapsed)).toEqual(["m1", "m2", "m3"]);
  expect(collapsed.at(1).track?.nested).toBeUndefined();
  const rows = conversationRows(store, () => new Set(), () => new Set(), () => ({ "activity:saved": true }));
  const expanded = rows();
  expect(keys(expanded)).toEqual(["m1", "activity-saved", "step-saved-plan", "step-saved-tool-read", "m2", "m3"]);
  const plan = expanded.at(2);
  const tool = expanded.at(3);
  const answer = expanded.at(4);
  expect(plan.kind).toBe("execution");
  if (plan.kind === "execution") expect(plan.nested).toBe(true);
  expect(plan.track?.nested).toBe(true);
  expect(plan.track?.nestStart).toBe(true);
  expect(tool.track?.nested).toBe(true);
  expect(tool.track?.nestStart).toBeUndefined();
  expect(tool.track?.nestEnd).toBe(true);
  expect(tool.track?.nestRejoin).toBe(true);
  expect(answer.kind).toBe("message");
  if (answer.kind === "message") expect(answer.run).toBeUndefined();
  expect(answer.track?.rejoin).toBe(true);
  // A live run with one tool expands by default and patches only the tail while streaming.
  store.runs.set({ live: activeRun("live", "one") });
  store.runs.update((all) => ({ ...all, live: { ...all.live, tools: [{ callId: "cmd", title: "Run", status: "running" }] } }));
  const reads = store.historyReads;
  const live = rows();
  expect(keys(live)).toEqual(["m1", "activity-saved", "step-saved-plan", "step-saved-tool-read", "m2", "m3",
    "activity-live", "step-live-tool-cmd", "run-live"]);
  expect(live.at(7).track?.nestStart).toBe(true);
  expect(live.at(8).track?.rejoin).toBe(true);
  expect(live.spliceFrom(expanded)?.[0]).toBeGreaterThanOrEqual(0);
  store.runs.update((all) => ({ ...all, live: { ...all.live, text: "two" } }));
  expect(rows().spliceFrom(live)).toEqual([6, 3, 3]);
  expect(store.historyReads).toBe(reads);
  store.runs.update((all) => ({ ...all, live: { ...all.live, text: "" } }));
  const pending = rows();
  const last = pending.length - 1;
  expect(pending.at(last).key).toBe("step-live-tool-cmd");
  expect(pending.at(last).track?.nestEnd).toBe(true);
  expect(pending.at(last).track?.nestRejoin).toBeUndefined();
});


test("Nested steps never rejoin an unrelated live run", () => {
  const store = makeStore(threeMessages);
  const runA = activeRun("run-a", "");
  runA.tools = [{ callId: "read", title: "Read", status: "running" }];
  const runB = activeRun("run-b", "second");
  store.runs.set({ "run-a": runA, "run-b": runB });
  const rows = conversationRows(store)();
  const step = rows.at(4);
  expect(step.key).toBe("step-run-a-tool-read");
  expect(step.track?.nestEnd).toBe(true);
  expect(step.track?.nestRejoin).toBeUndefined();
  expect(rows.at(5).kind).toBe("run");
  expect(rows.at(5).track).toBeUndefined();
});

test("execution lifecycle surfaces approvals and failures unless the user chose", () => {
  const run = activeRun("live", "");
  run.tools = [
    { callId: "read", title: "Read", status: "running" },
    { callId: "test", title: "Test", status: "pending" },
  ];
  expect(activityExpanded({}, run.id, true, run)).toBe(false);

  run.permissions = [{
    requestId: "write",
    title: "Save?",
    busy: false,
    options: [],
    pendingOptionId: null,
    error: null,
  }];
  expect(activityExpanded({}, run.id, true, run)).toBe(true);
  expect(activityExpanded({ "activity:live": false }, run.id, true, run)).toBe(false);

  run.permissions = [];
  run.tools = [
    { callId: "test", title: "Test", status: "failed" },
    { callId: "read", title: "Read", status: "completed" },
  ];
  expect(runHasFailure(run)).toBe(true);
  expect(activityExpanded({}, run.id, true, run)).toBe(true);
  expect(activityExpanded({ "activity:live": false }, run.id, true, run)).toBe(false);

  const done = persistedRun("done", {
    status: "completed",
    tools: [{ callId: "read", title: "Read", status: "completed" }],
  });
  expect(activityExpanded({}, done.id, false, done)).toBe(false);
  expect(activityExpanded({ "activity:done": true }, done.id, false, done)).toBe(true);
});

test("approval rows expand a many-step live run without rebuilding history", () => {
  const store = makeStore(threeMessages);
  const run = activeRun("live", "answer");
  run.tools = [
    { callId: "read", title: "Read", status: "completed" },
    { callId: "test", title: "Test", status: "running" },
  ];
  store.runs.set({ live: run });
  const rows = conversationRows(store);
  const collapsed = rows();
  const historyReads = store.historyReads;
  expect(keys(collapsed)).toEqual(["m1", "m2", "m3", "run-live"]);

  run.permissions = [{
    requestId: "write",
    title: "Save?",
    busy: false,
    options: [],
    pendingOptionId: null,
    error: null,
  }];
  store.runs.set({ live: { ...run } });
  const expanded = rows();
  expect(store.historyReads).toBe(historyReads);
  expect(keys(expanded)).toEqual([
    "m1", "m2", "m3",
    "activity-live", "step-live-tool-read", "step-live-tool-test", "run-live",
  ]);
});
