import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { initialPrefs } from "./persistence";
import type {
  AgentEvent,
  PromptRequest,
  TransportLike,
  TransportRequest,
} from "./protocol";
import { FoveaStore } from "./store";
import { FakeTransport } from "./testing/fake-transport";

setLocale("zh-CN");

class RecordingTransport implements TransportLike {
  readonly sent: TransportRequest[] = [];
  constructor(private readonly inner: FakeTransport) {}

  send(request: TransportRequest): void {
    this.sent.push(request);
    if ((request as { type: string }).type === "resume") return;
    this.inner.send(request as Exclude<TransportRequest, { type: "resume" }>);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    return this.inner.subscribe(listener);
  }

  close(): void {
    this.inner.close();
  }

  get prompts(): PromptRequest[] {
    return this.sent.filter(
      (request): request is PromptRequest => request.type === "prompt",
    );
  }
}

async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeout = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) {
      throw new Error("condition was not reached in time");
    }
    await settle(10);
  }
}

async function connected() {
  const fake = new FakeTransport();
  const transport = new RecordingTransport(fake);
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(64))).toBe(true);
  return { store, fake, transport };
}

test("restores every active run by id with independent approval and cancellation", async () => {
  const fake = new FakeTransport();
  fake.setActiveRuns("home_studio", "line_attention", [
    {
      id: "run-a",
      workspaceId: "home_studio",
      conversationId: "line_attention",
      agentId: "agent_claude",
      seq: 2,
      text: "partial a",
      tools: [],
      plan: null,
      permissions: [
        {
          requestId: "req-a",
          title: "Allow A?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
    {
      id: "run-b",
      workspaceId: "home_studio",
      conversationId: "line_attention",
      agentId: "agent_review",
      seq: 5,
      text: "partial b",
      tools: [],
      plan: null,
      permissions: [
        {
          requestId: "req-b",
          title: "Allow B?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
  ]);
  const transport = new RecordingTransport(fake);
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(64))).toBe(true);
  await waitFor(() => store.runsFor().length === 2);

  expect(Object.keys(store.runs()).sort()).toEqual(["run-a", "run-b"]);
  expect(store.runById("run-b")?.agentName).toBe("Reviewer");
  expect(transport.sent.filter((request) => request.type === "resume")).toEqual([
    { type: "resume", id: "run-a", after: 2 },
    { type: "resume", id: "run-b", after: 5 },
  ]);

  const pending = store.pendingPermissions();
  expect(pending.length).toBe(2);
  expect(pending.map((item) => item.requestId).sort()).toEqual(["req-a", "req-b"]);
  expect(pending.find((item) => item.requestId === "req-a")).toMatchObject({
    workspaceId: "home_studio",
    conversationId: "line_attention",
    conversationTitle: "Attention shell",
    runId: "run-a",
    agentId: "agent_claude",
    agentName: "Claude Code",
  });

  expect(store.decidePermission("req-a", "allow", "run-a")).toBe(true);
  expect(store.runById("run-a")?.permissions[0].busy).toBe(true);
  expect(store.runById("run-b")?.permissions[0].busy).toBe(false);
  expect(store.decidePermission("req-b", "allow")).toBe(true);
  expect(store.runById("run-b")?.permissions[0].busy).toBe(true);
  expect(store.runById("run-a")?.permissions[0].busy).toBe(true);

  store.cancelRun("run-b");
  expect(store.runById("run-b")?.status).toBe("cancelling");
  expect(store.runById("run-a")?.status).toBe("streaming");
  expect(
    transport.sent.some((request) => request.type === "cancel" && request.id === "run-b"),
  ).toBe(true);
  store.disconnect();
});

test("queued prompts advance without focus and keep their frozen target", async () => {
  const { store, transport, fake } = await connected();
  expect(await store.send("列出可选模型")).toBe("prompted");
  await waitFor(() => store.agentModelConfig() !== null);
  await waitFor(() => store.runsFor().length === 0);
  store.setAgentConfig("thought_level", "high");
  store.setAgentMode("plan");
  expect(await store.setModel("model-2")).toBe(true);

  expect(await store.send("第一段")).toBe("prompted");
  expect(await store.send("接着做")).toBe("queued");
  const queued = store.queuedFor();
  expect(queued.length).toBe(1);
  expect(queued[0].paused).toBe(false);
  expect(queued[0].target).toMatchObject({
    workspaceId: "home_studio",
    conversationId: "line_attention",
    agentId: "agent_claude",
    model: "model-2",
    config: [{ id: "thought_level", value: "high" }],
    mode: "plan",
    workspaceGeneration: 0,
  });

  await store.selectConversation("line_dark");
  expect(await store.setModel("other-model")).toBe(true);
  expect(store.conversationId()).toBe("line_dark");

  await waitFor(() => fake.startedPrompts.some((request) => request.text === "接着做"));
  const sent = fake.startedPrompts.find((request) => request.text === "接着做");
  expect(sent).toMatchObject({
    workspaceId: "home_studio",
    conversationId: "line_attention",
    agentId: "agent_claude",
    model: "model-2",
    config: [{ id: "thought_level", value: "high" }],
    mode: "plan",
    workspaceGeneration: 0,
  });
  expect(store.conversationId()).toBe("line_dark");
  expect(store.queuedFor("line_attention")).toEqual([]);
  store.disconnect();
});

test("changing the queued target pauses the prompt instead of silently resending", async () => {
  const { store, transport, fake } = await connected();
  expect(await store.send("第一段")).toBe("prompted");
  expect(await store.send("会被暂停")).toBe("queued");
  const item = store.queuedFor()[0];
  expect(item.paused).toBe(false);

  expect(await store.setModel("model-2")).toBe(true);
  const paused = store.queuedFor()[0];
  expect(paused.id).toBe(item.id);
  expect(paused.paused).toBe(true);
  expect(paused.pausedReason ?? "").toContain("model");

  await waitFor(() => store.runsFor().length === 0);
  await settle(30);
  expect(fake.startedPrompts.some((request) => request.text === "会被暂停")).toBe(false);
  expect(store.queuedFor().length).toBe(1);
  // The pause only blocks automatic dispatch; an explicit send re-freezes the current target.
  expect(await store.sendQueued(item.id)).toBe("prompted");
  await waitFor(() => fake.startedPrompts.some((request) => request.text === "会被暂停"));
  const resent = fake.startedPrompts.find((request) => request.text === "会被暂停");
  expect(resent?.model).toBe("model-2");
  store.disconnect();
});

test("changing the agent selection pauses queued prompts", async () => {
  const { store, transport, fake } = await connected();
  expect(await store.send("第一段")).toBe("prompted");
  expect(await store.send("换 Agent 后暂停")).toBe("queued");
  expect(store.selectAgent("agent_review")).toBe(true);
  await waitFor(() => store.queuedFor()[0]?.paused === true);
  expect(store.queuedFor()[0].pausedReason ?? "").toContain("agentId");

  await waitFor(() => store.runsFor().length === 0);
  await settle(30);
  expect(fake.startedPrompts.some((request) => request.text === "换 Agent 后暂停")).toBe(false);
  store.disconnect();
});

test("changing the workspace scope or generation pauses queued prompts", async () => {
  const { store, transport, fake } = await connected();
  expect(await store.send("第一段")).toBe("prompted");
  expect(await store.send("范围变化后暂停")).toBe("queued");
  const before = store.conversation()?.workspaceGeneration ?? 0;

  expect(await store.setProject("project_docs", true)).toBe(true);
  expect((store.conversation()?.workspaceGeneration ?? 0) > before).toBe(true);
  const paused = store.queuedFor()[0];
  expect(paused.paused).toBe(true);
  expect(paused.pausedReason ?? "").toContain("target-changed");

  await waitFor(() => store.runsFor().length === 0);
  await settle(30);
  expect(fake.startedPrompts.some((request) => request.text === "范围变化后暂停")).toBe(false);
  store.disconnect();
});

test("permission requests never cross Home boundaries", async () => {
  const fake = new FakeTransport();
  fake.setActiveRuns("home_studio", "line_attention", [
    {
      id: "run-a",
      conversationId: "line_attention",
      agentId: "agent_claude",
      seq: 1,
      text: "A",
      tools: [],
      plan: null,
      permissions: [
        {
          requestId: "req-a",
          title: "Allow A?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
  ]);
  fake.setActiveRuns("home_second", "line_second", [
    {
      id: "run-b",
      conversationId: "line_second",
      agentId: "agent_other",
      seq: 1,
      text: "B",
      tools: [],
      plan: null,
      permissions: [
        {
          requestId: "req-b",
          title: "Allow B?",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      ],
    },
  ]);
  const transport = new RecordingTransport(fake);
  const store = new FoveaStore({
    connect: () => transport,
    prefs: initialPrefs(),
    persist: () => {},
  });
  expect(await store.connect("ws://127.0.0.1:47831/ws", "x".repeat(64))).toBe(true);
  await waitFor(() => store.pendingPermissions().length === 1);
  expect(store.pendingPermissions()[0]).toMatchObject({
    workspaceId: "home_studio",
    conversationId: "line_attention",
    runId: "run-a",
    requestId: "req-a",
  });

  await store.loadWorkspace("home_second", store.session);
  await waitFor(() => store.pendingPermissions().some((item) => item.requestId === "req-b"));
  const second = store.pendingPermissions();
  expect(second.length).toBe(1);
  expect(second[0]).toMatchObject({
    workspaceId: "home_second",
    conversationId: "line_second",
    runId: "run-b",
    agentId: "agent_other",
    requestId: "req-b",
  });
  expect(store.decidePermission("req-a", "allow", "run-a")).toBe(false);
  expect(store.decidePermission("req-b", "allow", "run-b")).toBe(true);

  await store.loadWorkspace("home_studio", store.session);
  await waitFor(() => store.pendingPermissions().length === 1);
  expect(store.pendingPermissions().map((item) => item.requestId)).toEqual(["req-a"]);
  store.disconnect();
});

test("capabilities stay isolated per conversation session and workspace scope", async () => {
  const { store } = await connected();
  expect(await store.send("列出可选模型")).toBe("prompted");
  await waitFor(() => store.agentModelConfig() !== null);
  await waitFor(() => store.runsFor().length === 0);
  expect(await store.send("列出命令")).toBe("prompted");
  await waitFor(() => store.commandsForAgent().length === 2);
  await waitFor(() => store.runsFor().length === 0);
  expect(Object.keys(store.snapshotPrefs().agentCapabilities).length).toBe(1);

  await store.selectConversation("line_dark");
  expect(store.agentModelConfig()).toBe(null);
  expect(store.commandsForAgent()).toEqual([]);
  expect(await store.send("列出可选模型")).toBe("prompted");
  await waitFor(() => store.agentModelConfig() !== null);
  await waitFor(() => store.runsFor().length === 0);
  expect(Object.keys(store.snapshotPrefs().agentCapabilities).length).toBe(2);

  await store.selectConversation("line_attention");
  expect(store.agentModelConfig()?.options[0]?.id).toBe("thought_level");
  expect(store.commandsForAgent().map((command) => command.name)).toEqual([
    "compact",
    "review",
  ]);

  expect(await store.resetAgentSession("line_dark", "agent_claude")).toBe(true);
  await store.selectConversation("line_dark");
  expect(store.agentModelConfig()).toBe(null);
  await store.selectConversation("line_attention");
  expect(store.agentModelConfig()).not.toBe(null);

  expect(await store.setProject("project_docs")).toBe(true);
  expect(store.agentModelConfig()).toBe(null);
  expect(store.commandsForAgent()).toEqual([]);
  store.disconnect();
});

test("attention horizon RPC updates the snapshot and sending a message clears it", async () => {
  const { store } = await connected();
  await waitFor(() => store.attention() !== null);
  const returnAt = new Date(Date.now() + 30 * 60_000).toISOString();
  expect(await store.setHorizon(returnAt, 180, "先看发布清单")).toBe(true);
  expect(store.horizon()).toMatchObject({
    workspaceId: "home_studio",
    returnAt,
    reserveSeconds: 180,
    intent: "先看发布清单",
  });
  expect(await store.refreshAttention()).toBe(true);
  expect(store.horizon()?.intent).toBe("先看发布清单");
  expect(await store.send("提前回来了")).toBe("prompted");
  await waitFor(() => store.horizon() === null);
  await waitFor(() => store.runsFor().length === 0);
  expect(await store.refreshAttention()).toBe(true);
  expect(store.horizon()).toBe(null);
  store.disconnect();
});

test("prompts carry the conversation workspace generation", async () => {
  const { store, transport, fake } = await connected();
  expect(await store.send("第一次")).toBe("prompted");
  expect(transport.prompts[0].workspaceGeneration).toBe(0);
  await waitFor(() => store.runsFor().length === 0);

  expect(await store.setProject("project_docs", true)).toBe(true);
  const generation = store.conversation()?.workspaceGeneration ?? 0;
  expect(generation).toBe(1);
  expect(await store.send("第二次")).toBe("prompted");
  expect(transport.prompts[1].workspaceGeneration).toBe(generation);
  store.disconnect();
});

test("attention history and budget preferences update through the store", async () => {
  const { store } = await connected();
  store.setAttentionBudgetSeconds(180);
  expect(store.attentionBudgetSeconds()).toBe(180);
  store.recordAttentionAction("home_studio:decision:permission:permission", "decide", 12);
  expect(store.attentionHistory().buckets["home_studio:decision:permission:permission"]).toEqual({
    handled: 1,
    deferred: 0,
    seconds: 12,
    samples: 1,
  });
  store.setAttentionBudgetSeconds(999);
  expect(store.attentionBudgetSeconds()).toBe(180);
  store.disconnect();
});
