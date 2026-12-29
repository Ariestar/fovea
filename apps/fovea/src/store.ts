import { selectedStyles, type Scheme } from "./theme";
import { batch, signal } from "nsh";
import { FoveaClient, frameId } from "./client";
import type {
  PromptRequest,
  RunEvent,
  TerminalEvent,
  TerminalExitEvent,
} from "./protocol";
import type { PermissionMode, TransportConfig, TransportLike } from "./protocol";
import { ConnectionRuntime } from "./connection";
import type { ConnectionState, ReconnectOptions } from "./connection";
export type { ConnectionState } from "./connection";
import {
  contextMessages,
  conversationKey,
  conversationTree,
  findInstruction,
  isAncestor,
  mergeToolCall,
  mergeWithPending,
  newestFirst,
  titleFromText,
  toAgent,
  toAttention,
  toConversation,
  toGitDiff,
  toGitStatus,
  toHome,
  toInstruction,
  toMerge,
  toMergeList,
  toMessage,
  toPermissionSnapshots,
  toPersistedRun,
  toPlanEntries,
  toProject,
  toScopeFields,
  toToolCalls,
  toWorkspaceFile,
  toWorkspaceListing,
  upsertPermissionPrompt,
  withInstruction,
} from "./model";
import type {
  AgentInfo,
  AcceptanceCriterion,
  AttentionSnapshot,
  ChatMessage,
  Conversation,
  ConversationMerge,
  GitDiff,
  GitStatus,
  HomeInfo,
  InstructionView,
  PendingMessage,
  PermissionPrompt,
  PersistedRun,
  PlanEntry,
  ProjectInfo,
  ReadingPosition,
  Run,
  RunNote,
  StashItem,
  ToolCall,
  WorkspaceFile,
  WorkspaceListing,
} from "./model";
import type { ThemeMode, UiPrefs } from "./persistence";
import { savePrefs, stashItem } from "./persistence";

export type SendOutcome = "prompted" | "stashed" | "busy" | "no-agent" | "ignored";

export interface BranchContext {
  parentId: string;
  parentTitle: string;
  picked: ChatMessage[];
  missing: number;
}

export interface ReentryState {
  key: string;
  seenCount: number;
  total: number;
  at: number;
}

export interface InstructionCreateInput {
  title: string;
  description?: string;
  conditionKey?: string;
  requiredCapability?: string;
  acceptanceCriteria: AcceptanceCriterion[];
  maxAttempts?: number;
}

export interface InstructionResult {
  instruction: InstructionView | null;
  error: string | null;
}

export interface MergeResult {
  merge: ConversationMerge | null;
  error: string | null;
}

export type TerminalStatus = "starting" | "running" | "reconnecting" | "exited" | "error";

export interface TerminalSession {
  id: string;
  homeId: string;
  agentId: string;
  /** Retained output; oldest characters drop once it exceeds the cap. */
  output: string;
  /** Number of characters dropped from the front of `output`. */
  outputStart: number;
  status: TerminalStatus;
  exitCode: number | null;
  error: string | null;
}

const MAX_TERMINAL_OUTPUT = 512 * 1024;
const TERMINAL_TRIM_CHARS = 128 * 1024;

export interface StoreOptions {
  connect(config: TransportConfig): TransportLike;
  prefs: UiPrefs;
  persist?(prefs: UiPrefs): void;
  now?(): number;
  /** Override reconnect backoff/timers for tests. */
  reconnect?: ReconnectOptions;
}

export class FoveaStore {
  readonly connection = signal<ConnectionState>("offline");
  readonly connectionError = signal<string | null>(null);
  readonly endpoint = signal("");
  readonly homes = signal<HomeInfo[]>([]);
  readonly homeId = signal<string | null>(null);
  readonly agents = signal<AgentInfo[]>([]);
  readonly projects = signal<ProjectInfo[]>([]);
  readonly conversations = signal<Conversation[]>([]);
  readonly draftParentId = signal<string | null>(null);
  /** Messages selected when a branch draft was opened from the transcript. */
  readonly draftContextIds = signal<string[]>([]);
  readonly conversationId = signal<string | null>(null);
  readonly messages = signal<Record<string, ChatMessage[]>>({});
  readonly pendingMessages = signal<Record<string, PendingMessage[]>>({});
  readonly runs = signal<Record<string, Run>>({});
  readonly notes = signal<Record<string, RunNote[]>>({});
  readonly branchContexts = signal<Record<string, BranchContext>>({});
  readonly reentry = signal<ReentryState | null>(null);
  /** Latest `attention.list` snapshot for the open Home; null until real data arrives. */
  readonly attention = signal<AttentionSnapshot | null>(null);
  readonly attentionError = signal<string | null>(null);
  /** Persisted branch merges by target conversation key (`home:conversation`). */
  readonly merges = signal<Record<string, ConversationMerge[]>>({});
  readonly drafts = signal<Record<string, string>>({});
  readonly stash = signal<StashItem[]>([]);
  readonly snoozed = signal<string[]>([]);
  readonly workspace = signal<WorkspaceListing | null>(null);
  readonly workspaceFile = signal<WorkspaceFile | null>(null);
  readonly gitStatus = signal<GitStatus | null>(null);
  readonly gitDiff = signal<GitDiff | null>(null);
  readonly workspaceError = signal<string | null>(null);
  readonly persistedRuns = signal<Record<string, PersistedRun[]>>({});
  readonly draftProjectId = signal<string | null>(null);
  readonly draftIsolateWorktree = signal(false);
  readonly draftModel = signal<string | null>(null);
  readonly draftPermissionMode = signal<PermissionMode | null>(null);
  readonly terminals = signal<Record<string, TerminalSession>>({});
  readonly activeTerminal = signal<string | null>(null);
  private readonly agentSelection = signal<string | null>(null);
  readonly styles = signal(selectedStyles());
  readonly theme = signal<ThemeMode>("system");
  readonly notice = signal<string | null>(null);

  private readonly options: StoreOptions;
  private readonly runtime: ConnectionRuntime;
  private prefs: UiPrefs;
  private homeVersion = 0;
  private refreshVersion: Record<string, number> = {};
  private mergeVersion: Record<string, number> = {};
  private attentionVersion = 0;
  private workspaceVersion = 0;
  private noticeToken = 0;
  private readonly terminalQueues = new Map<string, { pending: string; busy: boolean }>();

  constructor(options: StoreOptions) {
    this.options = options;
    this.prefs = options.prefs;
    this.endpoint.set(options.prefs.url);
    this.theme.set(options.prefs.theme);
    this.styles.set(options.prefs.styles);
    this.drafts.set({ ...options.prefs.drafts });
    this.stash.set(options.prefs.stash.slice());
    this.snoozed.set(options.prefs.snoozed.slice());
    this.runtime = new ConnectionRuntime(
      {
        createTransport: (config) => options.connect(config),
        initialLoad: (client, session, config) => this.initialLoad(client, session, config),
        reconnectLoad: (client, session) => this.reconnectLoad(client, session),
        onState: (state, error) => this.applyConnectionState(state, error),
        onRunEvent: (event) => this.handleRunEvent(event),
        onResumeRejected: (runId, message) => this.settleRejectedRun(runId, message),
        onTerminalEvent: (event) => this.handleTerminalEvent(event),
      },
      options.reconnect,
    );
  }

  private get client(): FoveaClient | null {
    return this.runtime.client;
  }

  private get session(): number {
    return this.runtime.session;
  }

  // ---------------------------------------------------------------- derived

  home(): HomeInfo | null {
    const id = this.homeId();
    return id ? this.homes().find((home) => home.id === id) ?? null : null;
  }

  conversation(): Conversation | null {
    const id = this.conversationId();
    return id ? this.conversations().find((item) => item.id === id) ?? null : null;
  }

  key(homeId?: string | null, conversationId?: string | null): string | null {
    const home = homeId ?? this.homeId();
    const conversation = conversationId ?? this.conversationId();
    return home && conversation ? conversationKey(home, conversation) : null;
  }

  currentMessages(): ChatMessage[] {
    const key = this.key();
    return key ? this.messages()[key] ?? [] : [];
  }

  /** Server messages plus unconfirmed local echoes for a conversation. */
  messagesFor(homeId: string, conversationId: string): ChatMessage[] {
    const key = conversationKey(homeId, conversationId);
    const server = this.messages()[key] ?? [];
    const pending = this.pendingMessages()[key] ?? [];
    return mergeWithPending(server, pending);
  }

  currentRun(): Run | null {
    const key = this.key();
    return key ? this.runs()[key] ?? null : null;
  }

  runFor(conversationId: string): Run | null {
    const home = this.homeId();
    if (!home) return null;
    return this.runs()[conversationKey(home, conversationId)] ?? null;
  }

  notesFor(conversationId?: string): RunNote[] {
    const key = this.key(null, conversationId);
    return key ? this.notes()[key] ?? [] : [];
  }

  agent(): AgentInfo | null {
    const id = this.selectedAgentId();
    return id ? this.agents().find((agent) => agent.id === id) ?? null : null;
  }

  selectedAgentId(): string | null {
    const agents = this.agents();
    if (agents.length === 0) return null;
    const chosen = this.agentSelection();
    if (chosen && agents.some((agent) => agent.id === chosen)) return chosen;
    return this.resolveStoredAgent(this.homeId(), this.agentKey());
  }
  private agentKey(): string | null {
    return this.key() ?? this.draftKey();
  }
  private resolveStoredAgent(homeId: string | null, key: string | null): string | null {
    const agents = this.agents();
    if (agents.length === 0) return null;
    if (homeId) {
      const saved = key ? this.prefs.agentByConversation[key] : undefined;
      if (saved && agents.some((agent) => agent.id === saved)) return saved;
      const legacy = this.prefs.agentByHome[homeId];
      if (legacy && agents.some((agent) => agent.id === legacy)) return legacy;
    }
    return agents[0].id;
  }
  private restoreAgentSelection(homeId: string | null, key: string | null): void {
    const conversation =
      homeId && key
        ? this.conversations().find(
            (item) => conversationKey(homeId, item.id) === key,
          ) ?? null
        : null;
    if (
      conversation?.agentId &&
      this.agents().some((agent) => agent.id === conversation.agentId)
    ) {
      this.agentSelection.set(conversation.agentId);
      return;
    }
    this.agentSelection.set(this.resolveStoredAgent(homeId, key));
  }

  /** Effective permission mode: conversation override, draft override, then Agent. */
  effectivePermissionMode(): PermissionMode | undefined {
    const conversation = this.conversation();
    if (conversation?.permissionMode) return conversation.permissionMode;
    if (this.conversationId() === null) {
      const draft = this.draftPermissionMode();
      if (draft) return draft;
    }
    return this.agent()?.permissionMode;
  }

  /** Effective model: conversation override, draft override, then Agent. */
  effectiveModel(): string | null {
    const conversation = this.conversation();
    if (conversation?.model) return conversation.model;
    if (this.conversationId() === null) {
      const draft = this.draftModel();
      if (draft) return draft;
    }
    return this.agent()?.model ?? null;
  }

  /** Project bound to the open conversation/draft, falling back to the Agent default. */
  effectiveProject(): ProjectInfo | null {
    const projects = this.projects();
    const conversation = this.conversation();
    const id =
      conversation?.projectId ??
      (this.conversationId() === null ? this.draftProjectId() : null) ??
      this.agent()?.projectId ??
      null;
    return id ? projects.find((project) => project.id === id) ?? null : null;
  }

  effectiveIsolate(): boolean {
    const conversation = this.conversation();
    if (conversation) return Boolean(conversation.worktreePath);
    return this.draftIsolateWorktree();
  }

  tree() {
    return conversationTree(this.conversations());
  }

  unseenCount(conversation: Conversation): number {
    const home = this.homeId();
    if (!home) return 0;
    const key = conversationKey(home, conversation.id);
    const server = this.messages()[key];
    if (!server) return 0;
    const seen = this.prefs.seenCounts[key];
    if (seen === undefined) return 0;
    return Math.max(0, server.length - seen);
  }

  /** Where an unsent draft lives: the open conversation, or a local slot. */
  draftKey(): string | null {
    const key = this.key();
    if (key) return key;
    const home = this.homeId();
    const parent = this.draftParentId();
    if (home && parent) return draftSlotKey(home, parent, this.draftContextIds());
    return home ? `${home}:~draft` : "local:~draft";
  }

  draft(): string {
    const key = this.draftKey();
    return key ? this.drafts()[key] ?? "" : "";
  }

  readingPosition(conversationId?: string | null): ReadingPosition | null {
    const key = this.key(null, conversationId);
    return key ? this.prefs.readingPositions[key] ?? null : null;
  }

  // ------------------------------------------------------------- connection

  async connect(url: string, token: string): Promise<boolean> {
    const cleanUrl = url.trim();
    const cleanToken = token.trim();
    if (!cleanUrl) {
      this.failConnection("请填写 fovead 地址");
      return false;
    }
    if (!cleanToken) {
      this.failConnection("请填写访问令牌");
      return false;
    }
    this.teardownRuns();
    return this.runtime.connect(cleanUrl, cleanToken);
  }

  private failConnection(message: string): void {
    this.connection.set("error");
    this.connectionError.set(message);
  }

  private applyConnectionState(state: ConnectionState, error: string | null): void {
    if (error !== null) {
      this.failConnection(error);
      return;
    }
    if (state === "connecting" && Object.keys(this.terminals()).length > 0) {
      // The daemon keeps PTYs alive across a reconnect; mark them while the
      // replacement socket attaches to their retained output.
      this.terminals.update((all) => {
        const next: Record<string, TerminalSession> = {};
        for (const [id, terminal] of Object.entries(all)) {
          next[id] =
            terminal.status === "running" || terminal.status === "starting"
              ? { ...terminal, status: "reconnecting" }
              : terminal;
        }
        return next;
      });
    } else if ((state === "offline" || state === "error") && Object.keys(this.terminals()).length > 0) {
      this.terminalQueues.clear();
      batch(() => {
        this.terminals.set({});
        this.activeTerminal.set(null);
      });
    }
    this.connection.set(state);
    this.connectionError.set(error);
    if (state === "online" && Object.values(this.terminals()).some((terminal) => terminal.status === "reconnecting")) {
      void this.reattachTerminals();
    }
  }

  disconnect(): void {
    this.runtime.disconnect();
    this.teardownRuns();
    this.connection.set("offline");
    this.connectionError.set(null);
  }

  /** Manual teardown: active runs can no longer be resumed, so settle them as unknown. */
  private teardownRuns(): void {
    const active = Object.entries(this.runs());
    if (active.length === 0) return;
    const notes = { ...this.notes() };
    const now = this.now();
    for (const [key, run] of active) {
      notes[key] = [
        ...(notes[key] ?? []),
        {
          id: frameId("note"),
          kind: "disconnected",
          message: `连接断开时「${titleOfRun(run)}」仍在进行，结果未知。`,
          at: now,
        },
      ];
    }
    this.notes.set(notes);
    this.runs.set({});
    this.pendingMessages.set({});
  }

  private async initialLoad(
    client: FoveaClient,
    session: number,
    config: TransportConfig,
  ): Promise<void> {
    const rawHomes = await client.rpc<unknown[]>("homes.list");
    if (session !== this.session) return;
    const homes = parseHomes(rawHomes);
    if (homes.length === 0) throw new Error("这个 fovead 还没有 Home");
    this.homes.set(homes);
    // Endpoint and token stay in memory only; nothing here is persisted.
    this.endpoint.set(config.url);
    const saved = this.prefs.lastHomeId;
    const preferred =
      homes.find((home) => home.id === saved) ??
      homes.find((home) => home.isDefault) ??
      homes[0];
    await this.loadHome(preferred.id, session);
    if (session !== this.session) return;
    this.touch();
  }

  /**
   * Refresh server-owned data on a replacement socket without touching local
   * UI state: drafts, the open conversation, pending echoes and active runs
   * stay as they were while homes/agents/conversations/messages/attention/
   * merges catch up.
   */
  private async reconnectLoad(client: FoveaClient, session: number): Promise<void> {
    const rawHomes = await client.rpc<unknown[]>("homes.list");
    if (session !== this.session) return;
    const homes = parseHomes(rawHomes);
    if (homes.length === 0) throw new Error("这个 fovead 还没有 Home");
    const currentHome = this.homeId();
    const chosenHome =
      homes.find((home) => home.id === currentHome) ??
      homes.find((home) => home.id === this.prefs.lastHomeId) ??
      homes.find((home) => home.isDefault) ??
      homes[0];
    this.homes.set(homes);
    if (chosenHome.id !== currentHome) {
      await this.loadHome(chosenHome.id, session);
      if (session !== this.session) return;
      this.touch();
      return;
    }
    const homeId = chosenHome.id;
    const [rawAgents, rawConversations, rawProjects] = await Promise.all([
      client.rpc<unknown[]>("agents.list", { homeId }),
      client.rpc<unknown[]>("conversations.list", { homeId }),
      client.rpc<unknown[]>("projects.list", { homeId }),
    ]);
    if (session !== this.session) return;
    const agents = parseAgents(rawAgents, homeId);
    const conversations = parseConversations(rawConversations);
    const projects = parseProjects(rawProjects);
    batch(() => {
      this.agents.set(agents);
      this.projects.set(projects);
      this.conversations.set(conversations);
    });
    const openId = this.conversationId();
    if (openId !== null && conversations.some((item) => item.id === openId)) {
      this.restoreAgentSelection(homeId, conversationKey(homeId, openId));
      void this.refreshWorkspace();
      await this.reloadMessages(client, homeId, openId, session);
      if (session !== this.session) return;
      const conversation = conversations.find((item) => item.id === openId);
      if (conversation?.parentId) {
        await this.loadBranchContext(conversation, session);
        if (session !== this.session) return;
      }
      await this.loadMerges(homeId, openId, session);
      if (session !== this.session) return;
      void this.loadRuns(homeId, openId, session);
      void this.attachActiveRuns(homeId, openId, session);
    } else if (openId !== null) {
      const target =
        conversations.find((item) => item.id === this.prefs.lastConversationByHome[homeId]) ??
        newestFirst(conversations)[0] ??
        null;
      await this.openConversation(target?.id ?? null, { initial: true, session });
      if (session !== this.session) return;
    }
    await this.refreshAttention(homeId, session);
    if (session !== this.session) return;
    this.touch();
  }

  private async reloadMessages(
    client: FoveaClient,
    homeId: string,
    conversationId: string,
    session: number,
  ): Promise<void> {
    const key = conversationKey(homeId, conversationId);
    const version = (this.refreshVersion[key] ?? 0) + 1;
    this.refreshVersion[key] = version;
    const raw = await client.rpc<unknown[]>("messages.list", { homeId, conversationId });
    if (session !== this.session || this.refreshVersion[key] !== version) return;
    this.applyMessages(key, raw);
  }

  // ------------------------------------------------------------------ homes

  async selectHome(homeId: string): Promise<void> {
    if (!this.client || homeId === this.homeId()) return;
    try {
      await this.loadHome(homeId, this.session);
    } catch (error) {
      this.showNotice(`切换 Home 失败：${messageOf(error)}`);
    }
  }

  private async loadHome(homeId: string, session: number): Promise<void> {
    const client = this.client;
    if (!client) throw new Error("尚未连接");
    const version = ++this.homeVersion;
    const [rawAgents, rawConversations, rawProjects] = await Promise.all([
      client.rpc<unknown[]>("agents.list", { homeId }),
      client.rpc<unknown[]>("conversations.list", { homeId }),
      client.rpc<unknown[]>("projects.list", { homeId }),
    ]);
    if (session !== this.session || version !== this.homeVersion) return;
    const agents = parseAgents(rawAgents, homeId);
    const conversations = parseConversations(rawConversations);
    const projects = parseProjects(rawProjects);
    batch(() => {
      this.homeId.set(homeId);
      this.agents.set(agents);
      this.projects.set(projects);
      this.conversations.set(conversations);
      this.persistedRuns.set({});
      this.attention.set(null);
      this.attentionError.set(null);
      this.merges.set({});
      this.draftProjectId.set(null);
      this.draftIsolateWorktree.set(false);
      this.draftModel.set(null);
      this.draftPermissionMode.set(null);
    });
    this.prefs.lastHomeId = homeId;
    this.agentSelection.set(this.resolveStoredAgent(homeId, null));
    const savedConversation = this.prefs.lastConversationByHome[homeId];
    const target =
      conversations.find((item) => item.id === savedConversation) ??
      newestFirst(conversations)[0] ??
      null;
    await this.openConversation(target?.id ?? null, { initial: true, session });
    if (session !== this.session || version !== this.homeVersion) return;
    await this.refreshAttention(homeId, session);
    this.touch();
  }

  async createHome(name: string): Promise<HomeInfo | null> {
    const client = this.client;
    const clean = name.trim();
    if (!client || !clean) return null;
    try {
      const value = await client.rpc<unknown>("homes.create", { name: clean });
      const home = toHome(value);
      if (!home) throw new Error("fovead 返回的 Home 无效");
      const homes = await client.rpc<unknown[]>("homes.list");
      const list = Array.isArray(homes)
        ? homes.map(toHome).filter((item): item is HomeInfo => item !== null)
        : this.homes();
      this.homes.set(list);
      await this.loadHome(home.id, this.session);
      return home;
    } catch (error) {
      this.showNotice(`新建 Home 失败：${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Chooses the Agent for the open conversation (or branch draft). Passing
   * null restores the default: the first available Agent, never a record-only
   * mode. Returns false when the Agent does not exist.
   */
  selectAgent(agentId: string | null): boolean {
    const home = this.homeId();
    const agents = this.agents();
    if (!home || agents.length === 0) return false;
    if (agentId !== null && !agents.some((agent) => agent.id === agentId)) return false;
    const target = agentId ?? agents[0].id;
    this.agentSelection.set(target);
    const key = this.agentKey();
    if (key) this.prefs.agentByConversation[key] = target;
    const conversationId = this.conversationId();
    if (conversationId && this.connection() === "online") {
      void this.bindAgentScope(conversationId, { agentId: target }).then((ok) => {
        if (ok) void this.refreshWorkspace();
      });
    }
    this.touch();
    void this.refreshWorkspace();
    return true;
  }

  private applyScope(conversationId: string, raw: unknown): void {
    const scope = toScopeFields(raw);
    this.conversations.update((list) =>
      list.map((conversation) =>
        conversation.id === conversationId
          ? {
              ...conversation,
              projectId: scope.projectId ?? undefined,
              worktreePath: scope.worktreePath ?? undefined,
              worktreeBranch: scope.worktreeBranch ?? undefined,
              agentId: scope.agentId ?? undefined,
              model: scope.model ?? undefined,
              permissionMode: scope.permissionMode ?? undefined,
            }
          : conversation,
      ),
    );
  }

  private async bindAgentScope(
    conversationId: string,
    fields: {
      agentId?: string;
      model?: string | null;
      permissionMode?: PermissionMode | null;
    },
  ): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    const params: Record<string, unknown> = { homeId: home, conversationId };
    if (fields.agentId !== undefined) params.agentId = fields.agentId;
    if ("model" in fields) params.model = fields.model;
    if ("permissionMode" in fields) params.permissionMode = fields.permissionMode;
    try {
      const raw = await client.rpc<unknown>("conversations.bindAgent", params);
      if (client !== this.client) return false;
      this.applyScope(conversationId, raw);
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(`更新对话执行设置失败：${messageOf(error)}`);
      return false;
    }
  }

  /** Binds a project (and optionally an isolated Git worktree) to the draft/open conversation. */
  async setProject(projectId: string | null, isolate = false): Promise<boolean> {
    const conversationId = this.conversationId();
    if (!conversationId) {
      batch(() => {
        this.draftProjectId.set(projectId);
        this.draftIsolateWorktree.set(Boolean(projectId) && isolate);
      });
      return true;
    }
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      const raw = await client.rpc<unknown>("conversations.bindProject", {
        homeId: home,
        conversationId,
        projectId,
        isolate: Boolean(projectId) && isolate,
      });
      if (client !== this.client) return false;
      this.applyScope(conversationId, raw);
      void this.refreshWorkspace();
      return true;
    } catch (error) {
      if (client === this.client) {
        this.showNotice(`绑定项目失败：${messageOf(error)}`);
      }
      return false;
    }
  }

  async removeWorktree(): Promise<boolean> {
    const conversationId = this.conversationId();
    const client = this.client;
    const home = this.homeId();
    if (!conversationId || !client || !home) return false;
    try {
      const raw = await client.rpc<unknown>("worktrees.remove", {
        homeId: home,
        conversationId,
      });
      if (client !== this.client) return false;
      this.applyScope(conversationId, raw);
      void this.refreshWorkspace();
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(`移除 Worktree 失败：${messageOf(error)}`);
      return false;
    }
  }

  async setPermissionMode(mode: PermissionMode | null): Promise<boolean> {
    const conversationId = this.conversationId();
    if (!conversationId) {
      this.draftPermissionMode.set(mode);
      return true;
    }
    return this.bindAgentScope(conversationId, { permissionMode: mode });
  }

  async setModel(model: string | null): Promise<boolean> {
    const clean = model?.trim() ? model.trim() : null;
    const conversationId = this.conversationId();
    if (!conversationId) {
      this.draftModel.set(clean);
      return true;
    }
    return this.bindAgentScope(conversationId, { model: clean });
  }

  // ------------------------------------------------------------ projects/agents

  async createProject(name: string, path: string): Promise<ProjectInfo | null> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return null;
    try {
      const raw = await client.rpc<unknown>("projects.create", {
        homeId: home,
        name: name.trim(),
        path: path.trim(),
      });
      const project = toProject(raw);
      if (!project) throw new Error("fovead 返回的项目无效");
      this.projects.update((list) => [...list, project]);
      return project;
    } catch (error) {
      this.showNotice(`添加项目失败：${messageOf(error)}`);
      return null;
    }
  }

  async deleteProject(projectId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      await client.rpc<unknown>("projects.delete", { homeId: home, projectId });
      if (client !== this.client) return false;
      this.projects.update((list) => list.filter((project) => project.id !== projectId));
      return true;
    } catch (error) {
      this.showNotice(`删除项目失败：${messageOf(error)}`);
      return false;
    }
  }

  async saveAgent(input: {
    id?: string;
    name: string;
    executable: string;
    args: string[];
    projectId: string | null;
    model: string | null;
    permissionMode: PermissionMode;
  }): Promise<AgentInfo | null> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return null;
    try {
      const params: Record<string, unknown> = {
        homeId: home,
        name: input.name.trim(),
        executable: input.executable.trim(),
        args: input.args,
        projectId: input.projectId,
        model: input.model?.trim() ? input.model.trim() : null,
        permissionMode: input.permissionMode,
      };
      if (input.id) params.agentId = input.id;
      const raw = await client.rpc<unknown>(
        input.id ? "agents.update" : "agents.create",
        params,
      );
      if (client !== this.client) return null;
      const agent = toAgent(raw);
      if (!agent) throw new Error("fovead 返回的 Agent 无效");
      this.agents.update((list) =>
        input.id ? list.map((item) => (item.id === agent.id ? agent : item)) : [...list, agent],
      );
      void this.refreshWorkspace();
      return agent;
    } catch (error) {
      this.showNotice(`保存 Agent 失败：${messageOf(error)}`);
      return null;
    }
  }

  async deleteAgent(agentId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      await client.rpc<unknown>("agents.delete", { homeId: home, agentId });
      if (client !== this.client) return false;
      this.agents.update((list) => list.filter((agent) => agent.id !== agentId));
      if (this.selectedAgentId() === agentId) this.agentSelection.set(null);
      void this.refreshWorkspace();
      return true;
    } catch (error) {
      this.showNotice(`删除 Agent 失败：${messageOf(error)}`);
      return false;
    }
  }

  // ---------------------------------------------------------- conversations

  async selectConversation(conversationId: string): Promise<void> {
    if (conversationId === this.conversationId()) return;
    await this.openConversation(conversationId, { initial: false });
  }

  private async openConversation(
    targetId: string | null,
    options: { initial: boolean; session?: number },
  ): Promise<void> {
    const session = options.session ?? this.session;
    const home = this.homeId();
    const previousKey = this.key();
    if (previousKey) {
      this.markSeen(previousKey);
    }
    this.draftParentId.set(null);
    this.draftContextIds.set([]);
    this.draftProjectId.set(null);
    this.draftIsolateWorktree.set(false);
    this.draftModel.set(null);
    this.draftPermissionMode.set(null);
    this.conversationId.set(targetId);
    this.reentry.set(null);
    this.restoreAgentSelection(home, home && targetId ? conversationKey(home, targetId) : null);
    void this.refreshWorkspace();
    if (!home || !targetId) {
      this.touch();
      return;
    }
    const key = conversationKey(home, targetId);
    const conversation = this.conversations().find((item) => item.id === targetId) ?? null;
    this.prefs.lastConversationByHome[home] = targetId;
    const needsRefresh = !options.initial || !this.messages()[key];
    if (needsRefresh) await this.refreshMessages(home, targetId, session);
    if (session !== this.session || this.key() !== key) return;
    const total = this.messages()[key]?.length ?? 0;
    const seen = this.prefs.seenCounts[key];
    if (seen !== undefined && total > seen) {
      this.reentry.set({ key, seenCount: seen, total, at: this.now() });
    }
    if (conversation?.parentId) void this.loadBranchContext(conversation, session);
    void this.loadMerges(home, targetId, session);
    void this.loadRuns(home, targetId, session);
    void this.attachActiveRuns(home, targetId, session);
    this.touch();
  }

  private markSeen(key: string): void {
    const count = this.messages()[key]?.length ?? 0;
    this.prefs.seenCounts[key] = count;
  }

  clearReentry(): void {
    const current = this.reentry();
    if (!current) return;
    const total = this.messages()[current.key]?.length ?? current.total;
    this.prefs.seenCounts[current.key] = total;
    this.reentry.set(null);
    this.touch();
  }

  private async loadRuns(
    homeId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const raw = await client.rpc<unknown>("runs.list", { homeId, conversationId });
      if (session !== this.session || client !== this.client) return;
      const runs = Array.isArray(raw)
        ? raw.map(toPersistedRun).filter((run): run is PersistedRun => run !== null)
        : [];
      const key = conversationKey(homeId, conversationId);
      this.persistedRuns.update((all) => ({ ...all, [key]: runs }));
    } catch {
      // Older daemons without run history still render message history.
    }
  }

  /** Reattaches to runs still active in the daemon after a window/app reload. */
  private async attachActiveRuns(
    homeId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    let raw: unknown;
    try {
      raw = await client.rpc<unknown>("runs.active", { homeId, conversationId });
    } catch {
      return;
    }
    if (session !== this.session || client !== this.client) return;
    const key = conversationKey(homeId, conversationId);
    if (this.runs()[key]) return;
    const list = Array.isArray(raw) ? raw : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id : null;
      const agentId = typeof record.agentId === "string" ? record.agentId : null;
      const seq =
        typeof record.seq === "number" && Number.isSafeInteger(record.seq) && record.seq >= 0
          ? record.seq
          : null;
      if (!id || !agentId || seq === null) continue;
      const agentName = this.agents().find((agent) => agent.id === agentId)?.name ?? agentId;
      const run: Run = {
        id,
        homeId,
        conversationId,
        agentId,
        agentName,
        userText: "",
        text: typeof record.text === "string" ? record.text : "",
        status: "streaming",
        startedAt: this.now(),
        tools: toToolCalls(record.tools),
        plan: toPlanEntries(record.plan),
        permissions: toPermissionSnapshots(record.permissions),
      };
      this.runs.update((all) => ({ ...all, [key]: run }));
      this.runtime.resumeRun(id, seq);
      break;
    }
  }

  async refreshMessages(
    homeId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(homeId, conversationId);
    const version = (this.refreshVersion[key] ?? 0) + 1;
    this.refreshVersion[key] = version;
    try {
      const raw = await client.rpc<unknown[]>("messages.list", { homeId, conversationId });
      if (session !== this.session || this.refreshVersion[key] !== version) return;
      this.applyMessages(key, raw);
    } catch (error) {
      if (session !== this.session) return;
      this.observeTransport(messageOf(error));
      this.showNotice(`读取消息失败：${messageOf(error)}`);
    }
  }

  private applyMessages(key: string, raw: unknown): void {
    const list = Array.isArray(raw)
      ? raw.map(toMessage).filter((message): message is ChatMessage => message !== null)
      : [];
    const hasActiveRun = Object.values(this.runs()).some(
      (run) => conversationKey(run.homeId, run.conversationId) === key,
    );
    batch(() => {
      this.messages.update((all) => ({ ...all, [key]: list }));
      // The server now shows what the prompts stored; local echoes can go,
      // except while a run is active and may still be replaying.
      if (!hasActiveRun) {
        this.pendingMessages.update((all) => ({ ...all, [key]: [] }));
      }
    });
  }

  /** Creates a blank line or a fork; `null` when the request failed. */
  async createConversation(input: {
    title: string;
    parentId?: string | null;
    messageIds?: string[];
    scope?: {
      agentId: string;
      projectId: string | null;
      isolate: boolean;
      model: string | null;
      permissionMode: PermissionMode | null;
    };
  }): Promise<Conversation | null> {
    const client = this.client;
    const home = this.homeId();
    const title = input.title.trim();
    if (!client || !home) {
      this.showNotice("连接后才能新建分支");
      return null;
    }
    if (!title) {
      this.showNotice("分支需要一个名字");
      return null;
    }
    try {
      const params: Record<string, unknown> = { homeId: home, title };
      if (input.parentId) {
        params.parentId = input.parentId;
        params.messageIds = input.messageIds ?? [];
      }
      const value = await client.rpc<unknown>("conversations.create", params);
      const conversation = toConversation(value);
      if (!conversation) throw new Error("fovead 返回的分支无效");
      this.conversations.update((list) => [...list, conversation]);
      const scope = input.scope ?? {
        agentId: this.selectedAgentId() ?? "",
        projectId: null,
        isolate: false,
        model: null,
        permissionMode: null,
      };
      let bound = true;
      if (scope.agentId) {
        bound = await this.applyNewScope(conversation.id, scope.agentId, {
          projectId: scope.projectId,
          isolate: scope.isolate,
          model: scope.model,
          permissionMode: scope.permissionMode,
        });
      }
      await this.openConversation(conversation.id, { initial: true });
      if (conversation.parentId) this.prefs.seenCounts[conversationKey(home, conversation.id)] = 0;
      this.touch();
      if (!bound) return null;
      return this.conversation() ?? conversation;
    } catch (error) {
      this.showNotice(`新建分支失败：${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Opens a branch draft from the current conversation. With `messageId`, the
   * draft remembers that message as its selected context; the first message
   * sent creates the real child branch with parentId and messageIds. Original
   * conversation, its draft and returned draft each keep their own slot.
   */
  beginBranch(messageId?: string | null): void {
    const parent = this.conversationId();
    const home = this.homeId();
    if (!parent || !home || this.connection() !== "online") return;
    // A row drag calls beginBranch(messageId) and the outer pane's existing
    // right-drag handler may then call beginBranch() for the same release.
    if (this.conversationId() === null && this.draftParentId() === parent) return;
    const inherited = this.selectedAgentId();
    const contextId =
      typeof messageId === "string" &&
      messageId.length > 0 &&
      this.messagesFor(home, parent).some((message) => message.id === messageId)
        ? messageId
        : null;
    const contextIds = contextId ? [contextId] : [];
    const slot = draftSlotKey(home, parent, contextIds);
    const agents = this.agents();
    const chosen =
      inherited && agents.some((agent) => agent.id === inherited)
        ? inherited
        : this.resolveStoredAgent(home, slot);
    batch(() => {
      this.draftParentId.set(parent);
      this.draftContextIds.set(contextIds);
      this.draftProjectId.set(null);
      this.draftIsolateWorktree.set(false);
      this.draftModel.set(null);
      this.draftPermissionMode.set(null);
      this.conversationId.set(null);
      this.agentSelection.set(chosen);
      this.reentry.set(null);
    });
    if (chosen) {
      this.prefs.agentByConversation[slot] = chosen;
      this.touch();
    }
  }

  parentOf(conversationId?: string): Conversation | null {
    const conversation = conversationId
      ? this.conversations().find((item) => item.id === conversationId) ?? null
      : this.conversation();
    if (!conversation?.parentId) return null;
    return this.conversations().find((item) => item.id === conversation.parentId) ?? null;
  }

  isBelow(targetId: string): boolean {
    const current = this.conversationId();
    if (!current) return false;
    return isAncestor(this.conversations(), current, targetId);
  }

  private async loadBranchContext(conversation: Conversation, session: number): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home || !conversation.parentId) return;
    const parent = this.conversations().find((item) => item.id === conversation.parentId) ?? null;
    try {
      const raw = await client.rpc<unknown[]>("messages.list", {
        homeId: home,
        conversationId: conversation.parentId,
      });
      if (session !== this.session) return;
      const parentMessages = Array.isArray(raw)
        ? raw.map(toMessage).filter((message): message is ChatMessage => message !== null)
        : [];
      const { picked, missing } = contextMessages(parentMessages, conversation.contextMessageIds);
      const key = conversationKey(home, conversation.id);
      this.branchContexts.update((all) => ({
        ...all,
        [key]: {
          parentId: conversation.parentId as string,
          parentTitle: parent?.title ?? "来源对话",
          picked,
          missing,
        },
      }));
    } catch {
      // The origin strip is optional evidence; the conversation still works.
    }
  }

  // ------------------------------------------------- attention & directives

  /** Explicit, event-driven refresh of `attention.list`; failures stay quiet and non-fatal. */
  async refreshAttention(homeId?: string | null, session = this.session): Promise<boolean> {
    const client = this.client;
    const home = homeId ?? this.homeId();
    if (!client || !home || session !== this.session) return false;
    const version = ++this.attentionVersion;
    try {
      const raw = await client.rpc<unknown>("attention.list", { homeId: home });
      if (session !== this.session || version !== this.attentionVersion) return false;
      if (this.homeId() !== home) return false;
      const snapshot = toAttention(raw, home);
      if (!snapshot) throw new Error("fovead 返回的 Attention 数据无效");
      batch(() => {
        this.attention.set(snapshot);
        this.attentionError.set(null);
      });
      return true;
    } catch (error) {
      if (session !== this.session || version !== this.attentionVersion) return false;
      if (this.homeId() !== home) return false;
      this.attentionError.set(messageOf(error));
      return false;
    }
  }

  findInstruction(instructionId: string): InstructionView | null {
    return findInstruction(this.attention(), instructionId);
  }

  /** Creates a conditional directive through fovead; authority and acceptance stay server-side. */
  async createInstruction(input: InstructionCreateInput): Promise<InstructionResult> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return { instruction: null, error: "连接后才能创建指令" };
    const title = input.title.trim();
    if (!title) return { instruction: null, error: "指令需要标题" };
    if (input.acceptanceCriteria.length === 0) {
      return { instruction: null, error: "至少需要一条验收标准" };
    }
    const criteria: AcceptanceCriterion[] = [];
    for (const item of input.acceptanceCriteria) {
      const id = item.id.trim();
      const description = item.description.trim();
      if (!id || !description) return { instruction: null, error: "验收标准需要 id 与 description" };
      criteria.push({ id, description });
    }
    if (
      input.maxAttempts !== undefined &&
      (!Number.isInteger(input.maxAttempts) || input.maxAttempts < 1)
    ) {
      return { instruction: null, error: "maxAttempts 必须是 ≥1 的整数" };
    }
    const params: Record<string, unknown> = { homeId: home, title, acceptanceCriteria: criteria };
    const description = input.description?.trim();
    if (description) params.description = description;
    const capability = input.requiredCapability?.trim();
    if (capability) params.requiredCapability = capability;
    if (input.maxAttempts !== undefined) params.maxAttempts = input.maxAttempts;
    const conditionKey = input.conditionKey?.trim();
    if (conditionKey) params.dependencies = [{ kind: "condition", key: conditionKey }];
    try {
      const raw = await client.rpc<unknown>("instructions.create", params);
      const rawInstruction =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>).instruction : null;
      const instruction = toInstruction(rawInstruction, home);
      if (!instruction) throw new Error("fovead 返回的指令无效");
      this.applyInstruction(home, instruction);
      await this.refreshAttention(home);
      return { instruction, error: null };
    } catch (error) {
      return { instruction: null, error: messageOf(error) };
    }
  }

  /** Cancels an active directive only when fovead lists `cancel` as an available action. */
  async cancelInstruction(instructionId: string, reason?: string): Promise<InstructionResult> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return { instruction: null, error: "连接后才能取消指令" };
    const params: Record<string, unknown> = { homeId: home, instructionId };
    const cleanReason = reason?.trim();
    if (cleanReason) params.reason = cleanReason;
    try {
      const raw = await client.rpc<unknown>("instructions.cancel", params);
      const rawInstruction =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>).instruction : null;
      const instruction = toInstruction(rawInstruction, home);
      if (!instruction) throw new Error("fovead 返回的指令无效");
      this.applyInstruction(home, instruction);
      await this.refreshAttention(home);
      return { instruction, error: null };
    } catch (error) {
      return { instruction: null, error: messageOf(error) };
    }
  }

  private applyInstruction(homeId: string, instruction: InstructionView): void {
    const current = this.attention();
    if (!current || current.homeId !== homeId) return;
    this.attention.set(withInstruction(current, instruction));
  }

  // -------------------------------------------------------- branch merges

  latestAssistant(conversationId?: string | null): ChatMessage | null {
    const id = conversationId ?? this.conversationId();
    const home = this.homeId();
    if (!home || !id) return null;
    const messages = this.messagesFor(home, id);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "assistant" && message.text.trim().length > 0) return message;
    }
    return null;
  }

  /** Persisted run snapshots for a conversation (tool/plan history). */
  persistedRunsFor(conversationId?: string | null): PersistedRun[] {
    const key = this.key(null, conversationId);
    return key ? this.persistedRuns()[key] ?? [] : [];
  }

  /** Persisted merges into this conversation (never merges made by other branches). */
  mergesFor(conversationId?: string | null): ConversationMerge[] {
    const id = conversationId ?? this.conversationId();
    const key = this.key(null, id);
    if (!key || !id) return [];
    return (this.merges()[key] ?? []).filter((merge) => merge.targetId === id);
  }

  private async loadMerges(
    homeId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(homeId, conversationId);
    const version = (this.mergeVersion[key] ?? 0) + 1;
    this.mergeVersion[key] = version;
    try {
      const raw = await client.rpc<unknown>("conversations.merges", { homeId, conversationId });
      if (session !== this.session || this.mergeVersion[key] !== version) return;
      const list = toMergeList(raw);
      if (!list) return;
      this.merges.update((all) => ({ ...all, [key]: list }));
    } catch {
      // Merge history is optional; an older fovead may not implement this RPC yet.
    }
  }

  /** Records a branch merge through fovead; failures are returned verbatim, never faked. */
  async mergeConversation(input: {
    sourceId: string;
    targetId: string;
    summary: string;
    messageIds?: string[];
  }): Promise<MergeResult> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return { merge: null, error: "连接后才能合入父分支" };
    const summary = input.summary.trim();
    if (!summary) return { merge: null, error: "写一句合入摘要" };
    try {
      const params: Record<string, unknown> = {
        homeId: home,
        sourceId: input.sourceId,
        targetId: input.targetId,
        summary,
      };
      const ids = (input.messageIds ?? []).filter((id) => typeof id === "string" && id.length > 0);
      if (ids.length > 0) params.messageIds = ids;
      const raw = await client.rpc<unknown>("conversations.merge", params);
      const rawMerge =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>).merge : null;
      const merge = toMerge(rawMerge);
      if (!merge) throw new Error("fovead 返回的 Merge 记录无效");
      const targetKey = conversationKey(home, input.targetId);
      this.merges.update((all) => {
        const existing = all[targetKey] ?? [];
        const next = existing.some((item) => item.id === merge.id) ? existing : [...existing, merge];
        return { ...all, [targetKey]: next };
      });
      void this.loadMerges(home, input.targetId);
      return { merge, error: null };
    } catch (error) {
      return { merge: null, error: messageOf(error) };
    }
  }

  // ------------------------------------------------------------------ events

  private handleRunEvent(event: RunEvent): void {
    const entry = Object.entries(this.runs()).find(([, run]) => run.id === event.id);
    if (!entry) return;
    const [key, run] = entry;
    if (event.type === "delta") {
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        // The agent cannot stream while blocked on a permission request, so
        // any later run update means the answered prompt has been resolved.
        return {
          ...all,
          [key]: {
            ...current,
            text: current.text + event.text,
            permissions: dropAnsweredPermissions(current.permissions),
          },
        };
      });
      return;
    }
    if (event.type === "done") {
      this.finishRun(key, run, null);
      return;
    }
    if (event.type === "error") {
      this.finishRun(key, run, event.message);
      return;
    }
    if (event.type === "tool") {
      const update: ToolCall = {
        callId: event.callId,
        title: event.title,
        ...(event.kind !== undefined ? { kind: event.kind } : {}),
        ...(event.status !== undefined ? { status: event.status } : {}),
        ...(event.details !== undefined ? { details: event.details } : {}),
      };
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        return {
          ...all,
          [key]: {
            ...current,
            tools: mergeToolCall(current.tools, update),
            permissions: dropAnsweredPermissions(current.permissions),
          },
        };
      });
      return;
    }
    if (event.type === "plan") {
      const entries: PlanEntry[] = event.entries.map((entry) => ({
        content: entry.content,
        ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
      }));
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        return {
          ...all,
          [key]: {
            ...current,
            plan: entries,
            permissions: dropAnsweredPermissions(current.permissions),
          },
        };
      });
      return;
    }
    if (event.type === "permission") {
      const incoming = {
        requestId: event.requestId,
        title: event.title,
        ...(event.kind ? { kind: event.kind } : {}),
        ...(event.details ? { details: event.details } : {}),
        ...(event.diffs && event.diffs.length > 0 ? { diffs: event.diffs } : {}),
        ...(event.locations && event.locations.length > 0
          ? { locations: event.locations }
          : {}),
        options: event.options.map((option) => ({
          optionId: option.optionId,
          name: option.name,
          kind: option.kind,
        })),
      };
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        return {
          ...all,
          [key]: {
            ...current,
            permissions: upsertPermissionPrompt(
              dropAnsweredPermissions(current.permissions),
              incoming,
            ),
          },
        };
      });
    }
  }

  private finishRun(key: string, run: Run, error: string | null): void {
    this.runs.update((all) => {
      const next = { ...all };
      delete next[key];
      return next;
    });
    if (error) {
      this.observeTransport(error);
      // fovea-acp answers a cancel with Event::Error { message: "cancelled" }.
      // Any other error while cancelling means the cancel did not settle the run.
      if (run.status === "cancelling" && error === "cancelled") {
        this.addNote(key, "cancelled", "已取消。");
      } else if (run.status === "cancelling") {
        this.addNote(key, "error", `取消未送达：${error}`);
      } else {
        this.addNote(key, "error", error);
      }
    }
    // The refresh clears the local echo once the stored message is visible.
    void this.refreshMessages(run.homeId, run.conversationId);
    void this.loadRuns(run.homeId, run.conversationId);
    // A completed (or failed) turn may change what needs attention.
    void this.refreshAttention(run.homeId);
  }

  private settleRejectedRun(runId: string, message: string): void {
    const entry = Object.entries(this.runs()).find(([, run]) => run.id === runId);
    if (!entry) return;
    const [key, run] = entry;
    this.finishRun(key, run, `运行已中断且无法恢复：${message}`);
  }

  private addNote(key: string, kind: RunNote["kind"], message: string): void {
    const note: RunNote = { id: frameId("note"), kind, message, at: this.now() };
    this.notes.update((all) => ({ ...all, [key]: [...(all[key] ?? []), note] }));
  }

  dismissNotes(conversationId?: string): void {
    const key = this.key(null, conversationId);
    if (!key) return;
    this.notes.update((all) => ({ ...all, [key]: [] }));
  }
  /**
   * Answers the active run's permission request. Stays in a pending state
   * after sending (no success ack exists); a transport/validation error clears
   * it quietly for retry, and cancelling/ending the run removes it entirely.
   */
  decidePermission(requestId: string, optionId: string | null): boolean {
    const key = this.key();
    const run = this.currentRun();
    const client = this.client;
    if (!key || !run || !client || run.status === "cancelling") return false;
    const prompt = run.permissions.find((item) => item.requestId === requestId);
    if (!prompt || prompt.busy) return false;
    if (optionId !== null && !prompt.options.some((option) => option.optionId === optionId)) {
      return false;
    }
    const runId = run.id;
    this.runs.update((all) => {
      const current = all[key];
      if (!current || current.id !== runId) return all;
      return {
        ...all,
        [key]: {
          ...current,
          permissions: current.permissions.map((item) =>
            item.requestId === requestId
              ? { ...item, busy: true, pendingOptionId: optionId, error: null }
              : item,
          ),
        },
      };
    });
    client.decidePermission(requestId, optionId, (message) => {
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== runId) return all;
        return {
          ...all,
          [key]: {
            ...current,
            permissions: current.permissions.map((item) =>
              item.requestId === requestId && item.busy
                ? { ...item, busy: false, pendingOptionId: null, error: message }
                : item,
            ),
          },
        };
      });
    });
    return true;
  }

  // ---------------------------------------------------------------- sending

  async send(text: string): Promise<SendOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return "ignored";
    const home = this.homeId();
    const scratch = this.draftKey();
    if (this.connection() !== "online" || !this.client || !home) {
      const item = stashItem(frameId("stash"), trimmed, "离线");
      this.stash.update((items) => [item, ...items]);
      this.prefs.stash = this.stash();
      if (scratch) this.setDraft(scratch, "");
      this.touch();
      this.showNotice("离线：想法已 Park 到本机，不会自动发送");
      return "stashed";
    }
    const agent = this.agent();
    if (!agent) {
      this.showNotice("请选择 Agent，或先 Park 这条想法");
      return "no-agent";
    }
    const draftScope = {
      projectId: this.draftProjectId(),
      isolate: this.draftIsolateWorktree(),
      model: this.draftModel(),
      permissionMode: this.draftPermissionMode(),
    };
    let conversationId = this.conversationId();
    if (!conversationId) {
      const created = await this.createConversationForText(trimmed, {
        agentId: agent.id,
        ...draftScope,
      });
      if (!created) return "ignored";
      conversationId = created.id;
    }
    const activeKey = conversationKey(home, conversationId);
    if (this.runs()[activeKey]) {
      this.showNotice("当前回复尚未结束；可取消或先 Park 这条想法");
      return "busy";
    }
    // The chosen Agent follows the first message into the new conversation.
    this.agentSelection.set(agent.id);
    this.prefs.agentByConversation[activeKey] = agent.id;
    const effectiveMode = this.effectivePermissionMode();
    const effectiveModel = this.effectiveModel();
    if (scratch) this.setDraft(scratch, "");
    this.setDraft(activeKey, "");
    const runId = frameId("p");
    const baseline = this.messages()[activeKey]?.length ?? 0;
    const run: Run = {
      id: runId,
      homeId: home,
      conversationId,
      agentId: agent.id,
      agentName: agent.name,
      ...(effectiveMode ? { permissionMode: effectiveMode } : {}),
      userText: trimmed,
      text: "",
      status: "streaming",
      startedAt: this.now(),
      tools: [],
      plan: null,
      permissions: [],
    };
    batch(() => {
      this.runs.update((all) => ({ ...all, [activeKey]: run }));
      this.pendingMessages.update((all) => ({
        ...all,
        [activeKey]: [...(all[activeKey] ?? []), { id: runId, text: trimmed, baseline }],
      }));
    });
    const request: PromptRequest = {
      type: "prompt",
      id: runId,
      homeId: home,
      conversationId,
      agentId: agent.id,
      text: trimmed,
      ...(effectiveMode ? { permissionMode: effectiveMode } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
    };
    this.runtime.sendPrompt(request);
    return "prompted";
  }
  private async applyNewScope(
    conversationId: string,
    agentId: string,
    scope: {
      projectId: string | null;
      isolate: boolean;
      model: string | null;
      permissionMode: PermissionMode | null;
    },
  ): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    if (scope.isolate && !scope.projectId) {
      this.showNotice("独立 Worktree 需要先选择项目");
      return false;
    }
    if (scope.projectId || scope.isolate) {
      try {
        const raw = await client.rpc<unknown>("conversations.bindProject", {
          homeId: home,
          conversationId,
          projectId: scope.projectId,
          isolate: Boolean(scope.projectId) && scope.isolate,
        });
        if (client !== this.client) return false;
        this.applyScope(conversationId, raw);
      } catch (error) {
        if (client === this.client) this.showNotice(`绑定项目失败：${messageOf(error)}`);
        return false;
      }
    }
    const params: Record<string, unknown> = { homeId: home, conversationId, agentId };
    if (scope.model) params.model = scope.model;
    if (scope.permissionMode) params.permissionMode = scope.permissionMode;
    try {
      const raw = await client.rpc<unknown>("conversations.bindAgent", params);
      if (client !== this.client) return false;
      this.applyScope(conversationId, raw);
    } catch (error) {
      if (client === this.client) this.showNotice(`绑定 Agent 失败：${messageOf(error)}`);
      return false;
    }
    return true;
  }

  private async createConversationForText(
    text: string,
    scope: {
      agentId: string;
      projectId: string | null;
      isolate: boolean;
      model: string | null;
      permissionMode: PermissionMode | null;
    },
  ): Promise<Conversation | null> {
    const parentId = this.draftParentId();
    return this.createConversation({
      title: titleFromText(text),
      parentId,
      messageIds: parentId ? this.draftContextIds().slice() : [],
      scope,
    });
  }
  cancelRun(): void {
    const run = this.currentRun();
    if (!run || !this.client || run.status === "cancelling") return;
    this.runs.update((all) => {
      const current = all[this.key() ?? ""];
      if (!current) return all;
      return { ...all, [this.key() ?? ""]: { ...current, status: "cancelling" } };
    });
    this.client.cancel(run.id);
  }

  // ------------------------------------------------------------------ prefs

  private snoozeKey(conversationId?: string | null): string | null {
    const home = this.homeId();
    const id = conversationId ?? this.conversationId();
    return home && id ? conversationKey(home, id) : null;
  }

  isSnoozed(conversationId?: string | null): boolean {
    const key = this.snoozeKey(conversationId);
    return key ? this.snoozed().includes(key) : false;
  }

  setSnoozed(conversationId: string, snoozed: boolean): void {
    const key = this.snoozeKey(conversationId);
    if (!key) return;
    this.snoozed.update((keys) => {
      const next = new Set(keys);
      if (snoozed) next.add(key);
      else next.delete(key);
      return Array.from(next);
    });
    this.prefs.snoozed = this.snoozed().slice();
    this.touch();
  }

  /** Routing fields shared by workspace, git, and terminal RPCs. */
  private workspaceTarget(agentId: string): Record<string, unknown> {
    const home = this.homeId();
    const conversationId = this.conversationId();
    const projectId = conversationId ? null : this.effectiveProject()?.id ?? null;
    return {
      homeId: home,
      agentId,
      ...(conversationId ? { conversationId } : projectId ? { projectId } : {}),
    };
  }

  private clearWorkspace(): void {
    batch(() => {
      this.workspace.set(null);
      this.workspaceFile.set(null);
      this.gitStatus.set(null);
      this.gitDiff.set(null);
      this.workspaceError.set(null);
    });
  }

  /** Loads the selected agent's workspace listing and read-only git status. */
  async refreshWorkspace(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    const version = ++this.workspaceVersion;
    if (!client || !home || !agent) {
      this.clearWorkspace();
      return;
    }
    try {
      const target = this.workspaceTarget(agent.id);
      const [rawListing, rawStatus] = await Promise.all([
        client.rpc<unknown>("workspace.files", { ...target, path: "" }),
        client.rpc<unknown>("git.status", target),
      ]);
      if (version !== this.workspaceVersion || client !== this.client) return;
      const listing = toWorkspaceListing(rawListing);
      const status = toGitStatus(rawStatus);
      if (!listing || !status) throw new Error("workspace response invalid");
      batch(() => {
        this.workspace.set(listing);
        this.workspaceFile.set(null);
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (version === this.workspaceVersion && client === this.client) {
        this.clearWorkspace();
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  async loadWorkspaceDir(path: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    const version = ++this.workspaceVersion;
    try {
      const raw = await client.rpc<unknown>("workspace.files", {
        ...this.workspaceTarget(agent.id),
        path,
      });
      if (version !== this.workspaceVersion || client !== this.client) return;
      const listing = toWorkspaceListing(raw);
      if (!listing) throw new Error("workspace response invalid");
      batch(() => {
        this.workspace.set(listing);
        this.workspaceFile.set(null);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (version === this.workspaceVersion && client === this.client) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  async openWorkspaceFile(path: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    const version = ++this.workspaceVersion;
    try {
      const raw = await client.rpc<unknown>("workspace.read", {
        ...this.workspaceTarget(agent.id),
        path,
      });
      if (version !== this.workspaceVersion || client !== this.client) return;
      const file = toWorkspaceFile(raw);
      if (!file) throw new Error("file response invalid");
      this.workspaceFile.set(file);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.workspaceVersion && client === this.client) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  /** Saves the open text file atomically; rejects if it changed on disk. */
  async saveWorkspaceFile(text: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    const file = this.workspaceFile();
    if (!client || !home || !agent || !file) return false;
    if (!file.revision) {
      this.workspaceError.set("当前文件不可编辑");
      return false;
    }
    try {
      const raw = await client.rpc<unknown>("workspace.write", {
        ...this.workspaceTarget(agent.id),
        path: file.path,
        text,
        baseRevision: file.revision,
      });
      if (client !== this.client) return false;
      const saved = toWorkspaceFile(raw);
      if (!saved) throw new Error("file response invalid");
      this.workspaceFile.set(saved);
      this.workspaceError.set(null);
      void this.refreshGit();
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  private async refreshGit(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.status", this.workspaceTarget(agent.id));
      if (client !== this.client || this.agent()?.id !== agent.id) return;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
      });
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
    }
  }

  async loadGitDiff(path?: string | null): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    const version = ++this.workspaceVersion;
    try {
      const params: Record<string, unknown> = { ...this.workspaceTarget(agent.id) };
      if (path) params.path = path;
      const raw = await client.rpc<unknown>("git.diff", params);
      if (version !== this.workspaceVersion || client !== this.client) return;
      const diff = toGitDiff(raw);
      if (!diff) throw new Error("diff response invalid");
      this.gitDiff.set(diff);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.workspaceVersion && client === this.client) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  // ------------------------------------------------------------------ terminal

  terminalsFor(homeId: string, agentId: string): TerminalSession[] {
    return Object.values(this.terminals()).filter(
      (terminal) => terminal.homeId === homeId && terminal.agentId === agentId,
    );
  }

  /** Reattaches live PTYs from the daemon after an automatic reconnect. */
  private async reattachTerminals(): Promise<void> {
    const client = this.client;
    if (!client) return;
    const pending = Object.values(this.terminals()).filter(
      (terminal) => terminal.status === "reconnecting",
    );
    await Promise.all(
      pending.map(async (terminal) => {
        try {
          const raw = await client.rpc<unknown>("terminal.attach", {
            homeId: terminal.homeId,
            agentId: terminal.agentId,
            id: terminal.id,
          });
          if (client !== this.client) return;
          const record =
            raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
          const data = record && typeof record.data === "string" ? record.data : null;
          const start =
            record && typeof record.start === "number" && Number.isSafeInteger(record.start)
              ? record.start
              : null;
          if (data === null || start === null) throw new Error("terminal attach response invalid");
          this.updateTerminal(terminal.id, (current) => ({
            ...current,
            output: data,
            outputStart: start,
            status: "running",
            error: null,
          }));
          void this.flushTerminalInput(terminal.id);
        } catch (error) {
          if (client !== this.client) return;
          this.terminalQueues.delete(terminal.id);
          this.updateTerminal(terminal.id, (current) => ({
            ...current,
            status: "error",
            error: `终端已结束或无法重连：${messageOf(error)}`,
          }));
        }
      }),
    );
  }

  selectTerminal(id: string): void {
    if (this.terminals()[id]) this.activeTerminal.set(id);
  }

  /** Starts a shell in the selected agent's workspace and returns its id. */
  async startTerminal(homeId: string, agentId: string): Promise<string | null> {
    const client = this.client;
    if (!client) return null;
    const id = frameId("term");
    const session: TerminalSession = {
      id,
      homeId,
      agentId,
      output: "",
      outputStart: 0,
      status: "starting",
      exitCode: null,
      error: null,
    };
    batch(() => {
      this.terminals.update((all) => ({ ...all, [id]: session }));
      this.activeTerminal.set(id);
    });
    try {
      await client.rpc("terminal.start", {
        ...this.workspaceTarget(agentId),
        homeId,
        agentId,
        terminalId: id,
        cols: 80,
        rows: 24,
      });
      if (client !== this.client) return id;
      this.updateTerminal(id, (terminal) =>
        terminal.status === "starting" ? { ...terminal, status: "running" } : terminal,
      );
      if (this.terminals()[id]?.status === "running") void this.flushTerminalInput(id);
    } catch (error) {
      this.updateTerminal(id, (terminal) => ({
        ...terminal,
        status: "error",
        error: messageOf(error),
      }));
    }
    return id;
  }

  terminalInput(id: string, data: string): void {
    const terminal = this.terminals()[id];
    if (
      !terminal ||
      !this.client ||
      terminal.status === "exited" ||
      terminal.status === "error"
    ) {
      return;
    }
    const queue = this.terminalQueues.get(id) ?? { pending: "", busy: false };
    queue.pending += data;
    this.terminalQueues.set(id, queue);
    void this.flushTerminalInput(id);
  }

  /** Sends terminal input FIFO: one write RPC in flight, later keys coalesced. */
  private async flushTerminalInput(id: string): Promise<void> {
    const queue = this.terminalQueues.get(id);
    const client = this.client;
    const terminal = this.terminals()[id];
    if (!queue || queue.busy || !client || !terminal) return;
    if (terminal.status !== "running") return;
    if (queue.pending.length === 0) {
      this.terminalQueues.delete(id);
      return;
    }
    let end = Math.min(16_384, queue.pending.length);
    // Never split a surrogate pair between two RPC chunks.
    if (end < queue.pending.length && end > 0) {
      const code = queue.pending.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const chunk = queue.pending.slice(0, end);
    queue.pending = queue.pending.slice(end);
    queue.busy = true;
    try {
      await client.rpc("terminal.write", {
        homeId: terminal.homeId,
        agentId: terminal.agentId,
        id,
        data: chunk,
      });
    } catch (error) {
      queue.busy = false;
      queue.pending = "";
      this.terminalQueues.delete(id);
      this.updateTerminal(id, (current) => ({ ...current, error: messageOf(error) }));
      return;
    }
    queue.busy = false;
    if (this.terminalQueues.get(id) === queue) {
      if (queue.pending.length > 0 && this.client === client) {
        void this.flushTerminalInput(id);
      } else if (queue.pending.length === 0) {
        this.terminalQueues.delete(id);
      }
    }
  }

  resizeTerminal(id: string, cols: number, rows: number): void {
    const client = this.client;
    const terminal = this.terminals()[id];
    if (!client || !terminal || cols < 1 || rows < 1 || cols > 500 || rows > 500) return;
    void client
      .rpc("terminal.resize", {
        homeId: terminal.homeId,
        agentId: terminal.agentId,
        id,
        cols,
        rows,
      })
      .catch((error: unknown) => {
        this.updateTerminal(id, (current) => ({ ...current, error: messageOf(error) }));
      });
  }

  closeTerminal(id: string): void {
    const terminal = this.terminals()[id];
    if (!terminal) return;
    this.terminalQueues.delete(id);
    batch(() => {
      this.terminals.update((all) => {
        const next = { ...all };
        delete next[id];
        return next;
      });
      if (this.activeTerminal() === id) this.activeTerminal.set(null);
    });
    const client = this.client;
    if (!client) return;
    // The shell may already have exited on the daemon; closing locally is final.
    void client
      .rpc("terminal.close", {
        homeId: terminal.homeId,
        agentId: terminal.agentId,
        id,
      })
      .catch(() => {});
  }

  private updateTerminal(
    id: string,
    update: (terminal: TerminalSession) => TerminalSession,
  ): void {
    const current = this.terminals()[id];
    if (!current) return;
    const next = update(current);
    if (next === current) return;
    this.terminals.update((all) => ({ ...all, [id]: next }));
  }

  private handleTerminalEvent(event: TerminalEvent | TerminalExitEvent): void {
    if (event.type === "terminal") {
      this.updateTerminal(event.id, (terminal) => {
        let output = terminal.output + event.data;
        let outputStart = terminal.outputStart;
        if (output.length > MAX_TERMINAL_OUTPUT) {
          output = output.slice(TERMINAL_TRIM_CHARS);
          outputStart += TERMINAL_TRIM_CHARS;
        }
        return { ...terminal, output, outputStart };
      });
      return;
    }
    this.updateTerminal(event.id, (terminal) => ({
      ...terminal,
      status: event.error ? "error" : "exited",
      exitCode: event.exitCode,
      error: event.error ?? terminal.error,
    }));
  }

  setDraft(key: string, text: string): void {
    this.drafts.update((all) => ({ ...all, [key]: text }));
    if (text) this.prefs.drafts[key] = text;
    else delete this.prefs.drafts[key];
    this.touch();
  }

  saveReadingPosition(key: string, position: ReadingPosition): void {
    this.prefs.readingPositions[key] = position;
    this.touch();
  }

  setStyle(scheme: Scheme, value: string): void {
    const selection = selectedStyles({ ...this.styles(), [scheme]: value });
    this.styles.set(selection);
    this.prefs.styles = selection;
    this.touch();
  }

  setTheme(mode: ThemeMode): void {
    this.theme.set(mode);
    this.prefs.theme = mode;
    this.touch();
  }

  addStash(text: string, source: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.stash.update((items) => [stashItem(frameId("stash"), clean, source), ...items]);
    this.prefs.stash = this.stash();
    this.touch();
    this.showNotice("已 Park 到本机");
  }
  /** Parks the current composer draft, if any; returns whether text was parked. */
  parkDraft(source = "输入框"): boolean {
    const text = this.draft();
    const key = this.draftKey();
    if (!key || !text.trim()) return false;
    this.addStash(text, source);
    this.setDraft(key, "");
    return true;
  }

  removeStash(id: string): void {
    this.stash.update((items) => items.filter((item) => item.id !== id));
    this.prefs.stash = this.stash();
    this.touch();
  }

  useStash(id: string): void {
    const item = this.stash().find((entry) => entry.id === id);
    if (!item) return;
    const key = this.key();
    if (key) this.setDraft(key, this.drafts()[key] ? `${this.drafts()[key]}\n${item.text}` : item.text);
    this.removeStash(id);
  }

  /** A bridge-local "offline: …" means the socket is gone; reconnect owns it. */
  private observeTransport(message: string): void {
    if (!message.startsWith("offline:")) return;
    if (this.runtime.reportOffline(message)) return;
    this.connection.set("offline");
    this.connectionError.set(message);
  }

  showNotice(message: string): void {
    const token = ++this.noticeToken;
    this.notice.set(message);
    setTimeout(() => {
      if (this.noticeToken === token) this.notice.set(null);
    }, 4200);
  }

  dismissNotice(): void {
    this.noticeToken += 1;
    this.notice.set(null);
  }

  /** Preferences as they are now (for flushing in tests or on close). */
  snapshotPrefs(): UiPrefs {
    return this.prefs;
  }

  private touch(): void {
    (this.options.persist ?? savePrefs)(this.prefs);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function parseHomes(raw: unknown): HomeInfo[] {
  return Array.isArray(raw)
    ? raw.map(toHome).filter((home): home is HomeInfo => home !== null)
    : [];
}

function parseAgents(raw: unknown, homeId: string): AgentInfo[] {
  return Array.isArray(raw)
    ? raw
        .map(toAgent)
        .filter((agent): agent is AgentInfo => agent !== null)
        .filter((agent) => !agent.homeId || agent.homeId === homeId)
    : [];
}

function parseProjects(raw: unknown): ProjectInfo[] {
  return Array.isArray(raw)
    ? raw.map(toProject).filter((project): project is ProjectInfo => project !== null)
    : [];
}

function parseConversations(raw: unknown): Conversation[] {
  return Array.isArray(raw)
    ? raw
        .map(toConversation)
        .filter((conversation): conversation is Conversation => conversation !== null)
    : [];
}

function dropAnsweredPermissions(prompts: PermissionPrompt[]): PermissionPrompt[] {
  return prompts.some((prompt) => prompt.busy)
    ? prompts.filter((prompt) => !prompt.busy)
    : prompts;
}
function draftSlotKey(
  homeId: string,
  parentId: string,
  contextIds: readonly string[],
): string {
  if (contextIds.length === 0) return `${homeId}:~draft:${parentId}`;
  return `${homeId}:~draft:${parentId}:${contextIds.map((id) => encodeURIComponent(id)).join(",")}`;
}
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function titleOfRun(run: Run): string {
  const line = run.userText.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 24 ? `${line.slice(0, 23)}…` : line || run.agentName;
}
