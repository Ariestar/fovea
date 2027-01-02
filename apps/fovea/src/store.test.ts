import { expect, test } from "nsh/test";
import { initialPrefs, parsePrefs, serializePrefs } from "./persistence";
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
import { FakeTransport } from "./testing/fake-transport";
import { setLocale } from "nsh/i18n";

setLocale("zh-CN");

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
  attentionCalls = 0;
  attentionFailure: string | null = null;
  createFailure: string | null = null;
  cancelFailure: string | null = null;
  mergeFailure: string | null = null;
  readonly instructionRequests: Record<string, unknown>[] = [];
  readonly cancelRequests: Record<string, unknown>[] = [];
  readonly mergeRequests: Record<string, unknown>[] = [];
  readonly instructions: Record<string, unknown>[] = [];
  readonly merges: {
    id: string;
    sourceId: string;
    targetId: string;
    summary: string;
    messageIds: string[];
    createdAt: string;
  }[] = [];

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
  private fail(id: string, message: string): void {
    queueMicrotask(() => this.emit({ type: "error", id, message }));
  }
  private attentionSnapshot(workspaceId: string): unknown {
    const all = this.instructions.filter((item) => item.workspaceId === workspaceId);
    const rank = (reason: unknown) =>
      reason === "dependencyFailed" ? 0 : reason === "permissionRequired" ? 1 : 2;
    const needsHuman = all
      .filter((item) => item.status === "needsHuman")
      .sort((left, right) => rank(left.reason) - rank(right.reason));
    const machine = all.filter(
      (item) =>
        item.status === "waitingMachine" || item.status === "ready" || item.status === "running",
    );
    const settled = all.filter(
      (item) =>
        item.status === "completed" || item.status === "failed" || item.status === "cancelled",
    );
    return {
      workspaceId,
      needsHuman,
      machine,
      settled,
      counts: { needsHuman: needsHuman.length, machine: machine.length, settled: settled.length },
      horizon: null,
    };
  }
  private buildInstruction(params: Record<string, unknown>, now: number): Record<string, unknown> {
    const dependencies = Array.isArray(params.dependencies)
      ? (params.dependencies as { kind: string; key?: string }[])
      : [];
    const capability = typeof params.requiredCapability === "string" ? params.requiredCapability : null;
    const maxAttempts = typeof params.maxAttempts === "number" ? params.maxAttempts : 1;
    const status = dependencies.length > 0 ? "waitingMachine" : capability ? "needsHuman" : "ready";
    return {
      id: `instr-${this.instructions.length + 1}`,
      workspaceId: "h1",
      title: String(params.title ?? ""),
      description: typeof params.description === "string" ? params.description : null,
      requiredCapability: capability,
      status,
      waitingOn: status === "needsHuman" ? "human" : "machine",
      reason:
        status === "waitingMachine"
          ? "conditionsPending"
          : status === "needsHuman"
            ? "permissionRequired"
            : null,
      detail:
        status === "needsHuman" && capability
          ? `capability '${capability}' has not been granted`
          : null,
      neededCapability: status === "needsHuman" ? capability : null,
      availableActions: ["update", "cancel"],
      maxAttempts,
      attempts: 0,
      attemptsRemaining: maxAttempts,
      dependencies,
      dependencyStates: dependencies.map((dep) => ({
        kind: "condition",
        key: dep.key ?? "",
        status: "pending",
        detail: null,
      })),
      acceptanceCriteria: params.acceptanceCriteria,
      acceptanceState: "none",
      outputArtifact: null,
      latestAcceptance: null,
      specVersion: 1,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      cancelledAt: null,
    };
  }
  private handleRpc(request: RpcRequest): void {
    const params = request.params;
    const workspaceId = String(params.workspaceId ?? "");
    switch (request.method) {
      case "session.workspace":
        this.reply(request.id, { id: "h1" });
        return;
      case "projects.list":
        this.reply(request.id, []);
        return;
      case "runs.list":
        this.reply(request.id, { items: [], before: null, hasMore: false });
        return;
      case "runs.active":
        this.reply(request.id, []);
        return;
      case "conversations.bindAgent":
        this.reply(request.id, {
          lineId: String(params.conversationId ?? ""),
          projectId: null,
          worktreePath: null,
          worktreeBranch: null,
          agentId: typeof params.agentId === "string" ? params.agentId : null,
          model: typeof params.model === "string" ? params.model : null,
          workspaceGeneration: 0,
        });
        return;
      case "conversations.bindProject":
        this.reply(request.id, {
          lineId: String(params.conversationId ?? ""),
          projectId: typeof params.projectId === "string" ? params.projectId : null,
          worktreePath: null,
          worktreeBranch: null,
          agentId: null,
          model: null,
        });
        return;
      case "agents.list":
        this.reply(
          request.id,
          workspaceId === "h1"
            ? [
                {
                  id: "a1",
                  name: "First Agent",
                  workspaceId: "h1",
                  model: "model-one",
                },
                {
                  id: "a2",
                  name: "Second Agent",
                  workspaceId: "h1",
                  model: "model-two",
                },
              ]
            : [],
        );
        return;
      case "conversations.list":
        this.reply(request.id, workspaceId === "h1" ? this.lines.map((line) => ({ ...line })) : []);
        return;
      case "messages.list": {
        const conversationId = String(params.conversationId ?? "");
        this.reply(request.id, {
          items: (this.messages.get(conversationId) ?? []).map((m) => ({ ...m })),
          before: null,
          hasMore: false,
        });
        return;
      }
      case "queue.list":
        this.reply(request.id, { items: [] });
        return;
      case "attention.list":
        this.attentionCalls += 1;
        if (this.attentionFailure) {
          this.fail(request.id, this.attentionFailure);
          return;
        }
        this.reply(request.id, this.attentionSnapshot(workspaceId));
        return;
      case "instructions.create": {
        this.instructionRequests.push({ ...params });
        if (this.createFailure) {
          this.fail(request.id, this.createFailure);
          return;
        }
        const instruction = this.buildInstruction(params, 100 + this.instructions.length);
        this.instructions.push(instruction);
        this.reply(request.id, { instruction: { ...instruction } });
        return;
      }
      case "instructions.cancel": {
        this.cancelRequests.push({ ...params });
        if (this.cancelFailure) {
          this.fail(request.id, this.cancelFailure);
          return;
        }
        const instructionId = String(params.instructionId ?? "");
        const found = this.instructions.find((item) => item.id === instructionId);
        if (!found) {
          this.fail(request.id, `instruction '${instructionId}' not found`);
          return;
        }
        if (found.status === "completed" || found.status === "failed") {
          this.fail(request.id, `cannot cancel ${String(found.status)} instruction '${instructionId}'`);
          return;
        }
        found.status = "cancelled";
        found.waitingOn = null;
        found.reason = "cancelled";
        found.detail = typeof params.reason === "string" ? params.reason : null;
        found.neededCapability = null;
        found.availableActions = [];
        found.cancelledAt = 200;
        found.updatedAt = 200;
        this.reply(request.id, { instruction: { ...found } });
        return;
      }
      case "conversations.merge": {
        this.mergeRequests.push({ ...params });
        if (this.mergeFailure) {
          this.fail(request.id, this.mergeFailure);
          return;
        }
        const merge = {
          id: `merge-${this.merges.length + 1}`,
          sourceId: String(params.sourceId ?? ""),
          targetId: String(params.targetId ?? ""),
          summary: String(params.summary ?? ""),
          messageIds: Array.isArray(params.messageIds)
            ? params.messageIds.filter((id): id is string => typeof id === "string")
            : [],
          createdAt: "2026-12-03T09:00:00Z",
        };
        this.merges.push(merge);
        this.reply(request.id, { merge: { ...merge, messageIds: merge.messageIds.slice() } });
        return;
      }
      case "agents.discover":
        this.reply(request.id, []);
        return;
      case "conversations.merges": {
        const conversationId = typeof params.conversationId === "string" ? params.conversationId : null;
        this.reply(request.id, {
          merges: this.merges
            .filter(
              (merge) =>
                !conversationId ||
                merge.targetId === conversationId ||
                merge.sourceId === conversationId,
            )
            .map((merge) => ({ ...merge, messageIds: merge.messageIds.slice() })),
        });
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

function makeStore(prefs: UiPrefs = initialPrefs()): { store: FoveaStore; transport: StoreTransport } {
  const transport = new StoreTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs,
    persist: () => {},
  });
  return { store, transport };
}
async function connected(prefs: UiPrefs = initialPrefs()): Promise<{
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
  expect(store.workspaceId()).toBe("h1");
  expect(store.conversationId()).toBe("c1");
  expect(store.selectedAgentId()).toBe("a1");
  expect(store.agent()?.model).toBe("model-one");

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

  const restored = parsePrefs(serializePrefs(store.snapshotPrefs()));
  expect(restored.agentByConversation["h1:c1"]).toBe("a2");
  expect(store.selectAgent("missing")).toBe(false);
  expect(store.selectAgent(null)).toBe(true);
  expect(store.selectedAgentId()).toBe("a1");
  expect(transport.prompts.length).toBe(0);
});

test("reading anchors and display preferences survive preference round trips", () => {
  const prefs = initialPrefs();
  expect(prefs.chatWidth).toBe(800);
  expect(prefs.showComposerContext).toBe(true);
  expect(prefs.notificationsEnabled).toBe(false);
  prefs.readingPositions = {
    "h1:c1": { index: 7, offset: 16, rowKey: "msg-12" },
    "h1:c2": { index: 3, offset: -8 },
  };
  prefs.chatWidth = 971;
  prefs.showComposerContext = false;
  prefs.notificationsEnabled = true;
  prefs.agentConfigByConversation = { "h1:c1": { thought_level: "high" } };
  prefs.agentModeByConversation = { "h1:c1": "plan" };
  prefs.returnNotes = { "h1:c1": "先看发布清单" };
  prefs.attentionBudgetSeconds = 180;
  prefs.attentionHistory = {
    version: 1,
    buckets: { "w:result:run:runCompleted": { handled: 2, deferred: 1, seconds: 90, samples: 2 } },
  };
  prefs.sidebarWidth = 280;
  prefs.rightWidth = 420;
  const restored = parsePrefs(serializePrefs(prefs));
  expect(restored.readingPositions).toEqual(prefs.readingPositions);
  expect(restored.chatWidth).toBe(971);
  expect(restored.showComposerContext).toBe(false);
  expect(restored.notificationsEnabled).toBe(true);
  expect(restored.agentConfigByConversation).toEqual({ "h1:c1": { thought_level: "high" } });
  expect(restored.agentModeByConversation).toEqual({ "h1:c1": "plan" });
  expect(restored.returnNotes).toEqual({ "h1:c1": "先看发布清单" });
  expect(restored.attentionBudgetSeconds).toBe(180);
  expect(restored.attentionHistory).toEqual(prefs.attentionHistory);
  expect(restored.sidebarWidth).toBe(280);
  expect(restored.rightWidth).toBe(420);
});

test("older preference files default the newly added attention policy fields", () => {
  const saved = JSON.parse(serializePrefs(initialPrefs())) as Record<string, unknown>;
  delete saved.attentionHistory;
  delete saved.attentionBudgetSeconds;
  const restored = parsePrefs(JSON.stringify(saved));
  expect(restored.attentionHistory).toEqual({ version: 1, buckets: {} });
  expect(restored.attentionBudgetSeconds).toBe(120);
});

test("online Send without an Agent keeps the draft and never records or fakes a run", async () => {
  const { store, transport } = await connected();
  store.agents.set([]);
  store.agentSelection.set(null);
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
  expect(store.notice() ?? "").toContain("暂存");
  expect(store.notice() ?? "").not.toContain("Park");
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
  expect(store.notice() ?? "").toContain("暂存");
  expect(store.notice() ?? "").not.toContain("Park");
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

function wireInstruction(
  id: string,
  status: string,
  reason: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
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
    dependencies: [],
    dependencyStates: [],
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

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test("loads real attention on Home connect, fails quietly, and explicitly refreshes", async () => {
  const transport = new StoreTransport();
  transport.instructions.push(
    wireInstruction("i-perm", "needsHuman", "permissionRequired", {
      neededCapability: "doc.update",
      title: "缺少权限的指令",
    }),
    wireInstruction("i-wait", "waitingMachine", "conditionsPending", { title: "等待条件的指令" }),
    wireInstruction("i-done", "completed", null, {
      title: "收尾的指令",
      availableActions: [],
    }),
  );
  transport.attentionFailure = "attention backend down";
  const store = new FoveaStore({ connect: () => transport, prefs: initialPrefs(), persist: () => {} });
  const ok = await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64));
  expect(ok).toBe(true);
  // A failed attention read never breaks connecting or spams a notice.
  expect(store.connection()).toBe("online");
  expect(store.attention()).toBe(null);
  expect(store.attentionError() ?? "").toContain("attention backend down");
  expect(store.notice()).toBe(null);

  transport.attentionFailure = null;
  expect(await store.refreshAttention()).toBe(true);
  const snapshot = store.attention();
  expect(snapshot?.counts).toEqual({ needsHuman: 1, machine: 1, settled: 1 });
  expect(snapshot?.needsHuman[0].id).toBe("i-perm");
  expect(snapshot?.machine[0].id).toBe("i-wait");
  expect(snapshot?.settled[0].id).toBe("i-done");
  expect(store.attentionError()).toBe(null);
  expect(store.findInstruction("i-perm")?.neededCapability).toBe("doc.update");
});

test("directives are created and cancelled through RPC with attention refresh", async () => {
  const { store, transport } = await connected();
  expect(store.attention()?.counts).toEqual({ needsHuman: 0, machine: 0, settled: 0 });

  const created = await store.createInstruction({
    title: "PR 合并后更新文档",
    conditionKey: "pr-42",
    requiredCapability: "doc.update",
    acceptanceCriteria: [
      { id: "criterion-1", description: "docs build passes" },
      { id: "criterion-2", description: "links resolve" },
    ],
    maxAttempts: 3,
  });
  expect(created.error).toBe(null);
  const view = created.instruction;
  expect(view?.id).toBe("instr-1");
  expect(view?.status).toBe("waitingMachine");
  expect(view?.maxAttempts).toBe(3);
  expect(view?.acceptanceCriteria.length).toBe(2);
  expect(transport.instructionRequests.length).toBe(1);
  expect(transport.instructionRequests[0]).toMatchObject({
    workspaceId: "h1",
    title: "PR 合并后更新文档",
    requiredCapability: "doc.update",
    maxAttempts: 3,
    dependencies: [{ kind: "condition", key: "pr-42" }],
    acceptanceCriteria: [
      { id: "criterion-1", description: "docs build passes" },
      { id: "criterion-2", description: "links resolve" },
    ],
  });
  // No protected fields are smuggled into the create request.
  expect("status" in transport.instructionRequests[0]).toBe(false);
  expect("availableActions" in transport.instructionRequests[0]).toBe(false);
  expect(transport.attentionCalls).toBe(2); // initial load + refresh after create
  expect(store.attention()?.machine[0].id).toBe("instr-1");

  // Backend failure surfaces its reason and adds nothing to the queue.
  transport.createFailure = "invalid params: duplicate acceptance criterion id";
  const rejected = await store.createInstruction({
    title: "会被拒绝",
    acceptanceCriteria: [{ id: "c1", description: "one" }],
  });
  expect(rejected.instruction).toBe(null);
  expect(rejected.error).toContain("duplicate acceptance criterion id");
  expect(store.attention()?.machine.length).toBe(1);

  // Cancel uses instructions.cancel, moves the real record to settled, and refreshes.
  transport.cancelFailure = null;
  const cancelled = await store.cancelInstruction("instr-1");
  expect(cancelled.error).toBe(null);
  expect(cancelled.instruction?.status).toBe("cancelled");
  expect(transport.cancelRequests[0]).toMatchObject({ workspaceId: "h1", instructionId: "instr-1" });
  expect(store.attention()?.machine.length).toBe(0);
  expect(store.attention()?.settled[0].id).toBe("instr-1");
  expect(store.attention()?.settled[0].availableActions).toEqual([]);
  expect(store.findInstruction("instr-1")?.status).toBe("cancelled");

  // A failed cancel keeps the backend's reason and does not fake the transition.
  transport.cancelFailure = "cannot cancel completed instruction 'instr-0'";
  const failedCancel = await store.cancelInstruction("instr-1");
  expect(failedCancel.instruction).toBe(null);
  expect(failedCancel.error).toContain("cannot cancel completed instruction");
});

test("finishing a run refreshes attention without polling", async () => {
  const { store, transport } = await connected();
  const before = transport.attentionCalls;
  expect(await store.send("触发一次完成刷新")).toBe("prompted");
  expect(transport.attentionCalls).toBe(before);
  const runId = store.currentRun()?.id ?? "";
  transport.emit({ type: "delta", id: runId, text: "收到" });
  transport.emit({ type: "done", id: runId });
  await settle();
  expect(transport.attentionCalls).toBe(before + 1);
});

test("merges go through conversations.merge, surface failures, and reload from conversations.merges", async () => {
  const transport = new StoreTransport();
  transport.lines.push({
    id: "c3",
    title: "子分支",
    parent_line_id: "c1",
    selected_message_ids: ["m2"],
    created_at: "2026-01-03T00:00:00Z",
  });
  transport.messages.set("c3", [{ id: "m3", role: "assistant", text: "子分支的结论" }]);
  const store = new FoveaStore({ connect: () => transport, prefs: initialPrefs(), persist: () => {} });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
  await store.selectConversation("c3");
  expect(store.latestAssistant()?.text).toBe("子分支的结论");

  const merged = await store.mergeConversation({
    sourceId: "c3",
    targetId: "c1",
    summary: "子分支的结论",
    messageIds: ["m3"],
  });
  expect(merged.error).toBe(null);
  expect(merged.merge?.id).toBe("merge-1");
  expect(transport.mergeRequests[0]).toMatchObject({
    workspaceId: "h1",
    sourceId: "c3",
    targetId: "c1",
    summary: "子分支的结论",
    messageIds: ["m3"],
  });
  await settle();
  expect(store.mergesFor("c1").map((item) => item.id)).toEqual(["merge-1"]);
  expect(store.mergesFor("c3").length).toBe(0);

  // A rejected merge shows the backend reason and leaves no record behind.
  transport.mergeFailure = "merge target must be the parent conversation";
  const rejected = await store.mergeConversation({
    sourceId: "c3",
    targetId: "c2",
    summary: "不应成功",
  });
  expect(rejected.merge).toBe(null);
  expect(rejected.error).toContain("merge target must be the parent conversation");
  await settle();
  expect(store.mergesFor("c1").length).toBe(1);
  expect(store.mergesFor("c2").length).toBe(0);

  // Switching away and back reloads the persisted merge from conversations.merges.
  transport.mergeFailure = null;
  await store.selectConversation("c1");
  await settle();
  await store.selectConversation("c3");
  await settle();
  await store.selectConversation("c1");
  await settle();
  expect(store.mergesFor("c1").map((item) => item.summary)).toEqual(["子分支的结论"]);
});

test("snoozed branches round-trip through prefs and stay isolated by Home", async () => {
  const { store } = await connected();
  expect(store.isSnoozed("c2")).toBe(false);
  store.setSnoozed("c2", true);
  expect(store.isSnoozed("c2")).toBe(true);
  expect(store.isSnoozed("c1")).toBe(false);
  const restored = parsePrefs(serializePrefs(store.snapshotPrefs()));
  expect(restored.snoozed).toEqual(["h1:c2"]);
  const { store: next } = await connected(restored);
  expect(next.isSnoozed("c2")).toBe(true);
  next.setSnoozed("c2", false);
  expect(next.isSnoozed("c2")).toBe(false);
  expect(next.snapshotPrefs().snoozed).toEqual([]);
});

test("terminal sessions stream output from the connected transport", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  const home = store.workspaceId();
  const agent = store.agent();
  expect(home).not.toBeNull();
  expect(agent).not.toBeNull();
  const id = await store.startTerminal(home!, agent!.id);
  expect(id).not.toBeNull();
  expect(store.activeTerminal()).toBe(id);
  expect(store.terminals()[id!]?.output).toContain("fovea fake shell");
  expect(store.terminals()[id!]?.status).toBe("running");
  store.terminalInput(id!, "echo hi\r");
  store.closeTerminal(id!);
  expect(store.terminals()[id!]).toBeUndefined();
  expect(store.activeTerminal()).toBeNull();
  store.disconnect();
});

test("workspace files save with the loaded revision and reject stale edits", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  await store.workbench.openWorkspaceFile("README.md");
  expect(store.workbench.workspaceFile()?.revision).toBeTruthy();
  expect(await store.workbench.saveWorkspaceFile("# Updated\n")).toBe(true);
  expect(store.workbench.workspaceFile()?.text).toBe("# Updated\n");
  expect(store.workbench.workspaceError()).toBeNull();
  store.workbench.workspaceFile.set({ ...store.workbench.workspaceFile()!, revision: "stale" });
  expect(await store.workbench.saveWorkspaceFile("# Lost\n")).toBe(false);
  expect(store.workbench.workspaceConflict()?.path).toBe("README.md");
  expect(store.workbench.workspaceConflict()?.localText).toBe("# Lost\n");
  expect(store.workbench.workspaceFile()?.text).toBe("# Updated\n");
  store.workbench.resolveWorkspaceConflictUseDisk();
  expect(store.workbench.workspaceConflict()).toBeNull();
  expect(store.workbench.workspaceFile()?.text).toBe("# Updated\n");
  store.workbench.workspaceFile.set({ ...store.workbench.workspaceFile()!, revision: "stale-again" });
  expect(await store.workbench.saveWorkspaceFile("# Keep mine\n")).toBe(false);
  expect(store.workbench.workspaceConflict()?.localText).toBe("# Keep mine\n");
  expect(await store.workbench.resolveWorkspaceConflictKeepLocal()).toBe(true);
  expect(store.workbench.workspaceFile()?.text).toBe("# Keep mine\n");
  expect(store.workbench.workspaceConflict()).toBeNull();
  store.disconnect();
});

test("unsaved workspace edits survive a workspace refresh", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  await store.workbench.openWorkspaceFile("README.md");
  store.workbench.beginWorkspaceEdit();
  store.workbench.setWorkspaceDraft("# Unsaved draft\n");
  expect(store.workbench.workspaceDirty()).toBe(true);
  await store.workbench.refreshWorkspace();
  expect(store.workbench.workspaceFile()?.path).toBe("README.md");
  expect(store.workbench.workspaceEditing()).toBe(true);
  expect(store.workbench.workspaceDraft()).toBe("# Unsaved draft\n");
  expect(await store.workbench.saveWorkspaceFile()).toBe(true);
  expect(store.workbench.workspaceEditing()).toBe(false);
  expect(store.workbench.workspaceFile()?.text).toBe("# Unsaved draft\n");
  store.disconnect();
});

test("terminals stay scoped to the conversation they were started in", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  const home = store.workspaceId()!;
  const agent = store.agent()!;
  const first = store.conversationId()!;
  const id = await store.startTerminal(home, agent.id);
  expect(id).not.toBeNull();
  const firstScope = store.terminalScopeKey()!;
  expect(store.terminalsFor(home, agent.id, firstScope).map((item) => item.id)).toEqual([id]);
  const other = store.conversations().find((item) => item.id !== first)!.id;
  await store.selectConversation(other);
  const otherScope = store.terminalScopeKey()!;
  expect(otherScope).not.toBe(firstScope);
  expect(store.terminalsFor(home, agent.id, otherScope)).toEqual([]);
  await store.selectConversation(first);
  expect(store.terminalsFor(home, agent.id, firstScope).map((item) => item.id)).toEqual([id]);
  store.disconnect();
});

test("draft project, worktree, and model bind on send", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  const home = store.workspaceId()!;
  const agent = store.agent()!;
  store.beginBranch();
  expect(store.conversationId()).toBeNull();
  expect(await store.setProject("project_docs", true)).toBe(true);
  expect(store.draftIsolateWorktree()).toBe(true);
  expect(await store.setModel("custom-model")).toBe(true);
  expect(await store.send("hello from draft")).toBe("prompted");
  const conversation = store.conversation();
  expect(conversation).not.toBeNull();
  expect(conversation?.projectId).toBe("project_docs");
  expect(conversation?.worktreePath).toContain("/workspace/worktrees/");
  expect(conversation?.agentId).toBe(agent.id);
  expect(conversation?.model).toBe("custom-model");
  expect(store.effectiveModel()).toBe("custom-model");
  const run = store.currentRun();
  expect(store.conversations().find((item) => item.id === conversation?.id)?.projectId).toBe(
    "project_docs",
  );
  expect(home).toBeTruthy();
  store.disconnect();
});

test("active runs and persisted run history are loaded for the open conversation", async () => {
  const transport = new FakeTransport();
  transport.setActiveRuns("home_studio", "line_attention", [
    {
      id: "run-active-1",
      workspaceId: "home_studio",
      conversationId: "line_attention",
      agentId: "agent_claude",
      seq: 4,
      text: "partial reply",
      tools: [{ callId: "t1", title: "Read file", status: "in_progress" }],
      plan: [{ content: "Inspect", status: "in_progress" }],
      permissions: [
        {
          requestId: "req-1",
          title: "Allow write?",
          kind: "edit",
          details: "src/main.ts",
          diffs: [{ path: "src/main.ts", patch: "--- a/src/main.ts\n+++ b/src/main.ts\n" }],
          locations: [{ path: "src/main.ts", line: 2 }],
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
  ]);
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const active = store.runs()["run-active-1"];
  expect(active?.id).toBe("run-active-1");
  expect(active?.text).toBe("partial reply");
  expect(active?.tools[0]?.title).toBe("Read file");
  expect(active?.permissions[0]?.kind).toBe("edit");
  expect(active?.permissions[0]?.diffs?.[0]?.path).toBe("src/main.ts");
  const history = store.persistedRunsFor("line_attention");
  expect(history.length).toBe(1);
  expect(history[0]?.tools.map((tool) => tool.title)).toEqual(["src/main.ts", "Find references", "Run tests"]);
  expect(history[0]?.plan?.[0]?.content).toBe("Inspect repo");
  store.disconnect();
});

test("advertised config and mode selections drive later and draft prompts", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  expect(await store.send("列出可选模型")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(store.agentModelConfig()?.options.map((option) => option.id)).toEqual(["thought_level"]);
  expect(store.agentModesForAgent().map((mode) => mode.id)).toEqual([
    "default",
    "plan",
    "accept_edits",
  ]);
  store.setAgentConfig("thought_level", "high");
  store.setAgentMode("plan");
  expect(await store.send("再次列出可选模型")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(
    store
      .currentMessages()
      .some((message) => message.text.includes("thought_level=high,mode=plan")),
  ).toBe(true);

  // A branch draft carries its selections into the newly created conversation.
  store.beginBranch();
  expect(store.conversationId()).toBeNull();
  store.setAgentConfig("thought_level", "low");
  store.setAgentMode("default");
  expect(await store.send("草稿里的选项")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(
    store
      .currentMessages()
      .some((message) => message.text.includes("thought_level=low,mode=default")),
  ).toBe(true);
  store.disconnect();
});

test("transcriptMarkdown, return notes, and Agent session reset update local state", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);

  const markdown = store.transcriptMarkdown();
  expect(markdown.startsWith("# Attention shell\n")).toBe(true);
  expect(markdown).toContain("## 你\n\n把注意力放在结果上");
  expect(markdown).toContain("## Agent\n\n先说结果");

  store.setReturnNote("  先确认权限边界  ");
  expect(store.returnNote()).toBe("先确认权限边界");
  expect(Object.values(store.snapshotPrefs().returnNotes)).toContain("先确认权限边界");
  store.clearReturnNote();
  expect(store.returnNote()).toBeNull();

  expect(await store.send("列出可选模型")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(store.agentModelConfig()?.options.length).toBe(1);
  expect(await store.send("列出命令")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(store.commandsForAgent().length).toBe(2);
  expect(await store.resetAgentSession("line_attention", "agent_claude")).toBe(true);
  expect(store.agentModelConfig()).toBeNull();
  expect(store.commandsForAgent()).toEqual([]);
  store.disconnect();
});

test("ACP capabilities and slash commands survive preference round trips", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  expect(await store.send("列出可选模型")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(await store.send("列出命令")).toBe("prompted");
  await new Promise((resolve) => setTimeout(resolve, 160));
  expect(store.agentModelConfig()?.options.length).toBe(1);
  expect(store.commandsForAgent().length).toBe(2);
  const restoredPrefs = parsePrefs(serializePrefs(store.snapshotPrefs()));
  expect(Object.keys(restoredPrefs.agentCapabilities).length).toBe(1);
  store.disconnect();

  const restored = new FoveaStore({
    connect: () => new FakeTransport(),
    prefs: restoredPrefs,
    persist: () => {},
  });
  expect(await restored.connect("ws://127.0.0.1:47831/ws", "x".repeat(32))).toBe(true);
  expect(restored.agentModelConfig()?.options[0]?.id).toBe("thought_level");
  expect(restored.agentModesForAgent().map((mode) => mode.id)).toContain("plan");
  expect(restored.commandsForAgent().map((command) => command.name)).toEqual([
    "compact",
    "review",
  ]);
  restored.disconnect();
});

test("auto-provisions detected ACP adapters with their launch args", async () => {
  const transport = new FakeTransport();
  transport.extraDetected.push({
    id: "opencode",
    name: "OpenCode",
    executable: "/usr/local/bin/opencode",
    args: ["acp"],
  });
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  const ok = await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64));
  expect(ok).toBe(true);
  expect(store.detectedAgents().map((item) => item.id)).toContain("opencode");
  const added = store.agents().find((agent) => agent.name === "OpenCode");
  expect(added?.executable).toBe("/usr/local/bin/opencode");
  expect(added?.args).toEqual(["acp"]);
});

test("open workspace files stay as tabs and closing the active tab selects a neighbour", async () => {
  const transport = new FakeTransport();
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
  await store.workbench.openWorkspaceFile("README.md");
  await store.workbench.openWorkspaceFile("src/main.ts");
  expect(store.workbench.workspaceTabs()).toEqual(["README.md", "src/main.ts"]);
  await store.workbench.closeWorkspaceTab("src/main.ts");
  expect(store.workbench.workspaceTabs()).toEqual(["README.md"]);
  expect(store.workbench.workspaceFile()?.path).toBe("README.md");
  await store.workbench.closeWorkspaceTab("README.md");
  expect(store.workbench.workspaceTabs()).toEqual([]);
  expect(store.workbench.workspaceFile()).toBeNull();
  store.disconnect();
});

test("dismissed auto-detected agents are not re-added after restart", async () => {
  const transport = new FakeTransport();
  transport.extraDetected.push({
    id: "opencode",
    name: "OpenCode",
    executable: "/usr/local/bin/opencode",
    args: ["acp"],
  });
  const prefs = initialPrefs();
  const store = new FoveaStore({ connect: () => transport, prefs, persist: () => {} });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
  const added = store.agents().find((agent) => agent.name === "OpenCode");
  expect(added).toBeTruthy();
  expect(await store.deleteAgent(added!.id)).toBe(true);
  expect(store.agents().some((agent) => agent.name === "OpenCode")).toBe(false);
  const saved = parsePrefs(serializePrefs(store.snapshotPrefs()));
  expect(saved.dismissedAgents.length).toBeGreaterThan(0);

  const transport2 = new FakeTransport();
  transport2.extraDetected.push({
    id: "opencode",
    name: "OpenCode",
    executable: "/usr/local/bin/opencode",
    args: ["acp"],
  });
  const restored = new FoveaStore({ connect: () => transport2, prefs: saved, persist: () => {} });
  expect(await restored.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
  expect(restored.agents().some((agent) => agent.name === "OpenCode")).toBe(false);
});

test("workspace explorer height is validated when prefs are restored", () => {
  const valid = initialPrefs();
  valid.workspaceTreeHeight = 300;
  expect(parsePrefs(serializePrefs(valid)).workspaceTreeHeight).toBe(300);
});

test("Favorite models and the preferred agent survive restart without crossing workspaces", async () => {
  const connect = async (prefs: UiPrefs) => {
    const store = new FoveaStore({connect: () => new FakeTransport(), prefs, persist: () => {}});
    expect(await store.connect("ws://127.0.0.1:47831/ws", "t".repeat(64))).toBe(true);
    return store;
  };
  const first = await connect(initialPrefs());
  first.modelCatalog.toggle("agent_claude", {value:"model-2",name:"Model 2"});
  first.setDefaultAgent("agent_review");
  const saved = parsePrefs(serializePrefs(first.snapshotPrefs()));
  first.disconnect();
  const restored = await connect(saved);
  expect(restored.modelCatalog.favorites().map((item) => item.value)).toEqual(["model-2"]);
  expect(restored.resolveStoredAgent(restored.workspaceId(),null)).toBe("agent_review");
  restored.workspaceId.set("other-workspace");
  expect(restored.modelCatalog.favorites()).toEqual([]);
  restored.disconnect();
});
