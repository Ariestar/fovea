import { expect, test } from "nsh/test";
import type { ReconnectClock } from "./connection";
import { initialPrefs, serializePrefs } from "./persistence";
import type { UiPrefs } from "./persistence";
import type {
  AgentEvent,
  PromptRequest,
  ResumeRequest,
  RpcRequest,
  TransportLike,
  TransportRequest,
} from "./protocol";
import { FoveaStore } from "./store";

const URL = "ws://127.0.0.1:47831/ws";
const TOKEN = "t".repeat(64);

class ManualClock implements ReconnectClock {
  time = 0;
  readonly scheduledDelays: number[] = [];
  private nextId = 1;
  private timers: { id: number; at: number; run: () => void }[] = [];

  setTimeout(run: () => void, delayMs: number): unknown {
    this.scheduledDelays.push(delayMs);
    const id = this.nextId;
    this.nextId += 1;
    this.timers.push({ id, at: this.time + delayMs, run });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = handle as number;
    this.timers = this.timers.filter((timer) => timer.id !== id);
  }

  get pending(): number {
    return this.timers.length;
  }

  get pendingDelays(): number[] {
    return this.timers.map((timer) => timer.at - this.time).sort((a, b) => a - b);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer.id !== due.id);
      this.time = due.at;
      due.run();
    }
    this.time = target;
  }
}

class ControlledTransport implements TransportLike {
  readonly sent: TransportRequest[] = [];
  closed = false;
  private listeners = new Set<(event: AgentEvent) => void>();
  private closeListeners = new Set<() => void>();

  constructor(
    private readonly backend: FakeBackend,
    readonly index: number,
  ) {}

  get prompts(): PromptRequest[] {
    return this.sent.filter((request): request is PromptRequest => request.type === "prompt");
  }

  get resumes(): ResumeRequest[] {
    return this.sent.filter((request): request is ResumeRequest => request.type === "resume");
  }

  get rpcs(): RpcRequest[] {
    return this.sent.filter((request): request is RpcRequest => request.type === "rpc");
  }

  get listenerCount(): number {
    return this.listeners.size + this.closeListeners.size;
  }

  send(request: TransportRequest): void {
    if (this.closed) {
      this.emit({ type: "error", id: request.id, message: "offline: transport is closed" });
      return;
    }
    this.sent.push(request);
    if (request.type === "rpc") this.backend.handleRpc(this, request);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  emit(event: AgentEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  /**
   * Simulates fovead dropping the socket. `offlineFor` mirrors the bridge's
   * per-request offline errors delivered just before the close notification.
   */
  drop(options: { offlineFor?: string[] } = {}): void {
    if (this.closed) return;
    const closeListeners = Array.from(this.closeListeners);
    this.closed = true;
    for (const id of options.offlineFor ?? []) {
      this.emit({
        type: "error",
        id,
        message: "offline: fovead closed the connection (code 1006); requests were not retried",
      });
    }
    this.listeners.clear();
    this.closeListeners.clear();
    for (const listener of closeListeners) listener();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.closeListeners.clear();
  }
}

interface FakeLine {
  id: string;
  title: string;
  parent_line_id: string | null;
  selected_message_ids: string[];
  created_at: string;
}

class FakeBackend {
  readonly transports: ControlledTransport[] = [];
  readonly configs: { url: string; token: string }[] = [];
  failHomes = false;
  readonly lines: FakeLine[] = [
    {
      id: "c1",
      title: "主线",
      parent_line_id: null,
      selected_message_ids: [],
      created_at: "2026-01-02T00:00:00Z",
    },
    {
      id: "c2",
      title: "另一条",
      parent_line_id: null,
      selected_message_ids: [],
      created_at: "2026-01-01T00:00:00Z",
    },
  ];
  readonly messages = new Map<string, { id: string; role: string; text: string }[]>([
    [
      "c1",
      [
        { id: "m1", role: "user", text: "旧问题" },
        { id: "m2", role: "assistant", text: "旧回复" },
      ],
    ],
  ]);

  createTransport(config: { url: string; token: string }): ControlledTransport {
    this.configs.push({ ...config });
    const transport = new ControlledTransport(this, this.transports.length + 1);
    this.transports.push(transport);
    return transport;
  }

  handleRpc(transport: ControlledTransport, request: RpcRequest): void {
    const params = request.params;
    const homeId = String(params.homeId ?? "");
    const reply = (value: unknown) => {
      queueMicrotask(() => transport.emit({ type: "result", id: request.id, value }));
    };
    const fail = (message: string) => {
      queueMicrotask(() => transport.emit({ type: "error", id: request.id, message }));
    };
    switch (request.method) {
      case "homes.list":
        if (this.failHomes) {
          fail("connect refused");
          return;
        }
        reply([{ id: "h1", name: "Studio", isDefault: true }]);
        return;
      case "agents.list":
        reply([
          {
            id: "a1",
            name: "First Agent",
            homeId: "h1",
            model: "model-one",
            permissionMode: "ask",
          },
        ]);
        return;
      case "projects.list":
        reply([]);
        return;
      case "conversations.list":
        reply(this.lines.map((line) => ({ ...line })));
        return;
      case "runs.list":
        reply({ items: [], before: null, hasMore: false });
        return;
      case "runs.active":
        reply([]);
        return;
      case "queue.list":
        reply({ items: [] });
        return;
      case "conversations.bindAgent":
        reply({
          lineId: String(params.conversationId ?? ""),
          projectId: null,
          worktreePath: null,
          worktreeBranch: null,
          agentId: typeof params.agentId === "string" ? params.agentId : null,
          model: typeof params.model === "string" ? params.model : null,
          permissionMode: typeof params.permissionMode === "string" ? params.permissionMode : null,
          workspaceGeneration: 0,
        });
        return;
      case "messages.list": {
        const conversationId = String(params.conversationId ?? "");
        reply({
          items: (this.messages.get(conversationId) ?? []).map((message) => ({ ...message })),
          before: null,
          hasMore: false,
        });
        return;
      }
      case "attention.list":
        reply({
          homeId,
          needsHuman: [],
          machine: [],
          settled: [],
          counts: { needsHuman: 0, machine: 0, settled: 0 },
        });
        return;
      case "conversations.merges":
        reply({ merges: [] });
        return;
      case "agents.discover":
        reply([]);
        return;
      default:
        fail(`unknown method ${request.method}`);
    }
  }
}

function makeHarness(options: { baseDelayMs?: number; maxDelayMs?: number } = {}) {
  const backend = new FakeBackend();
  const clock = new ManualClock();
  const persisted: UiPrefs[] = [];
  const prefs = initialPrefs();
  const store = new FoveaStore({
    connect: (config) => backend.createTransport(config),
    prefs,
    persist: (next) => {
      persisted.push({ ...next, drafts: { ...next.drafts } });
    },
    now: () => 1000,
    reconnect: {
      baseDelayMs: options.baseDelayMs ?? 100,
      maxDelayMs: options.maxDelayMs ?? 500,
      clock,
    },
  });
  return { store, backend, clock, persisted };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

test("drops reconnect, refresh views, and resume the active run from its cursor", async () => {
  const { store, backend, clock, persisted } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  const first = backend.transports[0];
  expect(await store.send("继续写")).toBe("prompted");
  const runId = store.currentRun()?.id ?? "";
  store.setDraft("h1:c1", "未发送的草稿");
  expect(first.prompts.length).toBe(1);

  first.emit({ type: "delta", id: runId, seq: 1, text: "甲" });
  first.emit({ type: "delta", id: runId, seq: 2, text: "乙" });
  expect(store.currentRun()?.text).toBe("甲乙");

  // Server-side state moved on while the socket was gone.
  backend.messages.set("c1", [
    { id: "m1", role: "user", text: "旧问题" },
    { id: "m2", role: "assistant", text: "旧回复" },
    { id: "m3", role: "user", text: "继续写" },
    { id: "m4", role: "assistant", text: "甲乙丙" },
  ]);

  first.drop();
  // Reconnecting keeps the UI stable: run, conversation, messages and drafts.
  expect(store.connection()).toBe("connecting");
  expect(store.currentRun()?.id).toBe(runId);
  expect(store.currentRun()?.text).toBe("甲乙");
  expect(store.conversationId()).toBe("c1");
  expect(store.messagesFor("h1", "c1").some((message) => message.text === "旧回复")).toBe(true);
  expect(store.draft()).toBe("未发送的草稿");
  expect(clock.pending).toBe(1);
  expect(clock.pendingDelays).toEqual([100]);
  expect(backend.transports.length).toBe(1);

  clock.advance(100);
  await flush();
  expect(backend.transports.length).toBe(2);
  const second = backend.transports[1];
  expect(store.connection()).toBe("online");

  const methods = second.rpcs.map((request) => request.method);
  for (const method of [
    "homes.list",
    "agents.list",
    "conversations.list",
    "messages.list",
    "attention.list",
    "conversations.merges",
  ]) {
    expect(methods).toContain(method);
  }
  // Refresh runs first, then one explicit resume from the persisted cursor.
  expect(second.resumes).toEqual([{ type: "resume", id: runId, after: 2 }]);
  expect(second.sent[second.sent.length - 1]).toEqual({
    type: "resume",
    id: runId,
    after: 2,
  });
  // Prompts are never re-sent; only the original transport saw the prompt.
  expect(second.prompts.length).toBe(0);
  expect(backend.transports.reduce((total, t) => total + t.prompts.length, 0)).toBe(1);
  // Credentials stay in memory: neither token nor URL reaches persistence.
  expect(
    persisted.every((prefs) => {
      const saved = serializePrefs(prefs);
      return !saved.includes(TOKEN) && !saved.includes(URL);
    }),
  ).toBe(true);

  // Replay duplicates at/below the cursor are dropped; later deltas apply once.
  second.emit({ type: "delta", id: runId, seq: 2, text: "乙" });
  expect(store.currentRun()?.text).toBe("甲乙");
  second.emit({ type: "delta", id: runId, seq: 3, text: "丙" });
  expect(store.currentRun()?.text).toBe("甲乙丙");
  expect(store.draft()).toBe("未发送的草稿");
  expect(store.drafts()["h1:c1"]).toBe("未发送的草稿");
  second.emit({ type: "done", id: runId, seq: 4 });
  await flush();

  expect(store.currentRun()).toBe(null);
  expect(store.draft()).toBe("未发送的草稿");
  expect(store.drafts()["h1:c1"]).toBe("未发送的草稿");
  expect(store.connection()).toBe("online");
  expect(store.messagesFor("h1", "c1").map((message) => message.text)).toEqual([
    "旧问题",
    "旧回复",
    "继续写",
    "甲乙丙",
  ]);
  expect(clock.pending).toBe(0);
  expect(first.listenerCount).toBe(0);
});

test("a reconnect also recovers from an offline run error without a close event", async () => {
  const { store, backend, clock } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  const first = backend.transports[0];
  expect(await store.send("掉线重试")).toBe("prompted");
  const runId = store.currentRun()?.id ?? "";
  first.emit({ type: "delta", id: runId, seq: 1, text: "开" });

  // The run's offline error arrives alongside the close notification; the
  // runtime must schedule one reconnect, not two.
  first.drop({ offlineFor: [runId] });
  expect(store.connection()).toBe("connecting");
  expect(clock.pending).toBe(1);
  expect(store.currentRun()?.text).toBe("开");

  clock.advance(100);
  await flush();
  expect(backend.transports.length).toBe(2);
  expect(backend.transports[1].resumes).toEqual([{ type: "resume", id: runId, after: 1 }]);
  expect(clock.pending).toBe(0);
});

test("manual disconnect cancels pending reconnects and never opens a new transport", async () => {
  const { store, backend, clock } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  const first = backend.transports[0];
  first.drop();
  expect(clock.pending).toBe(1);
  expect(store.connection()).toBe("connecting");

  store.disconnect();
  expect(store.connection()).toBe("offline");
  expect(clock.pending).toBe(0);
  clock.advance(10_000);
  await flush();
  expect(backend.transports.length).toBe(1);
  expect(store.connection()).toBe("offline");

  // A direct disconnect while online also leaves no retry behind.
  expect(await store.connect(URL, TOKEN)).toBe(true);
  const second = backend.transports[1];
  store.disconnect();
  expect(second.closed).toBe(true);
  expect(clock.pending).toBe(0);
  clock.advance(10_000);
  await flush();
  expect(backend.transports.length).toBe(2);
});

test("reconnect attempts use bounded backoff, reset after success, and keep views", async () => {
  const { store, backend, clock } = makeHarness({ baseDelayMs: 100, maxDelayMs: 500 });
  expect(await store.connect(URL, TOKEN)).toBe(true);
  const first = backend.transports[0];
  backend.failHomes = true;
  first.drop();
  expect(clock.pendingDelays).toEqual([100]);

  clock.advance(100);
  await flush();
  expect(backend.transports.length).toBe(2);
  expect(clock.pendingDelays).toEqual([200]);

  clock.advance(200);
  await flush();
  expect(backend.transports.length).toBe(3);
  expect(clock.pendingDelays).toEqual([400]);

  clock.advance(400);
  await flush();
  expect(backend.transports.length).toBe(4);
  expect(clock.pendingDelays).toEqual([500]);

  clock.advance(500);
  await flush();
  expect(backend.transports.length).toBe(5);
  expect(clock.pendingDelays).toEqual([500]);
  expect(clock.scheduledDelays).toEqual([100, 200, 400, 500, 500]);
  // Failed retries keep the previous views and stay in "connecting".
  expect(store.connection()).toBe("connecting");
  expect(store.homeId()).toBe("h1");
  expect(store.conversationId()).toBe("c1");

  backend.failHomes = false;
  clock.advance(500);
  await flush();
  expect(backend.transports.length).toBe(6);
  expect(store.connection()).toBe("online");
  expect(clock.pending).toBe(0);

  // A later disconnect starts from the base delay again.
  backend.transports[5].drop();
  expect(clock.pendingDelays).toEqual([100]);

  store.disconnect();
  expect(clock.pending).toBe(0);
  clock.advance(10_000);
  await flush();
  expect(backend.transports.length).toBe(6);
});

test("a rejected resume settles the run as an explicit error and refreshes messages", async () => {
  const { store, backend, clock } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  expect(await store.send("会失败")).toBe("prompted");
  const runId = store.currentRun()?.id ?? "";
  store.setDraft("h1:c1", "保留的草稿");
  const first = backend.transports[0];
  first.emit({ type: "delta", id: runId, seq: 1, text: "部分" });
  backend.messages.set("c1", [
    { id: "m1", role: "user", text: "旧问题" },
    { id: "m2", role: "assistant", text: "旧回复" },
    { id: "m3", role: "user", text: "会失败" },
    { id: "m4", role: "assistant", text: "已落库" },
  ]);

  first.drop();
  clock.advance(100);
  await flush();
  const second = backend.transports[1];
  expect(second.resumes).toEqual([{ type: "resume", id: runId, after: 1 }]);
  const messageCalls = second.rpcs.filter((request) => request.method === "messages.list").length;

  // fovead restarted and no longer knows the run.
  second.emit({ type: "error", id: runId, message: `unknown run: ${runId}` });
  await flush();

  expect(store.currentRun()).toBe(null);
  expect(store.runs()).toEqual({});
  const notes = store.notesFor("c1");
  expect(notes.length).toBe(1);
  expect(notes[0].kind).toBe("error");
  expect(notes[0].message).toContain("unknown run");
  expect(store.draft()).toBe("保留的草稿");
  expect(store.drafts()["h1:c1"]).toBe("保留的草稿");
  expect(store.notice()).toBe(null);
  expect(store.messagesFor("h1", "c1").map((message) => message.text)).toEqual([
    "旧问题",
    "旧回复",
    "会失败",
    "已落库",
  ]);
  expect(
    second.rpcs.filter((request) => request.method === "messages.list").length,
  ).toBeGreaterThan(messageCalls);
  expect(store.connection()).toBe("online");
  expect(backend.transports.reduce((total, t) => total + t.prompts.length, 0)).toBe(1);
});

test("a sequence gap error resumes explicitly from the cursor without duplicating deltas", async () => {
  const { store, backend } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  expect(await store.send("产生缺口")).toBe("prompted");
  const transport = backend.transports[0];
  const runId = store.currentRun()?.id ?? "";
  transport.emit({ type: "delta", id: runId, seq: 1, text: "一" });
  expect(store.currentRun()?.text).toBe("一");

  transport.emit({
    type: "error",
    id: runId,
    reason: "sequence-gap",
    message:
      'sequence gap for run "' +
      runId +
      '": expected seq 2, received 3; send { type: "resume", id, after: 1 } to replay the missing events; no prompt was re-sent',
  });
  expect(transport.resumes).toEqual([{ type: "resume", id: runId, after: 1 }]);
  expect(transport.prompts.length).toBe(1);

  // Replay repeats seq 1 (dropped), then fills 2 and 3.
  transport.emit({ type: "delta", id: runId, seq: 1, text: "一" });
  transport.emit({ type: "delta", id: runId, seq: 2, text: "二" });
  expect(store.currentRun()?.text).toBe("一二");
  transport.emit({ type: "delta", id: runId, seq: 3, text: "三" });
  transport.emit({ type: "done", id: runId, seq: 4 });
  await flush();

  expect(store.currentRun()).toBe(null);
  expect(store.notesFor("c1").length).toBe(0);
  expect(backend.transports.reduce((total, t) => total + t.prompts.length, 0)).toBe(1);
});

test("a subscription lag error resumes from the cursor instead of failing the run", async () => {
  const { store, backend } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  expect(await store.send("产生背压")).toBe("prompted");
  const transport = backend.transports[0];
  const runId = store.currentRun()?.id ?? "";
  transport.emit({ type: "delta", id: runId, seq: 1, text: "一" });
  expect(store.currentRun()?.text).toBe("一");

  // Backpressure is a subscription failure with a structured code and a
  // message that mentions neither "sequence gap" nor "offline".
  transport.emit({
    type: "error",
    id: runId,
    code: "SUBSCRIBER_LAGGED",
    message: "subscriber fell behind; resume from last sequence",
  });
  expect(transport.resumes).toEqual([{ type: "resume", id: runId, after: 1 }]);
  expect(store.currentRun()?.id).toBe(runId);
  expect(store.notesFor("c1")).toEqual([]);
  expect(transport.prompts.length).toBe(1);

  transport.emit({ type: "delta", id: runId, seq: 1, text: "一" });
  transport.emit({ type: "delta", id: runId, seq: 2, text: "二" });
  transport.emit({ type: "done", id: runId, seq: 3 });
  await flush();

  expect(store.currentRun()).toBe(null);
  expect(store.notesFor("c1")).toEqual([]);
  expect(backend.transports.reduce((total, t) => total + t.prompts.length, 0)).toBe(1);
});

test("a directly observed out-of-order event is dropped and triggers a cursor resume", async () => {
  const { store, backend } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  expect(await store.send("越级事件")).toBe("prompted");
  const transport = backend.transports[0];
  const runId = store.currentRun()?.id ?? "";
  transport.emit({ type: "delta", id: runId, seq: 1, text: "一" });
  transport.emit({ type: "delta", id: runId, seq: 3, text: "跳到三" });

  // The future event is neither applied nor allowed to advance the cursor.
  expect(store.currentRun()?.text).toBe("一");
  expect(transport.resumes).toEqual([{ type: "resume", id: runId, after: 1 }]);

  transport.emit({ type: "delta", id: runId, seq: 2, text: "二" });
  transport.emit({ type: "delta", id: runId, seq: 3, text: "三" });
  expect(store.currentRun()?.text).toBe("一二三");
  transport.emit({ type: "done", id: runId, seq: 4 });
  await flush();
  expect(store.currentRun()).toBe(null);
  expect(transport.prompts.length).toBe(1);
});

test("state refresh on reconnect does not disturb a branch draft or its selection", async () => {
  const { store, backend, clock } = makeHarness();
  expect(await store.connect(URL, TOKEN)).toBe(true);
  store.beginBranch("m1");
  expect(store.conversationId()).toBe(null);
  expect(store.draftParentId()).toBe("c1");
  expect(store.draftContextIds()).toEqual(["m1"]);
  const slot = store.draftKey() ?? "";
  store.setDraft(slot, "分支里写了一半");

  backend.transports[0].drop();
  expect(store.connection()).toBe("connecting");
  expect(store.draft()).toBe("分支里写了一半");
  expect(store.draftParentId()).toBe("c1");
  expect(store.draftContextIds()).toEqual(["m1"]);
  expect(store.conversationId()).toBe(null);

  clock.advance(100);
  await flush();
  expect(store.connection()).toBe("online");
  expect(store.draftKey()).toBe(slot);
  expect(store.draft()).toBe("分支里写了一半");
  expect(store.draftParentId()).toBe("c1");
  expect(store.draftContextIds()).toEqual(["m1"]);
  expect(store.conversationId()).toBe(null);
  expect(store.snapshotPrefs().drafts[slot]).toBe("分支里写了一半");
});
