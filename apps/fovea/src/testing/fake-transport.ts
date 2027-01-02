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
  workspaceId: string;
  model?: string;
  workspace?: { name: string; path: string };
  projectId?: string | null;
  executable?: string;
  args?: string[];
  createdAt?: string;
}

interface FixtureProject {
  id: string;
  name: string;
  path: string;
  createdAt?: string;
  workspaceId?: string;
}

interface FixtureScope {
  lineId: string;
  projectId: string | null;
  workspaceGeneration: number;
  worktreePath: string | null;
  worktreeBranch: string | null;
  referenceProjects: { projectId: string; access: "read_only" | "writable" }[];
  agentId: string | null;
  model: string | null;
}

interface ActivePrompt {
  request: PromptRequest;
  cancelled: boolean;
  timers: number[];
  permissionRequestId?: string;
}

type FixtureStatus =
  | "waitingMachine"
  | "needsHuman"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

interface FixtureInstruction {
  id: string;
  workspaceId: string;
  title: string;
  description: string | null;
  requiredCapability: string | null;
  status: FixtureStatus;
  waitingOn: "human" | "machine" | null;
  reason: string | null;
  detail: string | null;
  neededCapability: string | null;
  availableActions: string[];
  maxAttempts: number;
  attempts: number;
  attemptsRemaining: number;
  dependencies: { kind: "condition"; key: string }[];
  dependencyStates: {
    kind: "condition";
    key: string;
    status: "pending" | "satisfied" | "failed";
    detail: string | null;
  }[];
  acceptanceCriteria: { id: string; description: string }[];
  acceptanceState: "none" | "passed" | "failed" | "stale";
  outputArtifact: Record<string, unknown> | null;
  latestAcceptance: Record<string, unknown> | null;
  specVersion: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  cancelledAt: number | null;
}

interface FixtureMerge {
  id: string;
  sourceId: string;
  targetId: string;
  summary: string;
  messageIds: string[];
  createdAt: string;
}

function makeInstruction(
  input: Partial<FixtureInstruction> & { id: string; title: string; status: FixtureStatus },
): FixtureInstruction {
  const maxAttempts = input.maxAttempts ?? 1;
  const attempts = input.attempts ?? 0;
  const defaultActions =
    input.status === "waitingMachine" || input.status === "needsHuman" || input.status === "ready"
      ? ["update", "cancel"]
      : input.status === "running"
        ? ["cancel"]
        : [];
  const defaultWaiting =
    input.status === "needsHuman"
      ? "human"
      : input.status === "waitingMachine" || input.status === "ready" || input.status === "running"
        ? "machine"
        : null;
  return {
    id: input.id,
    workspaceId: input.workspaceId ?? "home_studio",
    title: input.title,
    description: input.description ?? null,
    requiredCapability: input.requiredCapability ?? null,
    status: input.status,
    waitingOn: input.waitingOn ?? defaultWaiting,
    reason: input.reason ?? null,
    detail: input.detail ?? null,
    neededCapability: input.neededCapability ?? null,
    availableActions: input.availableActions ?? defaultActions,
    maxAttempts,
    attempts,
    attemptsRemaining: input.attemptsRemaining ?? Math.max(0, maxAttempts - attempts),
    dependencies: input.dependencies ?? [],
    dependencyStates: input.dependencyStates ?? [],
    acceptanceCriteria: input.acceptanceCriteria ?? [],
    acceptanceState: input.acceptanceState ?? "none",
    outputArtifact: input.outputArtifact ?? null,
    latestAcceptance: input.latestAcceptance ?? null,
    specVersion: input.specVersion ?? 1,
    lastError: input.lastError ?? null,
    createdAt: input.createdAt ?? 1,
    updatedAt: input.updatedAt ?? input.createdAt ?? 1,
    completedAt: input.completedAt ?? null,
    cancelledAt: input.cancelledAt ?? null,
  };
}

function cloneInstruction(item: FixtureInstruction): FixtureInstruction {
  return {
    ...item,
    availableActions: [...item.availableActions],
    dependencies: item.dependencies.map((dep) => ({ ...dep })),
    dependencyStates: item.dependencyStates.map((dep) => ({ ...dep })),
    acceptanceCriteria: item.acceptanceCriteria.map((criterion) => ({ ...criterion })),
    outputArtifact: item.outputArtifact ? { ...item.outputArtifact } : null,
    latestAcceptance: item.latestAcceptance ? { ...item.latestAcceptance } : null,
  };
}

function cloneMerge(item: FixtureMerge): FixtureMerge {
  return { ...item, messageIds: [...item.messageIds] };
}

/**
 * An in-process stand-in for `src/bridge.ts`, for `nsh test` only. It keeps
 * the same frames and semantics as fovead (snake_case lines, prompt events,
 * server-stored user messages) without a socket.
 */
export class FakeTransport implements TransportLike {
  extraDetected: Array<{ id: string; name: string; executable: string; args: string[] }> = [];
  /** Prompt requests actually started by the fake daemon (including daemon-owned queue starts). */
  readonly startedPrompts: PromptRequest[] = [];

  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly homes: FixtureHome[];
  private readonly agents: FixtureAgent[];
  private readonly lines: FixtureLine[];
  private readonly messages = new Map<string, FixtureMessage[]>();
  private readonly active = new Map<string, ActivePrompt>();
  private readonly runConversations = new Map<string, string>();
  private readonly queued = new Map<string, {
    workspaceId: string; conversationId: string; text: string; request: PromptRequest;
    paused: boolean; reason: string | null; running: boolean;
  }>();
  private readonly instructions = new Map<string, FixtureInstruction[]>();
  private readonly horizons = new Map<string, {
    workspaceId: string;
    returnAt: string;
    reserveSeconds: number;
    intent: string | null;
    createdAt: string;
  }>();
  private readonly mergesByHome = new Map<string, FixtureMerge[]>();
  private readonly terminals = new Map<string, { workspaceId: string; agentId: string }>();
  private readonly projects: FixtureProject[] = [
    { id: "project_demo", name: "fovea-demo", path: "/workspace/fovea-demo", workspaceId: "home_studio" },
    { id: "project_docs", name: "docs-site", path: "/workspace/docs-site", workspaceId: "home_studio" },
  ];
  private readonly activeRuns = new Map<string, unknown[]>();
  private readonly persistedRuns: Record<string, unknown[]> = {
    line_attention: [
      {
        id: "run-history-1",
        hasPatch: true,
        conversationId: "line_attention",
        userMessageId: "msg_a1",
        assistantMessageId: "msg_a2",
        agentId: "agent_claude",
        model: "claude-sonnet-5-6",
        status: "completed",
        error: null,
        text: "",
        tools: [
          {
            callId: "hist-read",
            title: "src/main.ts",
            kind: "read",
            status: "completed",
          },
          {
            callId: "hist-search",
            title: "Find references",
            kind: "search",
            status: "completed",
          },
          {
            callId: "hist-tool-1",
            title: "Run tests",
            kind: "execute",
            status: "completed",
            details: "cargo test",
          },
        ],
        plan: [{ content: "Inspect repo", priority: "high", status: "completed" }],
        createdAt: "2026-12-03T09:01:00Z",
        updatedAt: "2026-12-03T09:02:00Z",
      },
    ],
  };
  private readonly scopes = new Map<string, FixtureScope>();
  private readonly workspaceFiles = new Map<string, string>([
    ["README.md", "# Fovea\n\n演示工作区的 README。\n"],
    ["src/main.ts", "export const focus = 'fovea';\n"],
  ]);
  private gitFiles: { path: string; status: string; staged: boolean; unstaged: boolean }[] = [];
  private gitHistory: {
    hash: string;
    short: string;
    subject: string;
    author: string;
    date: string;
    patch: string;
  }[] = [];
  private gitAhead = 1;
  private gitBranch = "feat/attention-shell";
  private gitBranches = ["feat/attention-shell", "main"];
  private linkedWorktrees = [{
    path: "/workspace/fovea-demo-wt-review",
    head: "bbbbbbb",
    branch: "review/worktree",
    detached: false,
    main: false,
    current: false,
  }];
  private counter = 0;
  private closed = false;

  constructor() {
    this.gitFiles = [{ path: "src/main.ts", status: "M", staged: false, unstaged: true }];
    const seedHash = "a".repeat(40);
    this.gitHistory = [
      {
        hash: seedHash,
        short: seedHash.slice(0, 7),
        subject: "feat: seed workspace",
        author: "Fovea",
        date: "2026-12-29T10:00:00Z",
        patch:
          "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const focus = 'old';\n+export const focus = 'fovea';\n",
      },
    ];
    this.homes = [
      { id: "home_studio", name: "Studio", isDefault: true },
      { id: "home_second", name: "第二空间", isDefault: false },
    ];
    this.agents = [
      {
        id: "agent_claude",
        name: "Claude Code",
        workspaceId: "home_studio",
        model: "claude-sonnet-5-6",
        projectId: "project_demo",
        executable: "/usr/local/bin/claude-agent",
        args: ["--acp"],
        workspace: { name: "fovea-demo", path: "/workspace/fovea-demo" },
      },
      {
        id: "agent_review",
        name: "Reviewer",
        workspaceId: "home_studio",
        model: "gpt-5.2-codex",
        projectId: "project_demo",
        executable: "/usr/local/bin/codex-agent",
        args: ["--acp"],
        workspace: { name: "fovea-demo", path: "/workspace/fovea-demo" },
      },
      {
        id: "agent_other",
        name: "Second Agent",
        workspaceId: "home_second",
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
    this.instructions.set("home_studio", [
      makeInstruction({
        id: "instr_docs",
        title: "PR 合并后更新发布文档",
        description: "用最终摘要更新文档，等链接检查通过才算完成。",
        requiredCapability: "doc.update",
        status: "needsHuman",
        reason: "permissionRequired",
        detail: "capability 'doc.update' has not been granted",
        neededCapability: "doc.update",
        maxAttempts: 3,
        dependencies: [{ kind: "condition", key: "pr-42" }],
        dependencyStates: [{ kind: "condition", key: "pr-42", status: "satisfied", detail: null }],
        acceptanceCriteria: [
          { id: "build", description: "docs build passes" },
          { id: "links", description: "All links resolve" },
        ],
        createdAt: 1,
        updatedAt: 3,
      }),
      makeInstruction({
        id: "instr_watch",
        title: "等三份分支结论齐全",
        status: "waitingMachine",
        reason: "conditionsPending",
        detail: "waiting for condition 'pr-88'",
        maxAttempts: 2,
        dependencies: [{ kind: "condition", key: "pr-88" }],
        dependencyStates: [{ kind: "condition", key: "pr-88", status: "pending", detail: null }],
        acceptanceCriteria: [{ id: "summary", description: "三条分支的结论都在摘要里" }],
        createdAt: 2,
        updatedAt: 2,
      }),
      makeInstruction({
        id: "instr_archive",
        title: "归档注意力原型决策",
        status: "completed",
        attempts: 1,
        acceptanceCriteria: [{ id: "decision", description: "决策已归档" }],
        acceptanceState: "passed",
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
      }),
    ]);
    this.instructions.set("home_second", []);
    this.mergesByHome.set("home_studio", []);
    this.mergesByHome.set("home_second", []);
  }

  send(request: OutboundRequest): void {
    if (this.closed) return;
    if ((request as { type: string }).type === "resume") return;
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
    this.terminals.clear();
    this.listeners.clear();
  }

  /** Test hook: exposes a daemon-style active run snapshot for `runs.active`. */
  setActiveRuns(workspaceId: string, conversationId: string, runs: unknown[]): void {
    this.activeRuns.set(`${workspaceId}:${conversationId}`, runs);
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

  private requireHome(workspaceId: string): void {
    if (!workspaceId || !this.homes.some((home) => home.id === workspaceId)) {
      throw new Error("home not found");
    }
  }

  private rejectUnknownFields(
    params: Record<string, unknown>,
    allowed: readonly string[],
    method: string,
  ): void {
    for (const key of Object.keys(params)) {
      const routingWorktree = key === "worktreePath" && allowed.includes("workspaceId") && allowed.includes("agentId");
      if (!allowed.includes(key) && !routingWorktree) {
        throw new Error(`invalid params for ${method}: unknown field '${key}'`);
      }
    }
  }

  private branchForTarget(params: Record<string, unknown>): string {
    const worktreePath = typeof params.worktreePath === "string" ? params.worktreePath : null;
    if (worktreePath) {
      return this.linkedWorktrees.find((item) => item.path === worktreePath)?.branch ?? this.gitBranch;
    }
    const conversationId = typeof params.conversationId === "string" ? params.conversationId : null;
    if (conversationId && this.line(conversationId)) {
      const scope = this.scopeOf(conversationId);
      if (scope.worktreePath) return scope.worktreeBranch ?? this.gitBranch;
    }
    return this.gitBranch;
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
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
    if ((method.startsWith("workspace.") || method.startsWith("git.") || method === "terminal.start") && params.conversationId) {
      const { workspaceGeneration, expectedProjectId, ...fields } = params;
      const scope = this.scopeOf(String(params.conversationId));
      const agent = this.agents.find((item) => item.id === params.agentId);
      if (workspaceGeneration !== scope.workspaceGeneration || expectedProjectId !== scope.projectId) {
        throw new Error("SCOPE_CHANGED");
      }
      params = fields;
    }
    switch (method) {
      case "session.workspace":
        return { id: this.homes[0].id };
      case "backup.export": {
        this.requireHome(workspaceId);
        return {
          path: typeof params.path === "string" && params.path ? params.path : "/data/exports/home.fovea.json",
          lines: 2,
          messages: 1,
          merges: 0,
          bytes: 1024,
        };
      }
      case "backup.import": {
        const path = typeof params.path === "string" ? params.path.trim() : "";
        if (!path) throw new Error("import path must not be empty");
        return { workspaceId: "home_studio" };
      }
      case "agents.list":
        return this.agents
          .filter((agent) => !workspaceId || agent.workspaceId === workspaceId)
          .map((agent) => ({ ...agent }));
      case "projects.list":
        this.requireHome(workspaceId);
        return this.projects
          .filter((project) => (project.workspaceId ?? "home_studio") === workspaceId)
          .map((project) => ({ ...project }));
      case "projects.probe": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "projectId"], "projects.probe");
        const project = this.projects.find(
          (item) => item.id === params.projectId && item.workspaceId === workspaceId,
        );
        if (!project) throw new Error("project not found");
        const missing = project.path.includes("missing");
        return {
          projectId: project.id,
          name: project.name,
          path: project.path,
          exists: !missing,
          ok: !missing,
          detail: missing ? "project directory not found" : null,
        };
      }
      case "projects.create": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "name", "path"], "projects.create");
        const name = String(params.name ?? "").trim();
        const path = String(params.path ?? "").trim();
        if (!name || !path) throw new Error("project name and path are required");
        if (!path.startsWith("/")) throw new Error("project path must be absolute");
        if (this.projects.some((project) => project.path === path)) {
          throw new Error("a project already exists at this path");
        }
        const project = { id: this.id("project"), name, path, workspaceId };
        this.projects.push(project);
        return { ...project };
      }
      case "projects.delete": {
        this.requireHome(workspaceId);
        const projectId = String(params.projectId ?? "");
        const index = this.projects.findIndex((project) => project.id === projectId);
        if (index < 0) throw new Error("project not found");
        if (this.agents.some((agent) => agent.projectId === projectId)) {
          throw new Error("project is still used by an agent");
        }
        this.projects.splice(index, 1);
        return null;
      }
      case "agents.create":
      case "agents.update": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "name", "executable", "args", "projectId", "model"],
          method,
        );
        const name = String(params.name ?? "").trim();
        const executable = String(params.executable ?? "").trim();
        if (!name || !executable || !executable.startsWith("/")) {
          throw new Error("agent name and absolute executable are required");
        }
        const args = Array.isArray(params.args)
          ? params.args.filter((item): item is string => typeof item === "string")
          : [];
        const projectId = typeof params.projectId === "string" ? params.projectId : null;
        if (projectId && !this.projects.some((project) => project.id === projectId)) {
          throw new Error("project not found");
        }
        const model = typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined;
        if (method === "agents.update") {
          const index = this.agents.findIndex((agent) => agent.id === params.agentId && agent.workspaceId === workspaceId);
          if (index < 0) throw new Error("agent not found");
          this.agents[index] = {
            ...this.agents[index],
            name,
            executable,
            args,
            projectId,
            ...(model ? { model } : { model: undefined }),
          };
          return { ...this.agents[index] };
        }
        const project = projectId ? this.projects.find((item) => item.id === projectId) : null;
        const agent: FixtureAgent = {
          id: this.id("agent"),
          name,
          workspaceId,
          executable,
          args,
          projectId,
          ...(model ? { model } : {}),
          ...(project ? { workspace: { name: project.name, path: project.path } } : {}),
        };
        this.agents.push(agent);
        return { ...agent };
      }
      case "agents.discover": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "agents.discover");
        return [
          {
            id: "claude-code",
            name: "Claude Code",
            executable: "/usr/local/bin/claude-agent-acp",
            args: [],
          },
          ...this.extraDetected,
        ];
      }
      case "agents.models": {
        this.requireHome(workspaceId);
        const agent = this.agents.find((item) => item.id === params.agentId && item.workspaceId === workspaceId);
        if (!agent) throw new Error("agent not found");
        const models = agent.id === "agent_claude"
          ? [{value:"model-1",name:"Model 1"}, {value:"model-2",name:"Model 2"}, {value:"default",name:"Default"}]
          : [{value:"review-1",name:"Review model"}];
        return {models, current:models[0].value, configs:[], mode:null, modes:[]};
      }
      case "agents.probe": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId"], "agents.probe");
        const agent = this.agents.find(
          (item) => item.id === params.agentId && item.workspaceId === workspaceId,
        );
        if (!agent) throw new Error("agent not found");
        const executable = agent.executable ?? "";
        const missing = !executable || executable.includes("missing");
        return {
          agentId: agent.id,
          executable,
          exists: !missing,
          ok: !missing,
          version: missing ? null : `${agent.name} 1.2.0`,
          detail: missing ? "executable not found" : null,
        };
      }
      case "agents.integrations": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId"], "agents.integrations");
        const agent = this.agents.find(
          (item) => item.id === params.agentId && item.workspaceId === workspaceId,
        );
        if (!agent) throw new Error("agent not found");
        return { agentId: agent.id, adapter: "claude-code", mcpServers: [], skills: [] };
      }
      case "agents.delete": {
        this.requireHome(workspaceId);
        const index = this.agents.findIndex((agent) => agent.id === params.agentId && agent.workspaceId === workspaceId);
        if (index < 0) throw new Error("agent not found");
        this.agents.splice(index, 1);
        return null;
      }
      case "conversations.search": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "query"], "conversations.search");
        const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
        if (!query || [...query].length > 200) throw new Error("query must be 1..200 characters");
        const hits: {
          conversationId: string;
          messageId: string;
          title: string;
          role: string;
          snippet: string;
        }[] = [];
        for (const line of this.lines) {
          if (this.homeOfLine(line.id) !== workspaceId) continue;
          const messages = this.messages.get(line.id) ?? [];
          for (const message of [...messages].reverse()) {
            if (!message.text.toLowerCase().includes(query)) continue;
            const text = message.text.trim();
            hits.push({
              conversationId: line.id,
              messageId: message.id,
              title: line.title,
              role: message.role,
              snippet: text.length > 160 ? `${text.slice(0, 160)}…` : text,
            });
            if (hits.length >= 20) return hits;
          }
        }
        return hits;
      }
      case "conversations.scope": return this.scopeOf(String(params.conversationId));
      case "conversations.list":
        return this.lines
          .filter((line) => this.homeOfLine(line.id) === workspaceId)
          .map((line) => this.withScope(line));
      case "conversations.rename": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "conversationId", "title"],
          "conversations.rename",
        );
        const lineId = typeof params.conversationId === "string" ? params.conversationId : "";
        const line = this.lines.find((item) => item.id === lineId);
        if (!line || this.homeOfLine(line.id) !== workspaceId) throw new Error("line not found");
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (!title || [...title].length > 500) throw new Error("invalid line title");
        line.title = title;
        return { ...this.withScope(line) };
      }
      case "conversations.resetSession": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "conversationId", "agentId"],
          "conversations.resetSession",
        );
        const lineId = typeof params.conversationId === "string" ? params.conversationId : "";
        const line = this.lines.find((item) => item.id === lineId);
        if (!line || this.homeOfLine(line.id) !== workspaceId) throw new Error("line not found");
        const agent = this.agents.find(
          (item) => item.id === params.agentId && item.workspaceId === workspaceId,
        );
        if (!agent) throw new Error("agent not found");
        return { cleared: 1 };
      }
      case "conversations.bindProject": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "conversationId", "projectId", "isolate", "worktreePath", "worktreeBranch", "referenceProjects", "workspaceGeneration"],
          "conversations.bindProject",
        );
        const line = this.line(String(params.conversationId ?? ""));
        if (!line || this.homeOfLine(line.id) !== workspaceId) throw new Error("line not found");
        const projectId = typeof params.projectId === "string" ? params.projectId : null;
        const project = projectId ? this.projects.find((item) => item.id === projectId) : null;
        if (projectId && !project) throw new Error("project not found");
        const isolate = params.isolate === true;
        if (isolate && !project) throw new Error("isolate requires a project");
        const worktreePath = typeof params.worktreePath === "string" ? params.worktreePath : null;
        const worktreeBranch = typeof params.worktreeBranch === "string" ? params.worktreeBranch : null;
        if (Boolean(worktreePath) !== Boolean(worktreeBranch)) throw new Error("worktree path and branch must be provided together");
        if (isolate && worktreePath) throw new Error("isolate excludes explicit worktree");
        if (worktreePath && !project) throw new Error("worktree requires a project");
        if (worktreePath) {
          const found = this.linkedWorktrees.find((item) => item.path === worktreePath && item.branch === worktreeBranch);
          if (!found) throw new Error("target is not a registered worktree for this project");
        }
        const current = this.scopeOf(line.id);
        if ((params.workspaceGeneration ?? 0) !== current.workspaceGeneration) throw new Error("SCOPE_CHANGED");
        let nextReferences = current.referenceProjects ?? [];
        if ("referenceProjects" in params) {
          if (!Array.isArray(params.referenceProjects)) throw new Error("referenceProjects must be project references");
          const seen = new Set<string>();
          nextReferences = params.referenceProjects.map((item) => {
            if (!item || typeof item !== "object") throw new Error("invalid project reference");
            const raw = item as Record<string, unknown>;
            const id = typeof raw.projectId === "string" ? raw.projectId : "";
            const access = raw.access;
            if (!id || seen.has(id) || (access !== "read_only" && access !== "writable")) throw new Error("invalid project reference");
            seen.add(id);
            if (!this.projects.some((project) => project.id === id && project.workspaceId === workspaceId)) throw new Error("project not found");
            return { projectId: id, access: access as "read_only" | "writable" };
          });
          if (nextReferences.some((item) => item.projectId === projectId)) throw new Error("primary project cannot also be a reference");
          if (!projectId && nextReferences.length > 0) throw new Error("reference projects require a primary project");
        } else if (!projectId) {
          nextReferences = [];
        }
        if (nextReferences.some((item) => item.projectId === projectId)) throw new Error("primary project cannot also be a reference");
        const nextPath = isolate ? `/workspace/worktrees/${line.id}` : worktreePath;
        const nextBranch = isolate ? `fovea/${line.id}` : worktreeBranch;
        const changed = current.projectId !== projectId || current.worktreePath !== nextPath || current.worktreeBranch !== nextBranch || JSON.stringify(current.referenceProjects ?? []) !== JSON.stringify(nextReferences);
        const next: FixtureScope = {
          ...current,
          workspaceGeneration: current.workspaceGeneration + (changed ? 1 : 0),
          projectId,
          worktreePath: nextPath,
          worktreeBranch: nextBranch,
          referenceProjects: nextReferences,
        };
        this.scopes.set(line.id, next);
        return { ...next };
      }
      case "conversations.bindAgent": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "conversationId", "agentId", "model"],
          "conversations.bindAgent",
        );
        const line = this.line(String(params.conversationId ?? ""));
        if (!line || this.homeOfLine(line.id) !== workspaceId) throw new Error("line not found");
        const next = { ...this.scopeOf(line.id) };
        if ("agentId" in params) {
          const agentId = typeof params.agentId === "string" ? params.agentId : null;
          if (agentId && !this.agents.some((agent) => agent.id === agentId && agent.workspaceId === workspaceId)) {
            throw new Error("agent not found");
          }
          next.agentId = agentId;
        }
        if ("model" in params) {
          next.model = typeof params.model === "string" && params.model.trim() ? params.model.trim() : null;
        }
        this.scopes.set(line.id, next);
        return { ...next };
      }
      case "queue.enqueue": {
        this.requireHome(workspaceId);
        const id = String(params.id ?? "");
        if (!id || this.queued.has(id) || this.active.has(id)) throw new Error("queued prompt already exists");
        const conversationId = String(params.conversationId ?? "");
        if (!this.line(conversationId)) throw new Error("line not found");
        const request = { ...params, type: "prompt" } as unknown as PromptRequest;
        this.queued.set(id, { workspaceId, conversationId, text: request.text, request, paused: false, reason: null, running: false });
        this.startNextQueued(workspaceId, conversationId);
        return { id };
      }
      case "queue.list": {
        this.requireHome(workspaceId);
        const conversationId = typeof params.conversationId === "string" ? params.conversationId : null;
        const items = Array.from(this.queued.values())
          .filter((row) => row.workspaceId === workspaceId && (!conversationId || row.conversationId === conversationId))
          .map((row) => ({
            id: row.request.id, workspaceId: row.workspaceId, conversationId: row.conversationId,
            agentId: row.request.agentId, text: row.text,
            model: row.request.model ?? null, config: row.request.config ?? [], mode: row.request.mode ?? null,
            workspaceGeneration: row.request.workspaceGeneration ?? 0,
            paused: row.paused, running: row.running, reason: row.reason,
          }));
        return { items };
      }
      case "queue.remove": {
        this.requireHome(workspaceId);
        const id = String(params.id ?? "");
        const row = this.queued.get(id);
        if (row?.running) this.handleCancel({ type: "cancel", id });
        this.queued.delete(id);
        return { removed: true };
      }
      case "queue.pause": {
        this.requireHome(workspaceId);
        const row = this.queued.get(String(params.id ?? ""));
        if (row && !row.running) { row.paused = true; row.reason = String(params.reason ?? ""); }
        return { paused: true };
      }
      case "queue.resume": {
        this.requireHome(workspaceId);
        const id = String(params.id ?? "");
        const row = this.queued.get(id);
        if (!row || !row.paused) throw new Error("queued prompt is not paused");
        row.request = { ...params, type: "prompt" } as unknown as PromptRequest;
        row.text = row.request.text; row.paused = false; row.reason = null;
        this.startNextQueued(workspaceId, row.conversationId);
        return { id };
      }
      case "runs.list": {
        this.requireHome(workspaceId);
        const conversationId = String(params.conversationId ?? "");
        return {
          items: (this.persistedRuns[conversationId] ?? []).map((run) => JSON.parse(JSON.stringify(run)) as unknown),
          before: null,
          hasMore: false,
        };
      }
      case "runs.active": {
        this.requireHome(workspaceId);
        const conversationId = String(params.conversationId ?? "");
        const seeded = this.activeRuns.get(`${workspaceId}:${conversationId}`) ?? [];
        const live = [
          ...Array.from(this.active.values())
            .filter((prompt) => !prompt.cancelled && prompt.request.workspaceId === workspaceId && prompt.request.conversationId === conversationId)
            .map((prompt) => prompt.request),
          ...Array.from(this.queued.values())
            .filter((row) => row.running && row.workspaceId === workspaceId && row.conversationId === conversationId)
            .map((row) => row.request),
        ].map((request) => ({
          id: request.id, workspaceId, conversationId, agentId: request.agentId,
          seq: 0, text: "", tools: [], plan: null, permissions: [],
        }));
        return JSON.parse(JSON.stringify([...seeded, ...live])) as unknown[];
      }
      case "conversations.create": {
        const title = String(params.title ?? "新分支");
        if (!this.homes.some((home) => home.id === workspaceId)) throw new Error("home not found");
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
        this.lineHomes.set(line.id, workspaceId);
        this.scopes.set(line.id, this.scopeOf(line.id));
        return this.withScope(line);
      }
      case "messages.list": {
        const conversationId = String(params.conversationId ?? "");
        if (!this.line(conversationId)) throw new Error("line not found");
        return {
          items: (this.messages.get(conversationId) ?? []).map((message) => ({ ...message })),
          before: null,
          hasMore: false,
        };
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
      case "attention.horizon.set": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "returnAt", "reserveSeconds", "intent"],
          "attention.horizon.set",
        );
        const returnAt = typeof params.returnAt === "string" ? params.returnAt : null;
        if (!returnAt || !Number.isFinite(Date.parse(returnAt))) {
          throw new Error("returnAt must be an RFC 3339 timestamp");
        }
        const reserveSeconds = params.reserveSeconds === undefined
          ? Math.min(180, Math.max(0, Math.floor((Date.parse(returnAt) - Date.now()) / 10_000)))
          : params.reserveSeconds;
        if (
          typeof reserveSeconds !== "number" ||
          !Number.isInteger(reserveSeconds) ||
          reserveSeconds < 0 ||
          reserveSeconds > 86_400
        ) {
          throw new Error("reserveSeconds must be a non-negative integer");
        }
        if (params.intent !== undefined && params.intent !== null && typeof params.intent !== "string") {
          throw new Error("intent must be a string");
        }
        const intent = typeof params.intent === "string" && params.intent.trim()
          ? params.intent.trim()
          : null;
        const horizon = {
          workspaceId,
          returnAt: new Date(returnAt).toISOString(),
          reserveSeconds,
          intent,
          createdAt: new Date().toISOString(),
        };
        this.horizons.set(workspaceId, horizon);
        return { ...horizon };
      }
      case "attention.horizon.clear": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "attention.horizon.clear");
        return { cleared: this.horizons.delete(workspaceId) };
      }
      case "attention.list": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "attention.list");
        const all = this.instructions.get(workspaceId) ?? [];
        const rank = (reason: string | null) =>
          reason === "dependencyFailed" ? 0 : reason === "permissionRequired" ? 1 : 2;
        const needsHuman = all
          .filter((item) => item.status === "needsHuman")
          .sort((left, right) => rank(left.reason) - rank(right.reason) || left.createdAt - right.createdAt);
        const machine = all.filter(
          (item) =>
            item.status === "waitingMachine" || item.status === "ready" || item.status === "running",
        );
        const settled = all
          .filter(
            (item) =>
              item.status === "completed" || item.status === "failed" || item.status === "cancelled",
          )
          .sort((left, right) => right.updatedAt - left.updatedAt);
        return {
          workspaceId,
          needsHuman: needsHuman.map(cloneInstruction),
          machine: machine.map(cloneInstruction),
          settled: settled.map(cloneInstruction),
          counts: {
            needsHuman: needsHuman.length,
            machine: machine.length,
            settled: settled.length,
          },
          horizon: this.horizons.get(workspaceId) ?? null,
        };
      }
      case "instructions.create": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          [
            "workspaceId",
            "title",
            "description",
            "requiredCapability",
            "maxAttempts",
            "dependencies",
            "dataRefs",
            "acceptanceCriteria",
          ],
          "instructions.create",
        );
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (!title) throw new Error("title must not be empty");
        const criteriaRaw = Array.isArray(params.acceptanceCriteria) ? params.acceptanceCriteria : [];
        if (criteriaRaw.length === 0) {
          throw new Error("acceptanceCriteria must contain at least one criterion");
        }
        const criteria: { id: string; description: string }[] = [];
        const seenCriteria = new Set<string>();
        for (const item of criteriaRaw) {
          if (!item || typeof item !== "object") throw new Error("invalid acceptanceCriteria");
          const raw = item as Record<string, unknown>;
          const id = typeof raw.id === "string" ? raw.id.trim() : "";
          const description = typeof raw.description === "string" ? raw.description.trim() : "";
          if (!id || !description) throw new Error("acceptanceCriteria needs id and description");
          if (seenCriteria.has(id)) throw new Error(`duplicate acceptance criterion id '${id}'`);
          seenCriteria.add(id);
          criteria.push({ id, description });
        }
        let maxAttempts = 1;
        if (params.maxAttempts !== undefined) {
          if (
            typeof params.maxAttempts !== "number" ||
            !Number.isInteger(params.maxAttempts) ||
            params.maxAttempts < 1
          ) {
            throw new Error("maxAttempts must be >= 1");
          }
          maxAttempts = params.maxAttempts;
        }
        const dependencies: { kind: "condition"; key: string }[] = [];
        const depsRaw = Array.isArray(params.dependencies) ? params.dependencies : [];
        for (const dep of depsRaw) {
          if (!dep || typeof dep !== "object") throw new Error("invalid dependencies");
          const raw = dep as Record<string, unknown>;
          if (raw.kind !== "condition" || typeof raw.key !== "string" || !raw.key.trim()) {
            throw new Error("only condition dependencies are supported");
          }
          dependencies.push({ kind: "condition", key: raw.key.trim() });
        }
        const requiredCapability =
          typeof params.requiredCapability === "string" && params.requiredCapability.trim()
            ? params.requiredCapability.trim()
            : null;
        const description =
          typeof params.description === "string" && params.description.trim()
            ? params.description.trim()
            : null;
        const now = Date.now();
        const status: FixtureStatus =
          dependencies.length > 0 ? "waitingMachine" : requiredCapability ? "needsHuman" : "ready";
        const dependencyStates = dependencies.map((dep) => ({
          kind: "condition" as const,
          key: dep.key,
          status: "pending" as const,
          detail: null,
        }));
        const instruction = makeInstruction({
          id: this.id("instr"),
          workspaceId,
          title,
          description,
          requiredCapability,
          status,
          reason:
            status === "waitingMachine"
              ? "conditionsPending"
              : status === "needsHuman"
                ? "permissionRequired"
                : null,
          detail:
            status === "waitingMachine"
              ? `waiting for ${dependencies.map((dep) => `condition '${dep.key}'`).join("; ")}`
              : status === "needsHuman" && requiredCapability
                ? `capability '${requiredCapability}' has not been granted`
                : null,
          neededCapability: status === "needsHuman" ? requiredCapability : null,
          maxAttempts,
          attempts: 0,
          attemptsRemaining: maxAttempts,
          dependencies,
          dependencyStates,
          acceptanceCriteria: criteria,
          acceptanceState: "none",
          outputArtifact: null,
          latestAcceptance: null,
          specVersion: 1,
          createdAt: now,
          updatedAt: now,
        });
        const list = this.instructions.get(workspaceId) ?? [];
        list.push(instruction);
        this.instructions.set(workspaceId, list);
        return { instruction: cloneInstruction(instruction) };
      }
      case "instructions.get": {
        this.requireHome(workspaceId);
        const instructionId = String(params.instructionId ?? "");
        const found = (this.instructions.get(workspaceId) ?? []).find((item) => item.id === instructionId);
        if (!found) throw new Error(`instruction '${instructionId}' not found`);
        return { instruction: cloneInstruction(found) };
      }
      case "instructions.list": {
        this.requireHome(workspaceId);
        let list = (this.instructions.get(workspaceId) ?? []).slice();
        if (typeof params.status === "string") {
          list = list.filter((item) => item.status === params.status);
        }
        if (typeof params.limit === "number" && params.limit >= 0) {
          list = list.slice(0, Math.floor(params.limit));
        }
        return { instructions: list.map(cloneInstruction) };
      }
      case "attention.deadline.list": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "attention.deadline.list");
        return [];
      }
      case "attention.lease.acquire": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "instructionId", "clientId", "ttlMs"], "attention.lease.acquire");
        return { workspaceId, instructionId: String(params.instructionId ?? ""), clientId: String(params.clientId ?? ""), expiresAt: Date.now() + 60000 };
      }
      case "attention.lease.release": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "instructionId", "clientId"], "attention.lease.release");
        return null;
      }
      case "attention.lease.list": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "attention.lease.list");
        return [];
      }
      case "attention.receipt.list": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId"], "attention.receipt.list");
        return [];
      }
      case "attention.receipt.put": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "instructionId", "action", "version"],
          "attention.receipt.put",
        );
        return [{
          id: "receipt-1",
          workspaceId,
          instructionId: String(params.instructionId ?? ""),
          action: String(params.action ?? ""),
          version: Number(params.version ?? 0),
        }];
      }
      case "instructions.cancel": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "instructionId", "reason"], "instructions.cancel");
        const instructionId = String(params.instructionId ?? "");
        const found = (this.instructions.get(workspaceId) ?? []).find(
          (item) => item.id === instructionId,
        );
        if (!found) throw new Error(`instruction '${instructionId}' not found`);
        if (found.status === "completed" || found.status === "failed") {
          throw new Error(`cannot cancel ${found.status} instruction '${instructionId}'`);
        }
        if (found.status !== "cancelled") {
          const reason =
            typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : null;
          const now = Date.now();
          found.status = "cancelled";
          found.waitingOn = null;
          found.reason = "cancelled";
          found.detail = reason;
          found.neededCapability = null;
          found.availableActions = [];
          found.cancelledAt = now;
          found.updatedAt = now;
        }
        return { instruction: cloneInstruction(found) };
      }
      case "conversations.merge": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "sourceId", "targetId", "summary", "messageIds"],
          "conversations.merge",
        );
        const sourceId = typeof params.sourceId === "string" ? params.sourceId : "";
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const summary = typeof params.summary === "string" ? params.summary.trim() : "";
        if (!summary) throw new Error("summary must not be empty");
        const source = this.line(sourceId);
        const target = this.line(targetId);
        if (!source || this.homeOfLine(sourceId) !== workspaceId) {
          throw new Error("source conversation not found");
        }
        if (!target || this.homeOfLine(targetId) !== workspaceId) {
          throw new Error("target conversation not found");
        }
        if (sourceId === targetId) throw new Error("source and target line must differ");
        let messageIds: string[] = [];
        if (params.messageIds !== undefined) {
          if (
            !Array.isArray(params.messageIds) ||
            params.messageIds.some((id) => typeof id !== "string")
          ) {
            throw new Error("messageIds must be strings");
          }
          messageIds = params.messageIds.slice() as string[];
          const sourceMessages = this.messages.get(sourceId) ?? [];
          for (const id of messageIds) {
            if (!sourceMessages.some((message) => message.id === id)) {
              throw new Error(`message ${id} is not on the source conversation`);
            }
          }
        }
        const merge: FixtureMerge = {
          id: this.id("merge"),
          sourceId,
          targetId,
          summary,
          messageIds,
          createdAt: new Date().toISOString(),
        };
        const list = this.mergesByHome.get(workspaceId) ?? [];
        list.push(merge);
        this.mergesByHome.set(workspaceId, list);
        return { merge: cloneMerge(merge) };
      }
      case "conversations.merges": {
        this.requireHome(workspaceId);
        const conversationId =
          typeof params.conversationId === "string" ? params.conversationId : null;
        const list = (this.mergesByHome.get(workspaceId) ?? [])
          .filter(
            (merge) =>
              !conversationId || merge.targetId === conversationId || merge.sourceId === conversationId,
          )
          .map(cloneMerge);
        return { merges: list };
      }
      case "workspace.files": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "path", "conversationId", "projectId"], "workspace.files");
        const path = typeof params.path === "string" ? params.path : "";
        const dirs = new Set<string>();
        const files: { name: string; path: string; kind: "file" }[] = [];
        if (path === "" || path === "src") dirs.add(path === "" ? "src" : "components");
        for (const file of this.workspaceFiles.keys()) {
          if (path === "") {
            const slash = file.indexOf("/");
            if (slash < 0) files.push({ name: file, path: file, kind: "file" });
            else dirs.add(file.slice(0, slash));
          } else if (file.startsWith(`${path}/`)) {
            const rest = file.slice(path.length + 1);
            if (!rest.includes("/")) files.push({ name: rest, path: file, kind: "file" });
          }
        }
        return {
          path,
          entries: [
            ...Array.from(dirs)
              .sort()
              .map((name) => ({ name, path: path ? `${path}/${name}` : name, kind: "dir" as const })),
            ...files,
          ],
          truncated: false,
        };
      }
      case "workspace.stamp": {
        this.requireHome(workspaceId);
        return { stamp: "fake-workspace-stamp" };
      }
      case "workspace.index": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "conversationId", "projectId", "offset", "limit"], "workspace.index");
        const entries = Array.from(this.workspaceFiles.keys()).sort().map((path) => ({
          name: path.split("/").pop() ?? path, path, kind: "file",
        }));
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit ?? 500);
        if (!Number.isInteger(offset) || !Number.isInteger(limit) || offset < 0 || limit < 1 || limit > 500) throw new Error("invalid index pagination");
        return {
          files: entries.slice(offset, offset + limit), truncated: false,
          nextOffset: offset + limit < entries.length ? offset + limit : null, total: entries.length,
        };
      }
      case "workspace.search": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "query"],
          "workspace.search",
        );
        const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
        if (!query || [...query].length > 200) throw new Error("query must be 1..200 characters");
        const results: { path: string; name: string; line: number; text: string }[] = [];
        let truncated = false;
        for (const [path, text] of Array.from(this.workspaceFiles.entries()).sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          for (const [index, line] of text.split("\n").entries()) {
            if (!line.toLowerCase().includes(query)) continue;
            if (results.length >= 50) {
              truncated = true;
              break;
            }
            results.push({
              path,
              name: path.split("/").pop() ?? path,
              line: index + 1,
              text: line.trim().slice(0, 240),
            });
          }
          if (truncated) break;
        }
        return { results, truncated };
      }
      case "workspace.read": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "path", "conversationId", "projectId"], "workspace.read");
        const path = String(params.path ?? "");
        const text = this.workspaceFiles.get(path);
        if (text === undefined) throw new Error(`file not found: ${path}`);
        return { path, text, truncated: false, revision: `fake-${text.length}` };
      }
      case "workspace.write": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "path", "text", "baseRevision", "conversationId", "projectId"],
          "workspace.write",
        );
        const path = String(params.path ?? "");
        const text = String(params.text ?? "");
        const current = this.workspaceFiles.get(path);
        if (current === undefined) throw new Error(`file not found: ${path}`);
        if (params.baseRevision !== `fake-${current.length}`) {
          throw new Error("file changed on disk since it was opened");
        }
        this.workspaceFiles.set(path, text);
        return { path, text, truncated: false, revision: `fake-${text.length}` };
      }
      case "workspace.create": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "path", "conversationId", "projectId"],
          "workspace.create",
        );
        const path = typeof params.path === "string" ? params.path.trim() : "";
        if (!path) throw new Error("path must not be empty");
        if (path.startsWith("/") || path.split("/").some((part) => part === ".." || part === ".")) {
          throw new Error("path must stay inside the workspace");
        }
        if (this.workspaceFiles.has(path)) throw new Error(`path already exists: ${path}`);
        this.workspaceFiles.set(path, "");
        return { path, text: "", truncated: false, revision: "fake-0" };
      }
      case "workspace.rename": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "from", "to", "conversationId", "projectId"],
          "workspace.rename",
        );
        const from = typeof params.from === "string" ? params.from : "";
        const to = typeof params.to === "string" ? params.to : "";
        if (!from || !to) throw new Error("paths must not be empty");
        const escapes = (path: string) =>
          path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === ".");
        if (escapes(from) || escapes(to)) throw new Error("path must stay inside the workspace");
        const text = this.workspaceFiles.get(from);
        if (text === undefined) throw new Error(`path is not available: ${from}`);
        if (this.workspaceFiles.has(to)) throw new Error(`destination already exists: ${to}`);
        this.workspaceFiles.delete(from);
        this.workspaceFiles.set(to, text);
        return { from, to };
      }
      case "workspace.delete": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "path", "conversationId", "projectId"],
          "workspace.delete",
        );
        const path = typeof params.path === "string" ? params.path : "";
        if (!path) throw new Error("path must not be empty");
        if (!this.workspaceFiles.has(path)) throw new Error(`file not found: ${path}`);
        this.workspaceFiles.delete(path);
        return { path };
      }
      case "git.status": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "conversationId", "projectId"], "git.status");
        return {
          isGit: true,
          branch: this.branchForTarget(params),
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: this.gitFiles.map((file) => ({ ...file })),
        };
      }
      case "git.stage": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "path", "conversationId", "projectId"],
          "git.stage",
        );
        const path = typeof params.path === "string" ? params.path : "";
        const file = this.gitFiles.find((item) => item.path === path);
        if (!file) throw new Error(`pathspec '${path}' did not match any files`);
        file.staged = true;
        file.unstaged = false;
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: this.gitFiles.map((item) => ({ ...item })),
        };
      }
      case "git.stageAll": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.stageAll",
        );
        for (const file of this.gitFiles) {
          file.staged = true;
          file.unstaged = false;
        }
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: this.gitFiles.map((item) => ({ ...item })),
        };
      }
      case "git.unstageAll": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.unstageAll",
        );
        for (const file of this.gitFiles) {
          file.staged = false;
          file.unstaged = true;
        }
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: this.gitFiles.map((item) => ({ ...item })),
        };
      }
      case "git.unstage": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "path", "conversationId", "projectId"],
          "git.unstage",
        );
        const path = typeof params.path === "string" ? params.path : "";
        const file = this.gitFiles.find((item) => item.path === path);
        if (!file) throw new Error(`pathspec '${path}' did not match any files`);
        file.staged = false;
        file.unstaged = true;
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: this.gitFiles.map((item) => ({ ...item })),
        };
      }
      case "git.commit": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "message", "conversationId", "projectId"],
          "git.commit",
        );
        const message = typeof params.message === "string" ? params.message.trim() : "";
        if (!message) throw new Error("commit message must not be empty");
        if (!this.gitFiles.some((file) => file.staged)) {
          throw new Error("git commit failed: nothing to commit");
        }
        this.gitFiles = [];
        this.gitAhead += 1;
        const hash = (++this.counter).toString(16).padStart(40, "c");
        this.gitHistory.unshift({
          hash,
          short: hash.slice(0, 7),
          subject: message,
          author: "You",
          date: "2026-12-30T02:00:00Z",
          patch:
            "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const focus = 'old';\n+export const focus = 'fovea';\n",
        });
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: [],
        };
      }
      case "git.branch.create": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "name"],
          "git.branch.create",
        );
        const name = String(params.name ?? "").trim();
        if (!name || name.startsWith("-") || /\s/.test(name)) {
          throw new Error("invalid branch name");
        }
        if (this.gitBranches.includes(name)) {
          throw new Error(`branch already exists: ${name}`);
        }
        this.gitBranches.push(name);
        this.gitBranch = name;
        return { branch: name };
      }
      case "git.branch.rename": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "from", "name"],
          "git.branch.rename",
        );
        const from = typeof params.from === "string" && params.from.trim()
          ? params.from.trim()
          : this.gitBranch;
        const name = String(params.name ?? "").trim();
        if (!name || name.startsWith("-") || /\s/.test(name)) throw new Error("invalid branch name");
        if (!this.gitBranches.includes(from)) throw new Error(`branch not found: ${from}`);
        if (name !== from && this.gitBranches.includes(name)) throw new Error(`branch already exists: ${name}`);
        this.gitBranches = this.gitBranches.map((item) => (item === from ? name : item));
        if (this.gitBranch === from) this.gitBranch = name;
        return { branch: name };
      }
      case "git.branch.delete": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "name", "force"],
          "git.branch.delete",
        );
        const name = String(params.name ?? "").trim();
        if (!name || name.startsWith("-") || /\s/.test(name)) throw new Error("invalid branch name");
        if (name === this.gitBranch) throw new Error("cannot delete the checked-out branch");
        if (!this.gitBranches.includes(name)) throw new Error(`branch not found: ${name}`);
        this.gitBranches = this.gitBranches.filter((item) => item !== name);
        return { deleted: name };
      }
      case "git.branches": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.branches",
        );
        return {
          branches: this.gitBranches.map((name) => ({
            name,
            current: name === this.branchForTarget(params),
          })),
        };
      }
      case "runDiff.get": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "runId"], "runDiff.get");
        return { patch: params.runId === "run-history-1" ? "--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-old\n+new\n" : null };
      }
      case "git.snapshot": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.snapshot",
        );
        return { rev: "aaaaaaa" };
      }
      case "git.diff_ref": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "hash"],
          "git.diff_ref",
        );
        const hash = typeof params.hash === "string" ? params.hash : "";
        if (!hash) throw new Error("invalid commit hash");
        return {
          hash,
          patch: "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const focus = 'old';\n+export const focus = 'fovea';\n",
          truncated: false,
        };
      }
      case "git.pr.status": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.pr.status",
        );
        return {
          available: true,
          provider: "gitcafe",
          repository: "demo/fovea",
          branch: this.gitBranch,
          number: 12,
          title: "Attention workspace",
          body: "Completes the attention-first workspace.\r\n\r\n- Native controls\r\n- Real checks",
          baseRefName: "main",
          author: "Ariestar",
          additions: 60,
          deletions: 4,
          changedFiles: 196,
          commits: 1,
          commitList: [{ oid: "aaaaaaa", subject: "feat: attention workspace" }],
          files: [{ path: "src/main.ts", additions: 2, deletions: 1, changeType: "MODIFIED" }],
          url: "https://git.cafe/demo/fovea/pull/12",
          mergeState: "clean",
          mergeable: true,
          reviewDecision: "APPROVED",
          reasons: [],
          headOid: "aaaaaaa",
          checks: {
            pending: 1,
            failing: 0,
            successful: 2,
            skipped: 0,
            total: 3,
            contexts: [
              { name: "build", state: "successful", raw: "SUCCESS" },
              { name: "test", state: "successful", raw: "SUCCESS" },
              { name: "lint", state: "pending", raw: "PENDING" },
            ],
          },
        };
      }
      case "git.worktrees": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.worktrees",
        );
        return {
          worktrees: this.gitBranches.slice(0, 1).map((branch) => ({
            path: "/repo",
            head: "aaaaaaa",
            branch,
            detached: false,
            main: true,
            current: true,
          })).concat(this.linkedWorktrees.map((item) => ({ ...item }))),
        };
      }
      case "git.worktree.prune": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId"],
          "git.worktree.prune",
        );
        return {
          worktrees: this.gitBranches.slice(0, 1).map((branch) => ({
            path: "/repo",
            head: "aaaaaaa",
            branch,
            detached: false,
            main: true,
            current: true,
          })).concat(this.linkedWorktrees.map((item) => ({ ...item }))),
        };
      }
      case "git.hunk": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "path", "side", "start", "end", "action"],
          "git.hunk",
        );
        return {};
      }
      case "git.switch": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "branch"],
          "git.switch",
        );
        const branch = typeof params.branch === "string" ? params.branch : "";
        if (!branch || branch.startsWith("-") || branch !== branch.trim()) {
          throw new Error("invalid branch name");
        }
        if (!this.gitBranches.includes(branch)) {
          throw new Error(`git switch failed: invalid reference: ${branch}`);
        }
        if (this.gitFiles.length > 0) {
          throw new Error(
            "working tree has uncommitted changes; commit them before switching branches",
          );
        }
        const worktreePath = typeof params.worktreePath === "string" ? params.worktreePath : null;
        if (worktreePath) {
          const worktree = this.linkedWorktrees.find((item) => item.path === worktreePath);
          if (!worktree) throw new Error("worktree not found");
          worktree.branch = branch;
        } else {
          this.gitBranch = branch;
        }
        return {
          isGit: true,
          branch: branch,
          hasUpstream: true,
          ahead: this.gitAhead,
          behind: 0,
          files: [],
        };
      }
      case "git.log": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "limit"],
          "git.log",
        );
        return {
          commits: this.gitHistory.map(({ patch: _patch, ...commit }) => ({ ...commit })),
        };
      }
      case "git.show": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "conversationId", "projectId", "hash"],
          "git.show",
        );
        const hash = typeof params.hash === "string" ? params.hash : "";
        if (!/^[0-9a-f]{4,40}$/.test(hash)) throw new Error("invalid commit hash");
        const commit = this.gitHistory.find((item) => item.hash.startsWith(hash));
        if (!commit) throw new Error(`unknown commit: ${hash}`);
        return { hash: commit.hash, patch: commit.patch, truncated: false };
      }
      case "git.push": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "conversationId", "projectId"], "git.push");
        if (this.gitAhead <= 0) throw new Error("git push failed: no upstream or nothing to push");
        this.gitAhead = 0;
        return {
          isGit: true,
          branch: this.gitBranch,
          hasUpstream: true,
          ahead: 0,
          behind: 0,
          files: this.gitFiles.map((file) => ({ ...file })),
        };
      }
      case "git.diff": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "path", "conversationId", "projectId"], "git.diff");
        const path = typeof params.path === "string" ? params.path : null;
        return {
          path,
          patch: path && path !== "src/main.ts" ? "" : "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const focus = 'old';\n+export const focus = 'fovea';\n",
          truncated: false,
        };
      }
      case "terminal.start": {
        this.requireHome(workspaceId);
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "terminalId", "cols", "rows", "conversationId", "projectId", "interactive"],
          "terminal.start",
        );
        const terminalId = params.terminalId;
        if (typeof terminalId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(terminalId)) {
          throw new Error("invalid terminal id");
        }
        const agent = this.agents.find(
          (item) => item.id === params.agentId && item.workspaceId === workspaceId,
        );
        if (!agent) throw new Error("agent not configured for this Home");
        if (this.terminals.has(terminalId)) throw new Error("terminal already exists");
        const cols = Number(params.cols);
        const rows = Number(params.rows);
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
          throw new Error("invalid terminal size");
        }
        this.terminals.set(terminalId, { workspaceId, agentId: agent.id });
        this.emit({ type: "terminal", id: terminalId, data: "fovea fake shell\r\n" });
        return { id: terminalId };
      }
      case "terminal.attach": {
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "id"], "terminal.attach");
        const id = String(params.id ?? "");
        const terminal = this.terminals.get(id);
        if (!terminal || terminal.workspaceId !== workspaceId || terminal.agentId !== params.agentId) {
          throw new Error("terminal not found");
        }
        return { id, data: "fovea fake shell\r\n", start: 0, end: 18 };
      }
      case "terminal.write": {
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "id", "data"],
          "terminal.write",
        );
        const terminal = this.terminals.get(String(params.id ?? ""));
        if (!terminal || terminal.workspaceId !== workspaceId || terminal.agentId !== params.agentId) {
          throw new Error("terminal not found");
        }
        return { written: String(params.data ?? "").length };
      }
      case "terminal.resize": {
        this.rejectUnknownFields(
          params,
          ["workspaceId", "agentId", "id", "cols", "rows"],
          "terminal.resize",
        );
        const terminal = this.terminals.get(String(params.id ?? ""));
        if (!terminal || terminal.workspaceId !== workspaceId || terminal.agentId !== params.agentId) {
          throw new Error("terminal not found");
        }
        return { ok: true };
      }
      case "terminal.close": {
        this.rejectUnknownFields(params, ["workspaceId", "agentId", "id"], "terminal.close");
        const id = String(params.id ?? "");
        const terminal = this.terminals.get(id);
        if (!terminal || terminal.workspaceId !== workspaceId || terminal.agentId !== params.agentId) {
          throw new Error("terminal not found");
        }
        this.terminals.delete(id);
        return { closed: true };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  private scopeOf(lineId: string): FixtureScope {
    return (
      this.scopes.get(lineId) ?? {
        lineId,
        workspaceGeneration: 0,
        projectId: lineId === "line_attention" ? "project_demo" : null,
        worktreePath: null,
        worktreeBranch: null,
        referenceProjects: [],
        agentId: null,
        model: null,
      }
    );
  }

  private withScope(line: FixtureLine): Record<string, unknown> {
    return { ...line, ...this.scopeOf(line.id) };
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
    if (!line || this.homeOfLine(line.id) !== request.workspaceId) {
      this.emit({ type: "error", id: request.id, message: "conversation not found" });
      return;
    }
    const agent = this.agents.find(
      (item) => item.id === request.agentId && item.workspaceId === request.workspaceId,
    );
    if (!agent) {
      this.emit({ type: "error", id: request.id, message: "agent not configured for this Home" });
      return;
    }
    for (const prompt of this.active.values()) {
      if (
        prompt.request.workspaceId === request.workspaceId &&
        prompt.request.conversationId === request.conversationId &&
        !prompt.cancelled
      ) {
        this.emit({ type: "error", id: request.id, message: "session is busy" });
        return;
      }
    }
    this.startedPrompts.push(request);
    const userMessage: FixtureMessage = {
      id: this.id("msg"),
      role: "user",
      text: request.text,
    };
    this.append(request.conversationId, userMessage);
    const prompt: ActivePrompt = { request, cancelled: false, timers: [] };
    this.active.set(request.id, prompt);
    this.runConversations.set(request.id, request.conversationId);
    if (request.text.includes("思考")) {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          this.emit({
            type: "thought",
            id: request.id,
            text: "先检查权限边界，再决定最小验证步骤。",
          });
        }, 5) as unknown as number,
      );
    }
    if (request.text.includes("命令")) {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          this.emit({
            type: "commands",
            id: request.id,
            commands: [
              { name: "compact", description: "压缩当前会话上下文" },
              { name: "review", description: "审查当前改动" },
            ],
          });
        }, 5) as unknown as number,
      );
    }
    if (request.text.includes("不支持模型")) {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          this.emit({
            type: "config",
            id: request.id,
            current: null,
            models: [],
            configs: [],
            mode: null,
            modes: [],
          });
        }, 5) as unknown as number,
      );
    }
    if (request.text.includes("模型") && !request.text.includes("不支持模型")) {
      prompt.timers.push(
        setTimeout(() => {
          if (prompt.cancelled) return;
          const thought =
            request.config?.find((item) => item.id === "thought_level")?.value ?? "medium";
          this.emit({
            type: "config",
            id: request.id,
            current: request.model?.startsWith("model-") ? request.model : "model-1",
            models: [
              { value: "model-1", name: "Model 1" },
              { value: "model-2", name: "Model 2" },
            ],
            configs: [
              {
                id: "thought_level",
                name: "Reasoning",
                current: thought,
                values: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
            mode:
              request.mode && ["default", "plan", "accept_edits"].includes(request.mode)
                ? request.mode
                : "default",
            modes: [
              { id: "default", name: "Default", description: "Standard" },
              { id: "plan", name: "Plan", description: "Read-only planning" },
              { id: "accept_edits", name: "Accept edits", description: "Apply edits directly" },
            ],
          });
        }, 5) as unknown as number,
      );
    }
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
            kind: "execute",
            details: "cargo test --workspace",
            diffs: [
              {
                path: "src/main.ts",
                patch:
                  "--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const focus = 'old';\n+export const focus = 'fovea';\n",
              },
            ],
            locations: [{ path: "src/main.ts", line: 1 }],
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
          const configEcho = [
            ...(request.config ?? []).map((item) => `${item.id}=${item.value}`),
            ...(request.mode ? [`mode=${request.mode}`] : []),
          ].join(",");
          const reply = configEcho
            ? `收到（${configEcho}）。先做最小的一步，证据留在右侧。`
            : "收到。先做最小的一步，证据留在右侧。";
          this.append(request.conversationId, {
            id: this.id("msg"),
            role: "assistant",
            text: reply,
          });
          this.active.delete(request.id);
          this.finishPrompt(request.id);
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
      emitStep(2500, () => {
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
      emitStep(4200, () => {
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
        this.finishPrompt(runId);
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
      this.finishPrompt(runId);
    });
  }

  private handleCancel(request: CancelRequest): void {
    const prompt = this.active.get(request.id);
    if (!prompt) return;
    prompt.cancelled = true;
    for (const timer of prompt.timers) clearTimeout(timer);
    this.active.delete(request.id);
    this.queued.delete(request.id);
    this.emit({ type: "error", id: request.id, message: "cancelled" });
    const conversationId = this.runConversations.get(request.id);
    this.runConversations.delete(request.id);
    if (conversationId) {
      const workspaceId = this.homeOfLine(conversationId);
      if (workspaceId) this.startNextQueued(workspaceId, conversationId);
    }
  }

  private finishPrompt(id: string): void {
    this.queued.delete(id);
    this.emit({ type: "done", id });
    const conversationId = this.runConversations.get(id);
    this.runConversations.delete(id);
    if (!conversationId) return;
    const workspaceId = this.homeOfLine(conversationId);
    if (workspaceId) this.startNextQueued(workspaceId, conversationId);
  }

  private startNextQueued(workspaceId: string, conversationId: string): void {
    if (Array.from(this.active.values()).some((prompt) => prompt.request.workspaceId === workspaceId && prompt.request.conversationId === conversationId && !prompt.cancelled)) return;
    const next = Array.from(this.queued.values()).find((row) => row.workspaceId === workspaceId && row.conversationId === conversationId && !row.paused && !row.running);
    if (!next) return;
    next.running = true;
    setTimeout(() => {
      if (this.queued.get(next.request.id) === next && !next.paused) this.handlePrompt(next.request);
    }, 25) as unknown as number;
  }
}

export const fakeTransport = new FakeTransport();
