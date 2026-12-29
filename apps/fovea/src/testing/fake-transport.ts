import type {
  AgentEvent,
  CancelRequest,
  OutboundRequest,
  PermissionDecisionRequest,
  PromptRequest,
  RpcRequest,
  TransportLike,
} from "../protocol";

interface FixtureMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
}

interface FixtureLine {
  id: string;
  title: string;
  parent_line_id: string | null;
  selected_message_ids: string[];
  created_at: string;
}

interface FixtureHome {
  id: string;
  name: string;
  isDefault: boolean;
}

interface FixtureAgent {
  id: string;
  name: string;
  homeId: string;
  model?: string;
  permissionMode?: "ask" | "full_access";
}

interface ActivePrompt {
  request: PromptRequest;
  cancelled: boolean;
  timers: number[];
  permissionRequestId?: string;
}

/**
 * An in-process stand-in for `src/bridge.ts`, for `nsh test` only. It keeps
 * the same frames and semantics as fovead (snake_case lines, prompt events,
 * server-stored user messages) without a socket.
 */
export class FakeTransport implements TransportLike {
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly homes: FixtureHome[];
  private readonly agents: FixtureAgent[];
  private readonly lines: FixtureLine[];
  private readonly messages = new Map<string, FixtureMessage[]>();
  private readonly active = new Map<string, ActivePrompt>();
  private counter = 0;
  private closed = false;

  constructor() {
    this.homes = [
      { id: "home_studio", name: "Studio", isDefault: true },
      { id: "home_second", name: "第二空间", isDefault: false },
    ];
    this.agents = [
      {
        id: "agent_claude",
        name: "Claude Code",
        homeId: "home_studio",
        model: "claude-sonnet-5-6",
        permissionMode: "ask",
      },
      {
        id: "agent_review",
        name: "Reviewer",
        homeId: "home_studio",
        model: "gpt-5.2-codex",
        permissionMode: "full_access",
      },
      {
        id: "agent_other",
        name: "Second Agent",
        homeId: "home_second",
        permissionMode: "ask",
      },
    ];
    this.lines = [
      {
        id: "line_attention",
        title: "Attention shell",
        parent_line_id: null,
        selected_message_ids: [],
        created_at: "2026-12-03T09:00:00Z",
      },
      {
        id: "line_dark",
        title: "深色模式的想法",
        parent_line_id: "line_attention",
        selected_message_ids: ["msg_a1"],
        created_at: "2026-12-02T09:00:00Z",
      },
      {
        id: "line_second",
        title: "第二空间的分支",
        parent_line_id: null,
        selected_message_ids: [],
        created_at: "2026-12-03T09:00:00Z",
      },
    ];
    this.messages.set("line_attention", [
      { id: "msg_a1", role: "user", text: "把注意力放在结果上，不要被工具输出淹没。" },
      {
        id: "msg_a2",
        role: "assistant",
        text: "先说结果：三条分支已经合并，证据留在右侧。下一步只等你决定是否采用。",
      },
    ]);
    this.messages.set("line_dark", []);
    this.messages.set("line_second", [
      { id: "msg_s1", role: "user", text: "换一个 Home，思路也换一个房间。" },
    ]);
  }

  send(request: OutboundRequest): void {
    if (this.closed) return;
    if (request.type === "rpc") {
      this.handleRpc(request);
      return;
    }
    if (request.type === "prompt") {
      this.handlePrompt(request);
      return;
    }
    if (request.type === "permissionDecision") {
      this.handlePermissionDecision(request);
      return;
    }
    this.handleCancel(request);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.closed = true;
    for (const prompt of this.active.values()) {
      for (const timer of prompt.timers) clearTimeout(timer);
    }
    this.active.clear();
    this.listeners.clear();
  }

  private emit(event: AgentEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }

  private line(id: string): FixtureLine | undefined {
    return this.lines.find((item) => item.id === id);
  }

  private handleRpc(request: RpcRequest): void {
    try {
      const value = this.route(request.method, request.params);
      this.emit({ type: "result", id: request.id, value });
    } catch (error) {
      this.emit({
        type: "error",
        id: request.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private route(method: string, params: Record<string, unknown>): unknown {
    const homeId = typeof params.homeId === "string" ? params.homeId : "";
    switch (method) {
      case "homes.list":
        return this.homes.map((home) => ({ ...home }));
      case "homes.create": {
        const name = String(params.name ?? "Home");
        const home = { id: this.id("home"), name, isDefault: false };
        this.homes.push(home);
        return { ...home };
      }
      case "agents.list":
        return this.agents
          .filter((agent) => !homeId || agent.homeId === homeId)
          .map((agent) => ({ ...agent }));
      case "conversations.list":
        return this.lines
          .filter((line) => this.homeOfLine(line.id) === homeId)
          .map((line) => ({ ...line }));
      case "conversations.create": {
        const title = String(params.title ?? "新分支");
        if (!this.homes.some((home) => home.id === homeId)) throw new Error("home not found");
        const parentId = typeof params.parentId === "string" ? params.parentId : null;
        const ids = Array.isArray(params.messageIds)
          ? params.messageIds.filter((item): item is string => typeof item === "string")
          : [];
        if (parentId) {
          const parent = this.line(parentId);
          if (!parent) throw new Error("parent line not found");
          const parentMessages = this.messages.get(parentId) ?? [];
          for (const id of ids) {
            if (!parentMessages.some((message) => message.id === id)) {
              throw new Error(`message ${id} is not on the parent line`);
            }
          }
        } else if (ids.length > 0) {
          throw new Error("context needs a parent");
        }
        const line: FixtureLine = {
          id: this.id("line"),
          title,
          parent_line_id: parentId,
          selected_message_ids: ids,
          created_at: new Date().toISOString(),
        };
        this.lines.push(line);
        this.messages.set(line.id, []);
        this.lineHomes.set(line.id, homeId);
        return { ...line };
      }
      case "messages.list": {
        const conversationId = String(params.conversationId ?? "");
        if (!this.line(conversationId)) throw new Error("line not found");
        return (this.messages.get(conversationId) ?? []).map((message) => ({ ...message }));
      }
      case "messages.add": {
        const conversationId = String(params.conversationId ?? "");
        if (!this.line(conversationId)) throw new Error("line not found");
        const text = String(params.text ?? "");
        if (!text.trim()) throw new Error("empty message");
        const message: FixtureMessage = { id: this.id("msg"), role: "user", text };
        this.append(conversationId, message);
        return { ...message };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  private readonly lineHomes = new Map<string, string>([
    ["line_attention", "home_studio"],
    ["line_dark", "home_studio"],
    ["line_second", "home_second"],
  ]);

  private homeOfLine(lineId: string): string | undefined {
    return this.lineHomes.get(lineId);
  }

  private append(conversationId: string, message: FixtureMessage): void {
    const list = this.messages.get(conversationId) ?? [];
    list.push(message);
    this.messages.set(conversationId, list);
  }

  private handlePrompt(request: PromptRequest): void {
    const line = this.line(request.conversationId);
    if (!line || this.homeOfLine(line.id) !== request.homeId) {
      this.emit({ type: "error", id: request.id, message: "conversation not found" });
      return;
    }
    const agent = this.agents.find(
      (item) => item.id === request.agentId && item.homeId === request.homeId,
    );
    if (!agent) {
      this.emit({ type: "error", id: request.id, message: "agent not configured for this Home" });
      return;
    }
    if (agent.permissionMode && request.permissionMode !== agent.permissionMode) {
      this.emit({
        type: "error",
        id: request.id,
        message: "prompt is missing the selected agent's permissionMode",
      });
      return;
    }
    for (const prompt of this.active.values()) {
      if (
        prompt.request.homeId === request.homeId &&
        prompt.request.conversationId === request.conversationId &&
        !prompt.cancelled
      ) {
        this.emit({ type: "error", id: request.id, message: "session is busy" });
        return;
      }
    }
    const userMessage: FixtureMessage = {
      id: this.id("msg"),
      role: "user",
      text: request.text,
    };
    this.append(request.conversationId, userMessage);
    const prompt: ActivePrompt = { request, cancelled: false, timers: [] };
    this.active.set(request.id, prompt);
    if (request.text.includes("权限")) {
      prompt.permissionRequestId = this.id("perm");
      const requestId = prompt.permissionRequestId;
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          this.emit({
            type: "plan",
            id: request.id,
            entries: [
              { content: "确认执行权限", priority: "high", status: "in_progress" },
              { content: "运行最小验证", priority: "medium", status: "pending" },
            ],
          });
          this.emit({
            type: "permission",
            id: request.id,
            requestId,
            title: "允许运行本地验证命令？",
            options: [
              { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
              { optionId: "allow_always", name: "始终允许", kind: "allow_always" },
              { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
            ],
          });
        }, 15) as unknown as number,
      );
      return;
    }
    const slow = request.text.includes("慢慢");
    prompt.timers.push(
      setTimeout(() => {
        if (prompt.cancelled) return;
        this.emit({ type: "delta", id: request.id, text: "收到。" });
      }, 20) as unknown as number,
    );
    if (!slow) {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          const reply = "收到。先做最小的一步，证据留在右侧。";
          this.append(request.conversationId, {
            id: this.id("msg"),
            role: "assistant",
            text: reply,
          });
          this.active.delete(request.id);
          this.emit({ type: "done", id: request.id });
        }, 70) as unknown as number,
      );
    }
  }
  private handlePermissionDecision(request: PermissionDecisionRequest): void {
    const prompt = Array.from(this.active.values()).find(
      (item) => !item.cancelled && item.permissionRequestId === request.requestId,
    );
    if (!prompt) return;
    const optionId = request.optionId;
    const allowed = typeof optionId === "string" && optionId.startsWith("allow");
    if (optionId !== null && !allowed && optionId !== "reject_once") {
      this.emit({ type: "error", id: request.id, message: "permission option was not offered" });
      return;
    }
    prompt.permissionRequestId = undefined;
    const runId = prompt.request.id;
    const conversationId = prompt.request.conversationId;
    const emitStep = (delay: number, fn: () => void) => {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          fn();
        }, delay) as unknown as number,
      );
    };
    if (allowed) {
      emitStep(140, () => {
        this.emit({
          type: "tool",
          id: runId,
          callId: "call_test",
          title: "运行测试",
          kind: "execute",
          status: "in_progress",
          details: "$ bun test\n12 passed, 0 failed",
        });
        this.emit({
          type: "plan",
          id: runId,
          entries: [
            { content: "确认执行权限", priority: "high", status: "completed" },
            { content: "运行最小验证", priority: "medium", status: "in_progress" },
          ],
        });
      });
      emitStep(650, () => {
        this.emit({
          type: "tool",
          id: runId,
          callId: "call_test",
          title: "运行测试",
          kind: "execute",
          status: "completed",
        });
        const reply = "权限已确认，最小验证通过。";
        this.append(conversationId, {
          id: this.id("msg"),
          role: "assistant",
          text: reply,
        });
        this.active.delete(runId);
        this.emit({ type: "delta", id: runId, text: reply });
        this.emit({ type: "done", id: runId });
      });
      return;
    }
    emitStep(20, () => {
      const reply = optionId === null ? "已取消权限请求。" : "已拒绝权限请求。";
      this.append(conversationId, {
        id: this.id("msg"),
        role: "assistant",
        text: reply,
      });
      this.active.delete(runId);
      this.emit({ type: "delta", id: runId, text: reply });
      this.emit({ type: "done", id: runId });
    });
  }

  private handleCancel(request: CancelRequest): void {
    const prompt = this.active.get(request.id);
    if (!prompt) return;
    prompt.cancelled = true;
    for (const timer of prompt.timers) clearTimeout(timer);
    this.active.delete(request.id);
    this.emit({ type: "error", id: request.id, message: "cancelled" });
  }
}

export const fakeTransport = new FakeTransport();
