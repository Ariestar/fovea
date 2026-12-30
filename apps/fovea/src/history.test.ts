import { expect, test } from "nsh/test";
import { defaultPrefs } from "./persistence";
import type { AgentEvent, OutboundRequest, TransportLike } from "./protocol";
import { FoveaStore } from "./store";
import { mergeLatestById, parseHistoryPage, prependOlder } from "./history";

interface FixtureMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
}

function makeRun(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `run-${index}`,
    conversationId: "c1",
    userMessageId: `u-${index}`,
    assistantMessageId: null,
    agentId: "a1",
    model: null,
    permissionMode: "ask",
    status: "completed",
    error: null,
    text: `reply-${index}`,
    tools: [],
    plan: null,
    createdAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}Z`,
    updatedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}Z`,
    ...overrides,
  };
}

function cursorOffset(cursor: string): number {
  const raw = cursor.startsWith("v1:") ? cursor.slice(3) : cursor;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid cursor");
  return value;
}

function slicePage<T>(
  items: readonly T[],
  before: unknown,
  pageSize: number,
  mapItem: (item: T) => unknown,
): { items: unknown[]; before: string | null; hasMore: boolean } {
  const total = items.length;
  const end =
    typeof before === "string" ? Math.min(cursorOffset(before), total) : total;
  const start = Math.max(0, end - pageSize);
  const hasMore = start > 0;
  return {
    items: items.slice(start, end).map(mapItem),
    before: hasMore ? `v1:${start}` : null,
    hasMore,
  };
}

class PagedTransport implements TransportLike {
  readonly rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  messages: FixtureMessage[] = [];
  runs: Record<string, unknown>[] = [];
  readonly oversizedMessages = new Set<string>();
  readonly oversizedRuns = new Set<string>();
  messagePageSize = 2;
  runPageSize = 2;
  contentChunkChars = 64;
  searchHits: Array<{
    conversationId: string;
    messageId: string;
    title: string;
    role: string;
    snippet: string;
  }> = [];
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private closed = false;

  send(request: OutboundRequest): void {
    if (this.closed || request.type !== "rpc") return;
    this.rpcs.push({ method: request.method, params: request.params });
    let value: unknown;
    try {
      value = this.handle(request.method, request.params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      queueMicrotask(() => this.emit({ type: "error", id: request.id, message }));
      return;
    }
    queueMicrotask(() => this.emit({ type: "result", id: request.id, value }));
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  private emit(event: AgentEvent): void {
    if (this.closed) return;
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  private messageItem(message: FixtureMessage): unknown {
    if (!this.oversizedMessages.has(message.id)) return { ...message };
    const totalChars = Array.from(message.text).length;
    return {
      id: message.id,
      role: message.role,
      text: "",
      truncated: true,
      contentRef: {
        kind: "message",
        messageId: message.id,
        totalChars,
        chunkChars: this.contentChunkChars,
      },
    };
  }

  private runItem(run: Record<string, unknown>): unknown {
    const id = String(run.id ?? "");
    if (!this.oversizedRuns.has(id)) return { ...run };
    const serialized = JSON.stringify(run);
    const totalChars = Array.from(serialized).length;
    return {
      id,
      conversationId: run.conversationId,
      userMessageId: run.userMessageId,
      assistantMessageId: run.assistantMessageId,
      agentId: run.agentId,
      model: run.model,
      permissionMode: run.permissionMode,
      status: run.status,
      error: null,
      text: "",
      tools: [],
      plan: null,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      truncated: true,
      contentRef: {
        kind: "run",
        runId: id,
        totalChars,
        chunkChars: this.contentChunkChars,
      },
    };
  }

  private chunk(
    text: string,
    params: Record<string, unknown>,
  ): { text: string; offset: number; nextOffset: number | null; totalChars: number } {
    const chars = Array.from(text);
    const offset = typeof params.offset === "number" ? params.offset : 0;
    const slice = chars.slice(offset, offset + this.contentChunkChars);
    const nextOffset = offset + slice.length < chars.length ? offset + slice.length : null;
    return {
      text: slice.join(""),
      offset,
      nextOffset,
      totalChars: chars.length,
    };
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "homes.list":
        return [{ id: "h1", name: "Studio", isDefault: true }];
      case "agents.list":
        return [
          {
            id: "a1",
            name: "Agent",
            homeId: "h1",
            model: null,
            permissionMode: "ask",
          },
        ];
      case "projects.list":
        return [];
      case "conversations.list":
        return [
          {
            id: "c1",
            title: "Chat",
            parent_line_id: null,
            selected_message_ids: [],
            created_at: "2026-01-01T00:00:00Z",
          },
        ];
      case "conversations.merges":
        return { merges: [] };
      case "conversations.bindAgent":
        return {
          lineId: "c1",
          projectId: null,
          worktreePath: null,
          worktreeBranch: null,
          agentId: params.agentId ?? null,
          model: null,
          permissionMode: null,
          workspaceGeneration: 0,
        };
      case "conversations.search":
        return this.searchHits;
      case "attention.list":
        return {
          homeId: "h1",
          needsHuman: [],
          machine: [],
          settled: [],
          counts: { needsHuman: 0, machine: 0, settled: 0 },
        };
      case "runs.active":
        return [];
      case "messages.list":
        return slicePage(this.messages, params.before, this.messagePageSize, (message) =>
          this.messageItem(message),
        );
      case "messages.content": {
        const messageId = String(params.messageId ?? "");
        const message = this.messages.find((item) => item.id === messageId);
        if (!message) throw new Error("message not found");
        const chunk = this.chunk(message.text, params);
        return { id: message.id, role: message.role, ...chunk };
      }
      case "runs.list":
        return slicePage(this.runs, params.before, this.runPageSize, (run) => this.runItem(run));
      case "runs.content": {
        const runId = String(params.runId ?? "");
        const run = this.runs.find((item) => item.id === runId);
        if (!run) throw new Error("run not found");
        return { runId, ...this.chunk(JSON.stringify(run), params) };
      }
      default:
        return null;
    }
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

async function connect(transport: PagedTransport): Promise<FoveaStore> {
  const store = new FoveaStore({
    connect: () => transport,
    prefs: defaultPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
  return store;
}

test("history page helpers accept legacy arrays and preserve loaded prefixes", () => {
  expect(parseHistoryPage([{ id: "m1" }])).toEqual({
    items: [{ id: "m1" }],
    before: null,
    hasMore: false,
  });
  expect(parseHistoryPage({ items: [{ id: "m2" }], before: "v1:1", hasMore: true })).toEqual({
    items: [{ id: "m2" }],
    before: "v1:1",
    hasMore: true,
  });
  expect(parseHistoryPage({ items: [], before: null, hasMore: true })).toEqual({
    items: [],
    before: null,
    hasMore: false,
  });
  expect(
    prependOlder([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]).map((item) => item.id),
  ).toEqual(["a", "b", "c"]);
  expect(
    mergeLatestById(
      [{ id: "a" }, { id: "b" }, { id: "c" }],
      [{ id: "b" }, { id: "c" }, { id: "d" }],
    ),
  ).toEqual({
    items: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
    preservedOlder: true,
  });
  expect(
    mergeLatestById([{ id: "a" }], [{ id: "b" }, { id: "c" }]),
  ).toEqual({
    items: [{ id: "b" }, { id: "c" }],
    preservedOlder: false,
  });
});

test("message history loads the latest page first and prepends older pages", async () => {
  const transport = new PagedTransport();
  transport.messagePageSize = 2;
  transport.messages = ["m1", "m2", "m3", "m4", "m5"].map((id, index) => ({
    id,
    role: index % 2 === 0 ? "user" : "assistant",
    text: `message ${index + 1}`,
  }));
  const store = await connect(transport);
  expect(store.messagesFor("h1", "c1").map((message) => message.id)).toEqual(["m4", "m5"]);
  expect(store.hasOlderMessages()).toBe(true);

  expect(await store.loadOlderMessages()).toBe(true);
  expect(store.messagesFor("h1", "c1").map((message) => message.id)).toEqual([
    "m2",
    "m3",
    "m4",
    "m5",
  ]);
  expect(await store.loadOlderHistory()).toBe(true);
  expect(store.messagesFor("h1", "c1").map((message) => message.id)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
  ]);
  expect(store.hasOlderMessages()).toBe(false);
  const calls = transport.rpcs.filter((request) => request.method === "messages.list").length;
  expect(await store.loadOlderMessages()).toBe(false);
  expect(transport.rpcs.filter((request) => request.method === "messages.list").length).toBe(calls);
  const cursors = transport.rpcs
    .filter((request) => request.method === "messages.list" && typeof request.params.before === "string")
    .map((request) => request.params.before);
  expect(cursors).toEqual(["v1:3", "v1:1"]);
  store.disconnect();
});

test("a search jump pages back until the matched message is loaded", async () => {
  const transport = new PagedTransport();
  transport.messagePageSize = 10;
  transport.messages = Array.from({ length: 25 }, (_, index) => ({
    id: `m${index + 1}`,
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `message ${index + 1}`,
  }));
  transport.searchHits = [
    {
      conversationId: "c1",
      messageId: "m3",
      title: "Chat",
      role: "user",
      snippet: "message 3",
    },
  ];
  const store = await connect(transport);
  expect(store.messagesFor("h1", "c1").map((message) => message.id)).toEqual(
    Array.from({ length: 10 }, (_, index) => `m${index + 16}`),
  );
  await store.searchMessages("message 3");
  expect(store.messageSearch()[0]?.messageId).toBe("m3");

  await store.focusMessageInConversation("c1", "m3");
  expect(store.messagesFor("h1", "c1").some((message) => message.id === "m3")).toBe(true);
  expect(store.messagesFor("h1", "c1")).toHaveLength(25);
  expect(store.hasOlderMessages()).toBe(false);
  store.disconnect();
});

test("oversized message and run references load their chunks on demand", async () => {
  const transport = new PagedTransport();
  transport.contentChunkChars = 64;
  const bigText = "x".repeat(150);
  transport.messages = [{ id: "m1", role: "user", text: bigText }];
  transport.oversizedMessages.add("m1");
  const bigRun = makeRun(1, {
    text: "y".repeat(180),
    tools: [
      {
        callId: "call-1",
        title: "Big output",
        kind: "execute",
        status: "completed",
        details: "z".repeat(180),
      },
    ],
  });
  transport.runs = [bigRun];
  transport.oversizedRuns.add("run-1");

  const store = await connect(transport);
  await flush();
  expect(store.messagesFor("h1", "c1")[0]?.text).toBe(bigText);
  expect(
    transport.rpcs.filter((request) => request.method === "messages.content").length,
  ).toBeGreaterThan(1);
  const runs = store.persistedRunsFor("c1");
  expect(runs).toHaveLength(1);
  expect(runs[0]?.text).toBe("y".repeat(180));
  expect(runs[0]?.tools[0]?.details).toBe("z".repeat(180));
  expect(
    transport.rpcs.filter((request) => request.method === "runs.content").length,
  ).toBeGreaterThan(1);
  store.disconnect();
});

test("older persisted runs load with the history cursor", async () => {
  const transport = new PagedTransport();
  transport.runPageSize = 1;
  transport.runs = [makeRun(1), makeRun(2), makeRun(3)];
  const store = await connect(transport);
  await flush();
  expect(store.persistedRunsFor("c1").map((run) => run.id)).toEqual(["run-3"]);
  expect(store.hasOlderRuns()).toBe(true);
  expect(await store.loadOlderHistory()).toBe(true);
  expect(store.persistedRunsFor("c1").map((run) => run.id)).toEqual(["run-2", "run-3"]);
  expect(await store.loadOlderRuns()).toBe(true);
  expect(store.persistedRunsFor("c1").map((run) => run.id)).toEqual([
    "run-1",
    "run-2",
    "run-3",
  ]);
  expect(store.hasOlderRuns()).toBe(false);
  store.disconnect();
});
