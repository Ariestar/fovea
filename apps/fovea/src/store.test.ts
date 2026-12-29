import { expect, test } from "nsh/test";
import { defaultPrefs, parsePrefs, serializePrefs } from "./persistence";
import type { UiPrefs } from "./persistence";
import type {
  AgentEvent,
  OutboundRequest,
  PermissionDecisionRequest,
  PromptRequest,
  RpcRequest,
  TransportLike,
} from "./protocol";
import { FoveaStore } from "./store";

interface FakeLine {
  id: string;
  title: string;
  parent_line_id: string | null;
  selected_message_ids: string[];
  created_at: string;
}

class StoreTransport implements TransportLike {
  readonly sent: OutboundRequest[] = [];
  readonly prompts: PromptRequest[] = [];
  readonly decisions: PermissionDecisionRequest[] = [];
  createParams: { parentId: string | null; messageIds: string[] } | null = null;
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
        { id: "m1", role: "user", text: "第一条" },
        { id: "m2", role: "assistant", text: "第二条" },
      ],
    ],
  ]);
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private counter = 0;

  send(request: OutboundRequest): void {
    this.sent.push(request);
    if (request.type === "prompt") {
      this.prompts.push(request);
      return;
    }
    if (request.type === "permissionDecision") {
      this.decisions.push(request);
      return;
    }
    if (request.type !== "rpc") return;
    this.handleRpc(request);
  }
  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  close(): void {}
  emit(event: AgentEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }
  private reply(id: string, value: unknown): void {
    queueMicrotask(() => this.emit({ type: "result", id, value }));
  }
  private handleRpc(request: RpcRequest): void {
    const params = request.params;
    const homeId = String(params.homeId ?? "");
    switch (request.method) {
      case "homes.list":
        this.reply(request.id, [
          { id: "h1", name: "Studio", isDefault: true },
          { id: "h2", name: "No Agents", isDefault: false },
        ]);
        return;
      case "agents.list":
        this.reply(
          request.id,
          homeId === "h1"
            ? [
                {
                  id: "a1",
                  name: "First Agent",
                  homeId: "h1",
                  model: "model-one",
                  permissionMode: "ask",
                },
                {
                  id: "a2",
                  name: "Second Agent",
                  homeId: "h1",
                  model: "model-two",
                  permissionMode: "full_access",
                },
              ]
            : [],
        );
        return;
      case "conversations.list":
        this.reply(request.id, homeId === "h1" ? this.lines.map((line) => ({ ...line })) : []);
        return;
      case "messages.list": {
        const conversationId = String(params.conversationId ?? "");
        this.reply(request.id, (this.messages.get(conversationId) ?? []).map((m) => ({ ...m })));
        return;
      }
      case "conversations.create": {
        this.counter += 1;
        const parentId = typeof params.parentId === "string" ? params.parentId : null;
        const ids = Array.isArray(params.messageIds)
          ? params.messageIds.filter((id): id is string => typeof id === "string")
          : [];
        this.createParams = { parentId, messageIds: ids };
        const line: FakeLine = {
          id: `new-${this.counter}`,
          title: String(params.title ?? "新想法"),
          parent_line_id: parentId,
          selected_message_ids: ids,
          created_at: `2026-02-0${this.counter}T00:00:00Z`,
        };
        this.lines.push(line);
        this.messages.set(line.id, []);
        this.reply(request.id, { ...line });
        return;
      }
      default:
        this.emit({ type: "error", id: request.id, message: `unknown method ${request.method}` });
    }
  }
}

function makeStore(prefs: UiPrefs = defaultPrefs()): { store: FoveaStore; transport: StoreTransport } {
  const transport = new StoreTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs,
    persist: () => {},
  });
  return { store, transport };
}
async function connected(prefs: UiPrefs = defaultPrefs()): Promise<{
  store: FoveaStore;
  transport: StoreTransport;
}> {
  const created = makeStore(prefs);
  const ok = await created.store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64));
  expect(ok).toBe(true);
  return created;
}

test("defaults to the first available Agent and remembers choices per conversation", async () => {
  const { store, transport } = await connected();
  expect(store.homeId()).toBe("h1");
  expect(store.conversationId()).toBe("c1");
  expect(store.selectedAgentId()).toBe("a1");
  expect(store.agent()?.model).toBe("model-one");
  expect(store.agent()?.permissionMode).toBe("ask");

  expect(store.selectAgent("a2")).toBe(true);
  expect(store.selectedAgentId()).toBe("a2");
  expect(store.snapshotPrefs().agentByConversation["h1:c1"]).toBe("a2");

  await store.selectConversation("c2");
  expect(store.selectedAgentId()).toBe("a1");
  store.selectAgent("a2");
  expect(store.snapshotPrefs().agentByConversation["h1:c2"]).toBe("a2");

  await store.selectConversation("c1");
  expect(store.selectedAgentId()).toBe("a2");
  await store.selectConversation("c2");
  expect(store.selectedAgentId()).toBe("a2");

  // Round-trip persistence keeps per-conversation choices; old data falls
  // back to the first available Agent rather than a record-only mode.
  const restored = parsePrefs(serializePrefs(store.snapshotPrefs()));
  expect(restored.agentByConversation["h1:c1"]).toBe("a2");
  const legacy = parsePrefs(
    JSON.stringify({ agentByHome: { h1: null }, agentByConversation: undefined }),
  );
  expect(legacy.agentByConversation).toEqual({});
  expect(store.selectAgent("missing")).toBe(false);
  expect(store.selectAgent(null)).toBe(true);
  expect(store.selectedAgentId()).toBe("a1");
  expect(transport.prompts.length).toBe(0);
});

test("online Send without an Agent keeps the draft and never records or fakes a run", async () => {
  const { store, transport } = await connected();
  await store.selectHome("h2");
  expect(store.agents().length).toBe(0);
  expect(store.selectedAgentId()).toBe(null);
  expect(store.agent()).toBe(null);

  store.setDraft(store.draftKey() ?? "", "没有 Agent 的想法");
  const outcome = await store.send("没有 Agent 的想法");
  expect(outcome).toBe("no-agent");
  expect(store.draft()).toBe("没有 Agent 的想法");
  expect(store.currentRun()).toBe(null);
  expect(transport.prompts.length).toBe(0);
  expect(transport.sent.some((request) => request.type === "rpc" && request.method === "messages.add")).toBe(false);
  expect(store.notice() ?? "").toContain("Park");
  expect(store.notice() ?? "").not.toContain("暂存");
});

test("offline Send parks locally and clears the draft without a fake reply", async () => {
  const { store } = makeStore();
  expect(store.connection()).toBe("offline");
  store.setDraft(store.draftKey() ?? "", "离线想法");
  const outcome = await store.send("离线想法");
  expect(outcome).toBe("stashed");
  expect(store.draft()).toBe("");
  expect(store.stash().length).toBe(1);
  expect(store.stash()[0].text).toBe("离线想法");
  expect(store.currentRun()).toBe(null);
  expect(store.notice() ?? "").toContain("Park");
  expect(store.notice() ?? "").not.toContain("暂存");
});

test("beginBranch(messageId) keeps the parent draft and creates the child on first Send", async () => {
  const { store, transport } = await connected();
  store.setDraft("h1:c1", "父分支草稿");
  store.selectAgent("a2");
  store.beginBranch("m1");
  expect(store.conversationId()).toBe(null);
  expect(store.draftParentId()).toBe("c1");
  expect(store.draftContextIds()).toEqual(["m1"]);
  expect(store.draft()).toBe("");
  expect(store.agent()?.id).toBe("a2");
  expect(store.drafts()["h1:c1"]).toBe("父分支草稿");
  // The outer pane's blank right-drag may call beginBranch() after the row
  // gesture; an already-open draft for this parent must not be reset.
  store.beginBranch();
  expect(store.draftContextIds()).toEqual(["m1"]);

  const outcome = await store.send("第一句，创建子分支");
  expect(outcome).toBe("prompted");
  const child = store.conversation();
  expect(child?.parentId).toBe("c1");
  expect(child?.contextMessageIds).toEqual(["m1"]);
  expect(child?.title).toBe("第一句，创建子分支");
  expect(store.draftContextIds()).toEqual([]);
  expect(store.drafts()["h1:c1"]).toBe("父分支草稿");
  expect(store.selectedAgentId()).toBe("a2");
  const activeKey = store.key() ?? "";
  expect(store.snapshotPrefs().agentByConversation[activeKey]).toBe("a2");
  expect(transport.prompts.length).toBe(1);
  expect(transport.prompts[0].permissionMode).toBe("full_access");
  expect(transport.prompts[0].conversationId).toBe(child?.id ?? "");
  expect(transport.createParams?.messageIds).toEqual(["m1"]);
  expect(transport.createParams?.parentId).toBe("c1");

  // The blank quick-fork path still creates a blank child without context.
  await store.selectConversation("c1");
  store.beginBranch();
  expect(store.draftContextIds()).toEqual([]);
  expect(await store.send("空白开始")).toBe("prompted");
  expect(store.conversation()?.parentId).toBe("c1");
  expect(store.conversation()?.contextMessageIds).toEqual([]);
  expect(transport.createParams?.messageIds ?? []).toEqual([]);
  expect(store.drafts()["h1:c1"]).toBe("父分支草稿");
});

test("tool calls update by callId, plan updates, and permission decisions are safe", async () => {
  const { store, transport } = await connected();
  store.setDraft("h1:c1", "检查权限");
  expect(await store.send("检查权限")).toBe("prompted");
  const run = store.currentRun();
  expect(run).not.toBe(null);
  const runId = run?.id ?? "";

  transport.emit({
    type: "tool",
    id: runId,
    callId: "call_1",
    title: "运行测试",
    kind: "execute",
    status: "in_progress",
    details: "bun test",
  });
  transport.emit({
    type: "tool",
    id: runId,
    callId: "call_1",
    title: "运行测试（更新）",
    status: "completed",
  });
  transport.emit({
    type: "tool",
    id: runId,
    callId: "call_2",
    title: "读取文件",
    status: "pending",
  });
  let current = store.currentRun();
  expect(current?.tools.length).toBe(2);
  expect(current?.tools[0].callId).toBe("call_1");
  expect(current?.tools[0].title).toBe("运行测试（更新）");
  expect(current?.tools[0].status).toBe("completed");
  expect(current?.tools[0].details).toBe("bun test");
  expect(current?.tools[1].callId).toBe("call_2");

  transport.emit({
    type: "plan",
    id: runId,
    entries: [
      { content: "确认", priority: "high", status: "completed" },
      { content: "验证", priority: "medium", status: "in_progress" },
      { content: "收尾" },
    ],
  });
  current = store.currentRun();
  expect(current?.plan?.length).toBe(3);
  expect(current?.plan?.[1]).toEqual({ content: "验证", priority: "medium", status: "in_progress" });

  transport.emit({
    type: "permission",
    id: runId,
    requestId: "req_1",
    title: "允许运行命令？",
    options: [
      { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
      { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
    ],
  });
  expect(store.currentRun()?.permissions.length).toBe(1);
  expect(store.decidePermission("req_1", "not_offered")).toBe(false);
  expect(transport.decisions.length).toBe(0);

  expect(store.decidePermission("req_1", "allow_once")).toBe(true);
  expect(store.decidePermission("req_1", "allow_once")).toBe(false);
  expect(store.currentRun()?.permissions[0].busy).toBe(true);
  expect(store.currentRun()?.permissions[0].pendingOptionId).toBe("allow_once");
  expect(transport.decisions.length).toBe(1);
  expect(transport.decisions[0]).toMatchObject({
    type: "permissionDecision",
    requestId: "req_1",
    optionId: "allow_once",
  });
  // A validation/transport error addressed to the decision clears the pending
  // flag quietly so the person can choose again.
  transport.emit({
    type: "error",
    id: transport.decisions[0].id,
    message: "permission request is no longer pending",
  });
  expect(store.currentRun()?.permissions[0].busy).toBe(false);
  expect(store.currentRun()?.permissions[0].error).toBe("permission request is no longer pending");

  // Cancelling the run clears runs, tools, plans and pending permissions.
  transport.emit({ type: "delta", id: runId, text: "部分输出" });
  store.cancelRun();
  expect(store.currentRun()?.status).toBe("cancelling");
  expect(store.decidePermission("req_1", "allow_once")).toBe(false);
  transport.emit({ type: "error", id: runId, message: "cancelled" });
  expect(store.currentRun()).toBe(null);
  expect(store.notesFor("c1").some((note) => note.kind === "cancelled")).toBe(true);
});

test("permission null answers as cancelled and disconnect clears active state", async () => {
  const { store, transport } = await connected();
  expect(await store.send("需要权限")).toBe("prompted");
  const runId = store.currentRun()?.id ?? "";
  transport.emit({
    type: "permission",
    id: runId,
    requestId: "req_null",
    title: "允许访问？",
    options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }],
  });
  expect(store.decidePermission("req_null", null)).toBe(true);
  expect(transport.decisions[0].optionId).toBe(null);
  expect(store.currentRun()?.permissions[0].busy).toBe(true);
  // Once the agent resumes (any later run event), answered prompts clear.
  transport.emit({ type: "delta", id: runId, text: "继续" });
  expect(store.currentRun()?.permissions.length).toBe(0);
  // A later permission event is a fresh request and is answerable again.
  transport.emit({
    type: "permission",
    id: runId,
    requestId: "req_null",
    title: "允许访问？",
    options: [{ optionId: "allow_once", name: "允许一次", kind: "allow_once" }],
  });
  expect(store.currentRun()?.permissions[0].busy).toBe(false);
  store.disconnect();
  expect(store.connection()).toBe("offline");
  expect(store.currentRun()).toBe(null);
  expect(store.runs()).toEqual({});
  expect(store.decidePermission("req_null", "allow_once")).toBe(false);
});
