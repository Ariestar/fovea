import { chatWidths, selectedStyles, type ChatWidth, type Scheme } from "./theme";
import { Notifications, batch, signal } from "nsh";
import { currentWindow, isAvailable as hasDesktop } from "nsh/desktop";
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
  toGitBranches,
  toGitCommitDiff,
  toGitDiff,
  toGitLog,
  toGitStatus,
  toHome,
  toInstruction,
  toMerge,
  toMergeList,
  toMessage,
  toMessageSearchHits,
  toPermissionSnapshots,
  toPersistedRun,
  toPlanEntries,
  toProject,
  toScopeFields,
  toToolCalls,
  toWorkspaceFile,
  toWorkspaceIndex,
  toWorkspaceListing,
  toWorkspaceSearch,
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
  GitBranch,
  GitCommit,
  GitCommitDiff,
  GitDiff,
  GitStatus,
  HomeInfo,
  InstructionView,
  MessageSearchHit,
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
  WorkspaceEntry,
  WorkspaceFile,
  WorkspaceIndex,
  WorkspaceListing,
  WorkspaceSearch,
} from "./model";
import type { AgentCapabilityCache, ThemeMode, UiPrefs } from "./persistence";
import { savePrefs, stashItem } from "./persistence";
import { agentTuiCommand } from "./agent-tui";
import { t } from "nsh/i18n";
import { WorkspaceDocumentState } from "./store/workspace-document";
import { NotificationPolicy } from "./store/notification-policy";
import {
  parseHomes,
  parseAgents,
  parseProjects,
  parseConversations,
  dropAnsweredPermissions,
  draftSlotKey,
  parseDetectedAgents,
  toAgentProbe,
  messageOf,
  titleOfRun,
} from "./store/parse";
import { MAX_TERMINAL_OUTPUT, TERMINAL_TRIM_CHARS } from "./store/types";
import type {
  SendOutcome,
  QueuedPrompt,
  BranchContext,
  ReentryState,
  InstructionCreateInput,
  InstructionResult,
  MergeResult,
  TerminalStatus,
  TerminalSession,
  AgentCommand,
  ProjectProbe,
  DetectedAgent,
  AgentProbe,
  AgentConfigOption,
  AgentModeOption,
  AgentModelConfig,
  StoreOptions,
} from "./store/types";

export * from "./store/types";
export class FoveaStore {
  readonly connection = signal<ConnectionState>("offline");
  readonly connectionError = signal<string | null>(null);
  readonly localDaemon = signal<{
    state: "idle" | "starting" | "online" | "failed";
    detail: string | null;
  }>({ state: "idle", detail: null });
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
  /** Local follow-ups waiting for the active run's reply to finish. */
  readonly queued = signal<Record<string, QueuedPrompt[]>>({});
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
  readonly workspaceTreeVersion = signal(0);
  readonly workspaceIndex = signal<WorkspaceIndex | null>(null);
  private workspaceDirs = new Map<string, WorkspaceEntry[]>();
  private workspaceOwner = "";
  private workspaceStamp = "";
  private dismissedAgents = new Set<string>();
  private workspacePolling = false;
  private notificationPolicy = new NotificationPolicy();
  readonly workspaceSearch = signal<WorkspaceSearch | null>(null);
  readonly workspaceSearching = signal(false);
  /** Conversation message content matches for the sidebar search query. */
  readonly messageSearch = signal<MessageSearchHit[]>([]);
  /** Message the transcript should reveal after a content-search jump. */
  readonly focusedMessageId = signal<string | null>(null);
  /** Last transcript message that received keyboard focus. */
  readonly lastFocusedMessageId = signal<string | null>(null);
  readonly messageSearching = signal(false);
  readonly workspaceFile = signal<WorkspaceFile | null>(null);
  readonly workspaceDocument = new WorkspaceDocumentState();
  get workspaceEditing() { return this.workspaceDocument.editing; }
  get workspaceDraft() { return this.workspaceDocument.draft; }
  get workspaceTabs() { return this.workspaceDocument.tabs; }
  get workspaceConflict() { return this.workspaceDocument.conflict; }
  readonly workspaceRevealLine = signal<number | null>(null);
  readonly gitStatus = signal<GitStatus | null>(null);
  readonly gitDiff = signal<GitDiff | null>(null);
  readonly gitLog = signal<GitCommit[]>([]);
  readonly gitBranches = signal<GitBranch[]>([]);
  readonly gitCommitDiff = signal<GitCommitDiff | null>(null);
  readonly workspaceError = signal<string | null>(null);
  readonly persistedRuns = signal<Record<string, PersistedRun[]>>({});
  readonly draftProjectId = signal<string | null>(null);
  readonly draftIsolateWorktree = signal(false);
  readonly draftModel = signal<string | null>(null);
  readonly draftPermissionMode = signal<PermissionMode | null>(null);
  readonly terminals = signal<Record<string, TerminalSession>>({});
  readonly activeTerminal = signal<string | null>(null);
  /** Active tab of the right panel (Context / Files / Git / Terminal). */
  readonly rightTab = signal<"files" | "git" | "terminal">("files");
  /** Agent-reported model selectors learned from live ACP sessions. */
  readonly agentModelConfigs = signal<Record<string, AgentModelConfig>>({});
  /** Slash commands advertised by the active agent's ACP session. */
  readonly agentCommands = signal<Record<string, AgentCommand[]>>({});
  /** Per-conversation non-model Agent session config selections. */
  readonly agentConfig = signal<Record<string, Record<string, string>>>({});
  /** Per-conversation ACP session mode selections. */
  readonly agentMode = signal<Record<string, string>>({});
  /** Saved "look here first" notes per conversation key. */
  readonly returnNotes = signal<Record<string, string>>({});
  /** Last explicit executable probe result per Agent. */
  readonly agentProbes = signal<Record<string, AgentProbe>>({});
  /** Last explicit directory probe result per Project. */
  readonly projectProbes = signal<Record<string, ProjectProbe>>({});
  /** Known ACP adapters detected on PATH for quick onboarding. */
  readonly detectedAgents = signal<DetectedAgent[]>([]);
  readonly detectingAgents = signal(false);
  private readonly agentSelection = signal<string | null>(null);
  readonly styles = signal(selectedStyles());
  readonly theme = signal<ThemeMode>("system");
  readonly chatWidth = signal<ChatWidth>("comfortable");
  readonly showMachineActivity = signal(true);
  readonly showComposerContext = signal(true);
  readonly notificationsEnabled = signal(false);
  readonly readingPositionCount = signal(0);
  readonly sidebarWidth = signal(236);
  readonly rightWidth = signal(340);
  readonly workspaceTreeHeight = signal(240);
  readonly gitDiffLayout = signal<"unified" | "split">("unified");
  readonly gitIgnoreWhitespace = signal(false);
  readonly notice = signal<string | null>(null);

  private readonly options: StoreOptions;
  private readonly runtime: ConnectionRuntime;
  private prefs: UiPrefs;
  private homeVersion = 0;
  private refreshVersion: Record<string, number> = {};
  private mergeVersion: Record<string, number> = {};
  private attentionVersion = 0;
  private workspaceVersion = 0;
  private workspaceSearchVersion = 0;
  private messageSearchVersion = 0;
  private noticeToken = 0;
  private readonly terminalQueues = new Map<string, { pending: string; busy: boolean }>();

  constructor(options: StoreOptions) {
    this.options = options;
    this.prefs = options.prefs;
    this.dismissedAgents = new Set(options.prefs.dismissedAgents ?? []);
    this.endpoint.set(options.prefs.url);
    this.theme.set(options.prefs.theme);
    this.styles.set(options.prefs.styles);
    this.chatWidth.set(options.prefs.chatWidth);
    this.showMachineActivity.set(options.prefs.showMachineActivity);
    this.showComposerContext.set(options.prefs.showComposerContext);
    this.notificationsEnabled.set(options.prefs.notificationsEnabled);
    this.agentConfig.set(options.prefs.agentConfigByConversation);
    this.agentMode.set(options.prefs.agentModeByConversation);
    this.returnNotes.set(options.prefs.returnNotes);
    const cachedConfigs: Record<string, AgentModelConfig> = {};
    const cachedCommands: Record<string, AgentCommand[]> = {};
    for (const [key, cache] of Object.entries(options.prefs.agentCapabilities ?? {})) {
      if (
        cache.current !== null ||
        cache.mode !== null ||
        cache.models.length > 0 ||
        cache.options.length > 0 ||
        cache.modes.length > 0
      ) {
        cachedConfigs[key] = {
          current: cache.current,
          models: cache.models,
          options: cache.options,
          mode: cache.mode,
          modes: cache.modes,
        };
      }
      if (cache.commands.length > 0) cachedCommands[key] = cache.commands;
    }
    this.agentModelConfigs.set(cachedConfigs);
    this.agentCommands.set(cachedCommands);
    this.readingPositionCount.set(Object.keys(options.prefs.readingPositions).length);
    this.sidebarWidth.set(options.prefs.sidebarWidth);
    this.rightWidth.set(options.prefs.rightWidth);
    this.workspaceTreeHeight.set(options.prefs.workspaceTreeHeight ?? 240);
    this.gitDiffLayout.set(options.prefs.gitDiffLayout ?? "unified");
    this.gitIgnoreWhitespace.set(options.prefs.gitIgnoreWhitespace === true);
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

  /** Every permission request awaiting a human across all open conversations. */
  pendingPermissions(): Array<{
    conversationId: string;
    conversationTitle: string;
    requestId: string;
    title: string;
  }> {
    const pending: Array<{
      conversationId: string;
      conversationTitle: string;
      requestId: string;
      title: string;
    }> = [];
    for (const run of Object.values(this.runs())) {
      for (const prompt of run.permissions) {
        pending.push({
          conversationId: run.conversationId,
          conversationTitle:
            this.conversations().find((item) => item.id === run.conversationId)?.title ??
            t("dialog.branch.untitled"),
          requestId: prompt.requestId,
          title: prompt.title,
        });
      }
    }
    return pending;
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
  /** Slash commands advertised by the active agent, if any. */
  commandsForAgent(agentId?: string | null): AgentCommand[] {
    const home = this.homeId();
    const id = agentId ?? this.agent()?.id;
    return home && id ? this.agentCommands()[`${home}::${id}`] ?? [] : [];
  }

  /** Non-model select config options advertised by the active agent. */
  configOptionsForAgent(agentId?: string | null): AgentConfigOption[] {
    return this.agentModelConfig(agentId)?.options ?? [];
  }

  /** Saved non-model config selections for the open conversation or draft. */
  agentConfigOverrides(): Record<string, string> {
    const key = this.key() ?? this.draftKey();
    return key ? this.agentConfig()[key] ?? {} : {};
  }

  /** Reentry note for the open conversation, if the user left one. */
  returnNote(): string | null {
    const key = this.key();
    return key ? this.returnNotes()[key] ?? null : null;
  }

  /** Stores or clears the open conversation's reentry note. */
  setReturnNote(text: string): void {
    const key = this.key();
    if (!key) return;
    const clean = text.trim().slice(0, 500);
    this.returnNotes.update((all) => {
      const next = { ...all };
      if (clean) next[key] = clean;
      else delete next[key];
      return next;
    });
    this.prefs.returnNotes = this.returnNotes();
    this.touch();
  }

  clearReturnNote(): void {
    this.setReturnNote("");
  }

  setSidebarWidth(width: number): void {
    const next = Math.min(340, Math.max(200, Math.round(width)));
    this.sidebarWidth.set(next);
    this.prefs.sidebarWidth = next;
    this.touch();
  }

  setRightWidth(width: number): void {
    const next = Math.min(560, Math.max(300, Math.round(width)));
    this.rightWidth.set(next);
    this.prefs.rightWidth = next;
    this.touch();
  }

  clearReturnNotes(): void {
    this.returnNotes.set({});
    this.prefs.returnNotes = {};
    this.touch();
  }

  /** ACP session modes advertised by the active agent. */
  agentModesForAgent(agentId?: string | null): AgentModeOption[] {
    return this.agentModelConfig(agentId)?.modes ?? [];
  }

  /** Saved mode override for the open conversation or draft. */
  agentModeOverride(): string | null {
    const key = this.key() ?? this.draftKey();
    return key ? this.agentMode()[key] ?? null : null;
  }

  /** Effective ACP session mode: saved override or agent-reported current. */
  agentModeValue(agentId?: string | null): string | null {
    const config = this.agentModelConfig(agentId);
    const modes = config?.modes ?? [];
    if (modes.length === 0) return null;
    const override = this.agentModeOverride();
    if (override && modes.some((mode) => mode.id === override)) return override;
    if (config?.mode && modes.some((mode) => mode.id === config.mode)) return config.mode;
    return modes[0]?.id ?? null;
  }

  /** Stores or clears the per-conversation ACP session mode selection. */
  setAgentMode(modeId: string | null): void {
    const key = this.key() ?? this.draftKey();
    if (!key) return;
    this.agentMode.update((all) => {
      const next = { ...all };
      if (modeId === null || modeId === "") delete next[key];
      else next[key] = modeId;
      return next;
    });
    this.prefs.agentModeByConversation = this.agentMode();
    this.touch();
  }

  /** Effective value of one advertised config option: override or agent current. */
  agentConfigValue(option: AgentConfigOption): string {
    const override = this.agentConfigOverrides()[option.id];
    if (override && option.values.some((choice) => choice.value === override)) return override;
    if (option.current && option.values.some((choice) => choice.value === option.current)) {
      return option.current;
    }
    return option.values[0]?.value ?? "";
  }

  /** Stores or clears a per-conversation non-model config selection. */
  setAgentConfig(id: string, value: string | null): void {
    const key = this.key() ?? this.draftKey();
    if (!key || !id) return;
    this.agentConfig.update((all) => {
      const current = { ...(all[key] ?? {}) };
      if (value === null || value === "") delete current[id];
      else current[id] = value;
      const next = { ...all };
      if (Object.keys(current).length > 0) next[key] = current;
      else delete next[key];
      return next;
    });
    this.prefs.agentConfigByConversation = this.agentConfig();
    this.touch();
  }

  private promptConfigValues(
    agentId: string,
    key: string | null,
    fallback?: Record<string, string>,
  ): { id: string; value: string }[] {
    const options = this.configOptionsForAgent(agentId);
    if (options.length === 0) return [];
    const selected = (key ? this.agentConfig()[key] : undefined) ?? fallback ?? {};
    const values: { id: string; value: string }[] = [];
    for (const option of options) {
      const value = selected[option.id];
      if (value && option.values.some((choice) => choice.value === value)) {
        values.push({ id: option.id, value });
      }
    }
    return values;
  }

  /** Model selector advertised by the active agent's latest ACP session, if any. */
  agentModelConfig(agentId?: string | null): AgentModelConfig | null {
    const home = this.homeId();
    const id = agentId ?? this.agent()?.id;
    return home && id ? this.agentModelConfigs()[`${home}::${id}`] ?? null : null;
  }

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
      this.failConnection(t("store.addressRequired"));
      return false;
    }
    if (!cleanToken) {
      this.failConnection(t("store.tokenRequired"));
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
    this.localDaemon.set({ state: "idle", detail: null });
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
          message: t("store.disconnectRunUnknown", { title: titleOfRun(run) }),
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
    if (homes.length === 0) throw new Error(t("store.noHome"));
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
    if (homes.length === 0) throw new Error(t("store.noHome"));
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
    void this.autoProvisionAgents(client, homeId, session);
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
      this.showNotice(t("store.failed.switchHome", { message: messageOf(error) }));
    }
  }

  private async loadHome(homeId: string, session: number): Promise<void> {
    const client = this.client;
    if (!client) throw new Error(t("store.notConnected"));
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
    if (session !== this.session || version !== this.homeVersion) return;
    await this.autoProvisionAgents(client, homeId, session);
    if (session !== this.session || version !== this.homeVersion) return;
    this.touch();
  }

  async createHome(name: string): Promise<HomeInfo | null> {
    const client = this.client;
    const clean = name.trim();
    if (!client || !clean) return null;
    try {
      const value = await client.rpc<unknown>("homes.create", { name: clean });
      const home = toHome(value);
      if (!home) throw new Error(t("store.invalidHome"));
      const homes = await client.rpc<unknown[]>("homes.list");
      const list = Array.isArray(homes)
        ? homes.map(toHome).filter((item): item is HomeInfo => item !== null)
        : this.homes();
      this.homes.set(list);
      await this.loadHome(home.id, this.session);
      return home;
    } catch (error) {
      this.showNotice(t("store.failed.createHome", { message: messageOf(error) }));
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
      if (client === this.client) this.showNotice(t("store.failed.updateRunSettings", { message: messageOf(error) }));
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
        this.showNotice(t("store.failed.bindProject", { message: messageOf(error) }));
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
      if (client === this.client) this.showNotice(t("store.failed.removeWorktree", { message: messageOf(error) }));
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
      if (!project) throw new Error(t("store.invalidProject"));
      this.projects.update((list) => [...list, project]);
      return project;
    } catch (error) {
      this.showNotice(t("store.failed.addProject", { message: messageOf(error) }));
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
      this.projectProbes.update((all) => {
        if (!(projectId in all)) return all;
        const next = { ...all };
        delete next[projectId];
        return next;
      });
      return true;
    } catch (error) {
      this.showNotice(t("store.failed.deleteProject", { message: messageOf(error) }));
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
      if (!agent) throw new Error(t("store.invalidAgent"));
      this.agents.update((list) =>
        input.id ? list.map((item) => (item.id === agent.id ? agent : item)) : [...list, agent],
      );
      this.agentProbes.update((all) => {
        if (!(agent.id in all)) return all;
        const next = { ...all };
        delete next[agent.id];
        return next;
      });
      const configKey = `${home}::${agent.id}`;
      this.agentModelConfigs.update((all) => {
        if (!(configKey in all)) return all;
        const next = { ...all };
        delete next[configKey];
        return next;
      });
      this.agentCommands.update((all) => {
        if (!(configKey in all)) return all;
        const next = { ...all };
        delete next[configKey];
        return next;
      });
      this.persistCapabilities();
      void this.refreshWorkspace();
      return agent;
    } catch (error) {
      this.showNotice(t("store.failed.saveAgent", { message: messageOf(error) }));
      return null;
    }
  }

  async deleteAgent(agentId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      const removed = this.agents().find((agent) => agent.id === agentId);
      await client.rpc<unknown>("agents.delete", { homeId: home, agentId });
      if (client !== this.client) return false;
      if (removed) {
        this.dismissedAgents.add(
          this.discoveryKey(home, removed.name, removed.executable ?? ""),
        );
        this.prefs.dismissedAgents = Array.from(this.dismissedAgents);
        this.touch();
      }
      this.agents.update((list) => list.filter((agent) => agent.id !== agentId));
      this.agentProbes.update((all) => {
        if (!(agentId in all)) return all;
        const next = { ...all };
        delete next[agentId];
        return next;
      });
      const configKey = `${home}::${agentId}`;
      this.agentModelConfigs.update((all) => {
        if (!(configKey in all)) return all;
        const next = { ...all };
        delete next[configKey];
        return next;
      });
      this.agentCommands.update((all) => {
        if (!(configKey in all)) return all;
        const next = { ...all };
        delete next[configKey];
        return next;
      });
      this.persistCapabilities();
      if (this.selectedAgentId() === agentId) this.agentSelection.set(null);
      void this.refreshWorkspace();
      return true;
    } catch (error) {
      this.showNotice(t("store.failed.deleteAgent", { message: messageOf(error) }));
      return false;
    }
  }

  /** Scans PATH for known ACP adapters the user can add as Agents. */
  async discoverAgents(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home || this.detectingAgents()) return;
    this.detectingAgents.set(true);
    try {
      const raw = await client.rpc<unknown>("agents.discover", { homeId: home });
      if (client !== this.client) return;
      if (!Array.isArray(raw)) throw new Error("agents.discover response invalid");
      this.detectedAgents.set(parseDetectedAgents(raw));
    } catch {
      if (client === this.client) this.detectedAgents.set([]);
    } finally {
      if (client === this.client) this.detectingAgents.set(false);
    }
  }

  /**
   * Detects installed ACP adapters and configures the missing ones for this
   * Home automatically, so a fresh install is ready to prompt without setup.
   */
  private discoveryKey(homeId: string, name: string, executable: string): string {
    return `${homeId}::${name.trim().toLowerCase()}::${executable.replace(/\\/g, "/").trim().toLowerCase()}`;
  }

  private async autoProvisionAgents(
    client: FoveaClient,
    homeId: string,
    session: number,
  ): Promise<void> {
    let raw: unknown;
    try {
      raw = await client.rpc<unknown>("agents.discover", { homeId });
    } catch {
      return;
    }
    const current = () =>
      session === this.session && client === this.client && homeId === this.homeId();
    if (!current()) return;
    const found = parseDetectedAgents(raw);
    this.detectedAgents.set(found);
    const normalize = (value: string) => value.replace(/\\/g, "/").trim().toLowerCase();
    for (const item of found) {
      if (!current()) return;
      const name = item.name.trim().toLowerCase();
      const executable = normalize(item.executable);
      const exists = this.agents().some(
        (agent) =>
          agent.name.trim().toLowerCase() === name ||
          normalize(agent.executable ?? "") === executable,
      );
      if (exists || this.dismissedAgents.has(this.discoveryKey(homeId, item.name, item.executable))) {
        continue;
      }
      try {
        const created = await client.rpc<unknown>("agents.create", {
          homeId,
          name: item.name,
          executable: item.executable,
          args: item.args,
          projectId: this.projects().length === 1 ? this.projects()[0].id : null,
          model: null,
          permissionMode: "ask",
        });
        if (!current()) return;
        const agent = toAgent(created);
        if (!agent) continue;
        this.agents.update((list) => [...list, agent]);
        if (this.selectedAgentId() === null) {
          this.agentSelection.set(this.resolveStoredAgent(homeId, null));
        }
      } catch (error) {
        this.showNotice(t("store.failed.saveAgent", { message: messageOf(error) }));
      }
    }
    if (current()) void this.refreshWorkspace();
  }

  /** Checks that a configured Project directory still exists. */
  async probeProject(projectId: string): Promise<ProjectProbe | null> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return null;
    let probe: ProjectProbe;
    try {
      const raw = await client.rpc<unknown>("projects.probe", { homeId: home, projectId });
      if (client !== this.client) return null;
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
      probe = {
        projectId: text(record.projectId) ?? projectId,
        name: text(record.name) ?? "",
        path: text(record.path) ?? "",
        exists: record.exists === true,
        ok: record.ok === true,
        detail: text(record.detail),
      };
    } catch (error) {
      probe = {
        projectId,
        name: "",
        path: "",
        exists: false,
        ok: false,
        detail: messageOf(error),
      };
    }
    this.projectProbes.update((all) => ({ ...all, [projectId]: probe }));
    return probe;
  }

  /** Checks the configured Agent executable and asks it for its version. */
  async probeAgent(agentId: string): Promise<AgentProbe | null> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return null;
    let probe: AgentProbe;
    try {
      const raw = await client.rpc<unknown>("agents.probe", { homeId: home, agentId });
      if (client !== this.client) return null;
      probe = toAgentProbe(raw, agentId);
    } catch (error) {
      probe = {
        agentId,
        executable: "",
        exists: false,
        ok: false,
        version: null,
        detail: messageOf(error),
      };
    }
    this.agentProbes.update((all) => ({ ...all, [agentId]: probe }));
    return probe;
  }

  // ---------------------------------------------------------- conversations

  /** Renames a branch; the server validates title bounds and updates storage. */
  async renameConversation(conversationId: string, title: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    const clean = title.trim();
    if (!clean) {
      this.showNotice(t("store.branchTitleRequired"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>("conversations.rename", {
        homeId: home,
        conversationId,
        title: clean,
      });
      if (client !== this.client) return false;
      const record =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const nextTitle =
        typeof record?.title === "string" && record.title.trim() ? record.title : clean;
      this.conversations.update((list) =>
        list.map((item) => (item.id === conversationId ? { ...item, title: nextTitle } : item)),
      );
      return true;
    } catch (error) {
      this.showNotice(t("store.failed.renameBranch", { message: messageOf(error) }));
      return false;
    }
  }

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
        thoughts: "",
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
      this.showNotice(t("store.failed.readMessages", { message: messageOf(error) }));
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
      this.showNotice(t("store.connectToCreateBranch"));
      return null;
    }
    if (!title) {
      this.showNotice(t("store.branchNameRequired"));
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
      if (!conversation) throw new Error(t("store.invalidConversation"));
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
      this.showNotice(t("store.failed.createBranch", { message: messageOf(error) }));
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
          parentTitle: parent?.title ?? t("branch.sourceConversation"),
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
      if (!snapshot) throw new Error(t("store.invalidAttention"));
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
    if (!client || !home) return { instruction: null, error: t("store.connectToCreateDirective") };
    const title = input.title.trim();
    if (!title) return { instruction: null, error: t("store.directiveTitleRequired") };
    if (input.acceptanceCriteria.length === 0) {
      return { instruction: null, error: t("store.criteriaRequired") };
    }
    const criteria: AcceptanceCriterion[] = [];
    for (const item of input.acceptanceCriteria) {
      const id = item.id.trim();
      const description = item.description.trim();
      if (!id || !description) return { instruction: null, error: t("store.criterionDetailsRequired") };
      criteria.push({ id, description });
    }
    if (
      input.maxAttempts !== undefined &&
      (!Number.isInteger(input.maxAttempts) || input.maxAttempts < 1)
    ) {
      return { instruction: null, error: t("store.maxAttemptsInvalid") };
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
      if (!instruction) throw new Error(t("store.invalidDirective"));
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
    if (!client || !home) return { instruction: null, error: t("store.connectToCancelDirective") };
    const params: Record<string, unknown> = { homeId: home, instructionId };
    const cleanReason = reason?.trim();
    if (cleanReason) params.reason = cleanReason;
    try {
      const raw = await client.rpc<unknown>("instructions.cancel", params);
      const rawInstruction =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>).instruction : null;
      const instruction = toInstruction(rawInstruction, home);
      if (!instruction) throw new Error(t("store.invalidDirective"));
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
    if (!client || !home) return { merge: null, error: t("store.connectToMerge") };
    const summary = input.summary.trim();
    if (!summary) return { merge: null, error: t("store.mergeSummaryRequired") };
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
      if (!merge) throw new Error(t("store.invalidMerge"));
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

  private persistCapabilities(): void {
    const cache: Record<string, AgentCapabilityCache> = {};
    const configs = this.agentModelConfigs();
    const commands = this.agentCommands();
    const keys = new Set([...Object.keys(configs), ...Object.keys(commands)]);
    for (const key of keys) {
      const config = configs[key];
      const list = commands[key] ?? [];
      if (!config && list.length === 0) continue;
      cache[key] = {
        current: config?.current ?? null,
        models: config?.models ?? [],
        options: config?.options ?? [],
        mode: config?.mode ?? null,
        modes: config?.modes ?? [],
        commands: list.map((command) => ({
          name: command.name,
          description: command.description,
        })),
      };
    }
    this.prefs.agentCapabilities = cache;
    this.touch();
  }

  private handleRunEvent(event: RunEvent): void {
    const entry = Object.entries(this.runs()).find(([, run]) => run.id === event.id);
    if (!entry) return;
    const [key, run] = entry;
    if (event.type === "commands") {
      const commandKey = `${run.homeId}::${run.agentId}`;
      this.agentCommands.update((all) => ({
        ...all,
        [commandKey]: event.commands.map((command) => ({
          name: command.name,
          description: command.description,
        })),
      }));
      this.persistCapabilities();
      return;
    }
    if (event.type === "config") {
      const configKey = `${run.homeId}::${run.agentId}`;
      this.agentModelConfigs.update((all) => ({
        ...all,
        [configKey]: {
          current: event.current,
          models: event.models.map((choice) => ({
            value: choice.value,
            name: choice.name,
          })),
          options: event.configs.map((option) => ({
            id: option.id,
            name: option.name,
            current: option.current,
            values: option.values.map((choice) => ({
              value: choice.value,
              name: choice.name,
            })),
          })),
          mode: event.mode,
          modes: event.modes.map((mode) => ({
            id: mode.id,
            name: mode.name,
            description: mode.description,
          })),
        },
      }));
      this.persistCapabilities();
      return;
    }
    if (event.type === "thought") {
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        return {
          ...all,
          [key]: { ...current, thoughts: current.thoughts + event.text },
        };
      });
      return;
    }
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
      this.notify(t("notify.permissionTitle"), event.title, `permission:${event.requestId}`);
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
        this.addNote(key, "cancelled", t("run.cancelledNote"));
      } else if (run.status === "cancelling") {
        this.addNote(key, "error", t("run.cancelUndelivered", { error: error ?? "" }));
      } else {
        this.addNote(key, "error", error);
      }
    }
    // The refresh clears the local echo once the stored message is visible.
    void this.refreshMessages(run.homeId, run.conversationId).then(() => {
      if (!error && this.queued()[key]?.length) this.dispatchQueued(key);
    });
    void this.loadRuns(run.homeId, run.conversationId);
    // A completed (or failed) turn may change what needs attention.
    void this.refreshAttention(run.homeId);
    const title = this.conversations().find((item) => item.id === run.conversationId)?.title ?? t("common.conversation");
    const outcome = error ? t("run.failedWith", { error: [...error].slice(0, 160).join("") }) : t("run.completed");
    this.notify(t("notify.runTitle"), `${title} · ${outcome}`, `run:${run.id}`);
  }

  private dispatchQueued(key: string): void {
    if (this.key() !== key || this.runs()[key]) return;
    const next = this.queued()[key]?.[0];
    if (!next) return;
    this.queued.update((all) => {
      const rest = (all[key] ?? []).slice(1);
      const updated = { ...all };
      if (rest.length > 0) updated[key] = rest;
      else delete updated[key];
      return updated;
    });
    void this.send(next.text);
  }

  queuedFor(conversationId?: string | null): QueuedPrompt[] {
    const key = this.key(null, conversationId);
    return key ? this.queued()[key] ?? [] : [];
  }

  removeQueued(id: string): void {
    this.queued.update((all) => {
      const updated: Record<string, QueuedPrompt[]> = {};
      for (const [key, items] of Object.entries(all)) {
        const rest = items.filter((item) => item.id !== id);
        if (rest.length > 0) updated[key] = rest;
      }
      return updated;
    });
  }

  async sendQueued(id: string): Promise<SendOutcome> {
    const key = this.key();
    if (!key) return "ignored";
    if (this.runs()[key]) return "busy";
    const item = (this.queued()[key] ?? []).find((entry) => entry.id === id);
    if (!item) return "ignored";
    this.removeQueued(id);
    return this.send(item.text);
  }

  private settleRejectedRun(runId: string, message: string): void {
    const entry = Object.entries(this.runs()).find(([, run]) => run.id === runId);
    if (!entry) return;
    const [key, run] = entry;
    this.finishRun(key, run, t("run.interruptedUnrecoverable", { message }));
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
      const item = stashItem(frameId("stash"), trimmed, t("composer.offline"));
      this.stash.update((items) => [item, ...items]);
      this.prefs.stash = this.stash();
      if (scratch) this.setDraft(scratch, "");
      this.touch();
      this.showNotice(t("store.parkedOffline"));
      return "stashed";
    }
    const agent = this.agent();
    if (!agent) {
      this.showNotice(t("store.pickAgentOrPark"));
      return "no-agent";
    }
    const draftScope = {
      projectId: this.draftProjectId(),
      isolate: this.draftIsolateWorktree(),
      model: this.draftModel(),
      permissionMode: this.draftPermissionMode(),
    };
    const scratchConfig = scratch ? this.agentConfig()[scratch] : undefined;
    const scratchMode = scratch ? this.agentMode()[scratch] : undefined;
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
    if (scratch && scratch !== activeKey && scratchConfig && Object.keys(scratchConfig).length > 0) {
      this.agentConfig.update((all) => {
        const next = { ...all, [activeKey]: { ...(all[activeKey] ?? {}), ...scratchConfig } };
        delete next[scratch];
        return next;
      });
      this.prefs.agentConfigByConversation = this.agentConfig();
    }
    if (scratch && scratch !== activeKey && scratchMode) {
      this.agentMode.update((all) => {
        const next = { ...all, [activeKey]: all[activeKey] ?? scratchMode };
        delete next[scratch];
        return next;
      });
      this.prefs.agentModeByConversation = this.agentMode();
    }
    if (this.runs()[activeKey]) {
      const item: QueuedPrompt = { id: frameId("queued"), text: trimmed };
      this.queued.update((all) => ({
        ...all,
        [activeKey]: [...(all[activeKey] ?? []), item],
      }));
      if (scratch) this.setDraft(scratch, "");
      this.setDraft(activeKey, "");
      return "queued";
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
      thoughts: "",
      permissions: [],
    };
    batch(() => {
      this.runs.update((all) => ({ ...all, [activeKey]: run }));
      this.pendingMessages.update((all) => ({
        ...all,
        [activeKey]: [...(all[activeKey] ?? []), { id: runId, text: trimmed, baseline }],
      }));
    });
    const config = this.promptConfigValues(agent.id, activeKey, scratchConfig);
    const modes = this.agentModesForAgent(agent.id);
    const requestedMode = this.agentMode()[activeKey] ?? scratchMode ?? null;
    const mode =
      requestedMode && modes.some((item) => item.id === requestedMode) ? requestedMode : undefined;
    const request: PromptRequest = {
      type: "prompt",
      id: runId,
      homeId: home,
      conversationId,
      agentId: agent.id,
      text: trimmed,
      ...(effectiveMode ? { permissionMode: effectiveMode } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(config.length > 0 ? { config } : {}),
      ...(mode ? { mode } : {}),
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
      this.showNotice(t("store.worktreeNeedsProject"));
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
        if (client === this.client) this.showNotice(t("store.failed.bindProject", { message: messageOf(error) }));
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
      if (client === this.client) this.showNotice(t("store.failed.bindAgent", { message: messageOf(error) }));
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

  /** Cached direct children of one workspace directory, filled lazily by the file tree. */
  workspaceChildren(path: string): WorkspaceEntry[] {
    return this.workspaceDirs.get(path) ?? [];
  }

  private bumpWorkspaceDirs(): void {
    this.workspaceTreeVersion.update((version) => version + 1);
  }

  private stashWorkspaceDraft(): void {
    this.workspaceDocument.stash(this.workspaceOwner, this.workspaceFile());
  }

  private clearWorkspace(): void {
    this.stashWorkspaceDraft();
    this.workspaceOwner = "";
    this.workspaceStamp = "";
    this.workspaceDirs.clear();
    this.bumpWorkspaceDirs();
    batch(() => {
      this.workspace.set(null);
      this.workspaceIndex.set(null);
      this.workspaceSearchVersion += 1;
      this.workspaceSearch.set(null);
      this.workspaceSearching.set(false);
      this.workspaceFile.set(null);
      this.workspaceDocument.reset();
      this.workspaceRevealLine.set(null);
      this.gitStatus.set(null);
      this.gitDiff.set(null);
      this.gitLog.set([]);
      this.gitBranches.set([]);
      this.gitCommitDiff.set(null);
      this.workspaceError.set(null);
    });
  }

  /** Polls the workspace fingerprint and refreshes when files or Git changed externally. */
  async pollWorkspaceChanges(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent || this.workspacePolling) return;
    this.workspacePolling = true;
    try {
      const raw = await client.rpc<unknown>("workspace.stamp", this.workspaceTarget(agent.id));
      if (client !== this.client) return;
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const stamp = typeof record?.stamp === "string" ? record.stamp : null;
      if (!stamp) return;
      const previous = this.workspaceStamp;
      this.workspaceStamp = stamp;
      if (previous !== "" && previous !== stamp && !this.workspaceDirty()) {
        await this.refreshWorkspace();
        const openPath = this.workspaceFile()?.path;
        if (openPath && !this.workspaceDirty()) await this.openWorkspaceFile(openPath);
      }
    } catch {
      // Fingerprint polling is an enhancement; workspace RPC errors are surfaced by explicit refresh.
    } finally {
      this.workspacePolling = false;
    }
  }

  /** Loads workspace files first, then Git state; a Git failure never hides files. */
  async refreshWorkspace(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    const version = ++this.workspaceVersion;
    if (!client || !home || !agent) {
      this.clearWorkspace();
      return;
    }
    const target = this.workspaceTarget(agent.id);
    const owner = JSON.stringify(target);
    let filesError: string | null = null;
    try {
      const [rawListing, rawIndex] = await Promise.all([
        client.rpc<unknown>("workspace.files", { ...target, path: "" }),
        client.rpc<unknown>("workspace.index", target),
      ]);
      if (version !== this.workspaceVersion || client !== this.client) return;
      const listing = toWorkspaceListing(rawListing);
      const index = toWorkspaceIndex(rawIndex);
      if (!listing || !index) throw new Error("workspace response invalid");
      const ownerChanged = owner !== this.workspaceOwner;
      if (ownerChanged) {
        this.stashWorkspaceDraft();
        this.workspaceStamp = "";
      }
      this.workspaceOwner = owner;
      this.workspaceDirs = new Map([["", listing.entries]]);
      this.bumpWorkspaceDirs();
      batch(() => {
        this.workspace.set(listing);
        this.workspaceIndex.set(index);
        this.workspaceSearchVersion += 1;
        this.workspaceSearch.set(null);
        this.workspaceSearching.set(false);
        if (ownerChanged) {
          this.workspaceFile.set(null);
          this.workspaceDocument.reset();
        }
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (version !== this.workspaceVersion || client !== this.client) return;
      filesError = messageOf(error);
    }
    try {
      const [rawStatus, rawLog, rawBranches] = await Promise.all([
        client.rpc<unknown>("git.status", target),
        client.rpc<unknown>("git.log", target),
        client.rpc<unknown>("git.branches", target),
      ]);
      if (version !== this.workspaceVersion || client !== this.client) return;
      const status = toGitStatus(rawStatus);
      const log = toGitLog(rawLog);
      const branches = toGitBranches(rawBranches);
      if (!status || !log || !branches) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitLog.set(log);
        this.gitBranches.set(branches);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(filesError);
      });
    } catch (error) {
      if (version !== this.workspaceVersion || client !== this.client) return;
      if (filesError) {
        this.clearWorkspace();
      }
      this.workspaceError.set(filesError ?? messageOf(error));
    }
  }

  /** Loads one directory's children into the file-tree cache without closing the open file. */
  async loadWorkspaceChildren(path: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent || this.workspaceDirs.has(path)) return;
    const version = this.workspaceVersion;
    try {
      const raw = await client.rpc<unknown>("workspace.files", {
        ...this.workspaceTarget(agent.id),
        path,
      });
      if (version !== this.workspaceVersion || client !== this.client) return;
      const listing = toWorkspaceListing(raw);
      if (!listing) throw new Error("workspace response invalid");
      this.workspaceDirs.set(path, listing.entries);
      this.bumpWorkspaceDirs();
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
      this.workspaceDocument.open(this.workspaceOwner, file);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.workspaceVersion && client === this.client) {
        this.workspaceError.set(messageOf(error));
      }
    }
  }

  /** Closes one open file tab; closing the active tab reveals the nearest remaining tab. */
  async closeWorkspaceTab(path: string): Promise<void> {
    const tabs = this.workspaceTabs();
    const index = tabs.indexOf(path);
    if (index < 0) return;
    const remaining = tabs.filter((tab) => tab !== path);
    this.workspaceTabs.set(remaining);
    if (this.workspaceFile()?.path !== path) return;
    const next = remaining[Math.min(index, remaining.length - 1)] ?? null;
    if (next) await this.openWorkspaceFile(next);
    else {
      this.workspaceFile.set(null);
      this.workspaceDocument.clearOpen();
    }
  }

  /** Markdown transcript of the open branch for copying or external handoff. */
  transcriptMarkdown(): string {
    const title = this.conversation()?.title ?? t("dialog.branch.untitled");
    const messages = this.currentMessages();
    const lines = [`# ${title}`, ""];
    if (messages.length === 0) {
      lines.push(t("store.transcriptEmpty"), "");
    } else {
      for (const message of messages) {
        lines.push(message.role === "user" ? "## 你" : "## Agent", "", message.text.trim(), "");
      }
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  /** Clears the stored ACP session for this conversation/Agent so the next prompt starts fresh. */
  async resetAgentSession(conversationId: string, agentId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      await client.rpc<unknown>("conversations.resetSession", {
        homeId: home,
        conversationId,
        agentId,
      });
      if (client !== this.client) return false;
      const key = `${home}::${agentId}`;
      this.agentModelConfigs.update((all) => {
        if (!(key in all)) return all;
        const next = { ...all };
        delete next[key];
        return next;
      });
      this.agentCommands.update((all) => {
        if (!(key in all)) return all;
        const next = { ...all };
        delete next[key];
        return next;
      });
      this.persistCapabilities();
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(t("store.failed.resetSession", { message: messageOf(error) }));
      return false;
    }
  }

  /** Opens a branch and asks its transcript to reveal one matched message. */
  async focusMessageInConversation(conversationId: string, messageId: string): Promise<void> {
    this.focusedMessageId.set(messageId);
    if (this.conversationId() !== conversationId) {
      await this.selectConversation(conversationId);
    }
  }

  clearFocusedMessage(): void {
    this.focusedMessageId.set(null);
  }

  /** Searches messages across the current Home for a literal string. */
  async searchMessages(query: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return;
    const clean = query.trim();
    if (clean.length < 2) {
      this.clearMessageSearch();
      return;
    }
    const version = ++this.messageSearchVersion;
    this.messageSearching.set(true);
    this.messageSearch.set([]);
    try {
      const raw = await client.rpc<unknown>("conversations.search", {
        homeId: home,
        query: clean,
      });
      if (version !== this.messageSearchVersion || client !== this.client) return;
      const hits = toMessageSearchHits(raw);
      if (!hits) throw new Error("conversation search response invalid");
      this.messageSearch.set(hits);
    } catch (error) {
      if (version === this.messageSearchVersion && client === this.client) {
        this.messageSearch.set([]);
        this.showNotice(t("store.failed.searchMessages", { message: messageOf(error) }));
      }
    } finally {
      if (version === this.messageSearchVersion && client === this.client) {
        this.messageSearching.set(false);
      }
    }
  }

  clearMessageSearch(): void {
    this.messageSearchVersion += 1;
    this.messageSearch.set([]);
    this.messageSearching.set(false);
  }

  /** Searches indexed text files for a literal string (case-insensitive). */
  async searchWorkspaceContent(query: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    const clean = query.trim();
    if (!clean) {
      this.clearWorkspaceSearch();
      return;
    }
    const version = ++this.workspaceSearchVersion;
    this.workspaceSearching.set(true);
    try {
      const raw = await client.rpc<unknown>("workspace.search", {
        ...this.workspaceTarget(agent.id),
        query: clean,
      });
      if (version !== this.workspaceSearchVersion || client !== this.client) return;
      const found = toWorkspaceSearch(raw);
      if (!found) throw new Error("workspace search response invalid");
      this.workspaceSearch.set(found);
      this.workspaceError.set(null);
    } catch (error) {
      if (version === this.workspaceSearchVersion && client === this.client) {
        this.workspaceSearch.set(null);
        this.workspaceError.set(messageOf(error));
      }
    } finally {
      if (version === this.workspaceSearchVersion && client === this.client) {
        this.workspaceSearching.set(false);
      }
    }
  }

  clearWorkspaceSearch(): void {
    this.workspaceSearchVersion += 1;
    this.workspaceSearch.set(null);
    this.workspaceSearching.set(false);
  }

  /** Loads the file's ancestor folders into the tree cache and opens the file. */
  async revealWorkspaceFile(path: string): Promise<void> {
    const parts = path.split("/");
    let current = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      current = current ? `${current}/${parts[index]}` : parts[index];
      await this.loadWorkspaceChildren(current);
    }
    await this.openWorkspaceFile(path);
  }

  workspaceDirty(): boolean {
    return this.workspaceDocument.dirty(this.workspaceFile());
  }

  beginWorkspaceEdit(): void {
    this.workspaceDocument.beginEdit(this.workspaceOwner, this.workspaceFile());
  }

  cancelWorkspaceEdit(): void {
    this.workspaceDocument.cancelEdit(this.workspaceOwner, this.workspaceFile());
  }

  setWorkspaceDraft(text: string): void {
    this.workspaceDocument.setDraft(this.workspaceOwner, text, this.workspaceFile());
  }

  /** Saves the open text file atomically; rejects if it changed on disk. */
  async saveWorkspaceFile(text?: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    const file = this.workspaceFile();
    if (!client || !home || !agent || !file) return false;
    const nextText = text ?? this.workspaceDraft();
    if (!file.revision) {
      this.workspaceError.set(t("store.fileNotEditable"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>("workspace.write", {
        ...this.workspaceTarget(agent.id),
        path: file.path,
        text: nextText,
        baseRevision: file.revision,
      });
      if (client !== this.client) return false;
      const saved = toWorkspaceFile(raw);
      if (!saved) throw new Error("file response invalid");
      this.workspaceFile.set(saved);
      this.workspaceDocument.saved(this.workspaceOwner, saved);
      this.workspaceError.set(null);
      void this.refreshGit();
      return true;
    } catch (error) {
      if (client !== this.client) return false;
      try {
        const rawDisk = await client.rpc<unknown>("workspace.read", {
          ...this.workspaceTarget(agent.id),
          path: file.path,
        });
        if (client !== this.client) return false;
        const disk = toWorkspaceFile(rawDisk);
        if (disk && disk.revision !== file.revision) {
          this.workspaceConflict.set({ path: file.path, disk, localText: nextText });
          this.workspaceError.set(null);
          return false;
        }
      } catch {
        // Fall through to the original save error when the disk copy cannot be read.
      }
      this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Keeps the on-disk version and discards the local draft. */
  resolveWorkspaceConflictUseDisk(): void {
    const conflict = this.workspaceConflict();
    if (!conflict) return;
    this.workspaceFile.set(conflict.disk);
    this.workspaceDocument.useDisk(this.workspaceOwner, conflict);
  }

  /** Overwrites the changed disk copy with the user's local draft. */
  async resolveWorkspaceConflictKeepLocal(): Promise<boolean> {
    const conflict = this.workspaceConflict();
    if (!conflict) return false;
    this.workspaceFile.set(conflict.disk);
    this.workspaceDocument.keepLocal(conflict);
    return this.saveWorkspaceFile(conflict.localText);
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

  /** Stages one changed path; the daemon replies with the new Git status. */
  async stageGitFile(path: string): Promise<boolean> {
    return this.mutateGitFile("git.stage", path);
  }

  /** Unstages one changed path; the daemon replies with the new Git status. */
  async unstageGitFile(path: string): Promise<boolean> {
    return this.mutateGitFile("git.unstage", path);
  }

  /** Stages every change in the workspace, including untracked files. */
  async stageAllGit(): Promise<boolean> {
    return this.mutateGitAll("git.stageAll");
  }

  /** Unstages every change in the workspace. */
  async unstageAllGit(): Promise<boolean> {
    return this.mutateGitAll("git.unstageAll");
  }

  private async mutateGitAll(
    method: "git.stageAll" | "git.unstageAll",
  ): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    try {
      const raw = await client.rpc<unknown>(method, this.workspaceTarget(agent.id));
      if (client !== this.client) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(null);
      });
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  private async mutateGitFile(
    method: "git.stage" | "git.unstage",
    path: string,
  ): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    if (!path.trim()) {
      this.workspaceError.set(t("store.pathRequired"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>(method, {
        ...this.workspaceTarget(agent.id),
        path,
      });
      if (client !== this.client) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.workspaceError.set(null);
      });
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Commits staged changes with the given message; replies with the new status. */
  async commitGit(message: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    const trimmed = message.trim();
    if (!trimmed) {
      this.workspaceError.set(t("store.commitMessageRequired"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>("git.commit", {
        ...this.workspaceTarget(agent.id),
        message: trimmed,
      });
      if (client !== this.client) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(null);
      });
      void this.loadGitLog();
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Reloads recent commit history for the selected workspace. */
  async loadGitLog(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.log", this.workspaceTarget(agent.id));
      if (client !== this.client) return;
      const log = toGitLog(raw);
      if (!log) throw new Error("git log response invalid");
      this.gitLog.set(log);
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
    }
  }

  /** Switches the clean workspace to another local branch. */
  async switchGitBranch(branch: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    if (!branch.trim()) return false;
    try {
      const target = this.workspaceTarget(agent.id);
      const raw = await client.rpc<unknown>("git.switch", { ...target, branch });
      if (client !== this.client) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.gitDiff.set(null);
        this.gitCommitDiff.set(null);
        this.workspaceError.set(null);
      });
      // The working tree files, index and history may all differ on the new branch.
      await this.refreshWorkspace();
      if (client === this.client) this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Loads the unified patch for one commit. */
  async loadGitCommit(hash: string): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return;
    try {
      const raw = await client.rpc<unknown>("git.show", {
        ...this.workspaceTarget(agent.id),
        hash,
      });
      if (client !== this.client) return;
      const shown = toGitCommitDiff(raw);
      if (!shown) throw new Error("git show response invalid");
      batch(() => {
        this.gitCommitDiff.set(shown);
        this.workspaceError.set(null);
      });
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
    }
  }

  /** Pushes the current branch to its configured upstream (never forced). */
  async pushGit(): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    try {
      const raw = await client.rpc<unknown>("git.push", this.workspaceTarget(agent.id));
      if (client !== this.client) return false;
      const status = toGitStatus(raw);
      if (!status) throw new Error("git response invalid");
      batch(() => {
        this.gitStatus.set(status);
        this.workspaceError.set(null);
      });
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates an empty workspace file, opens it, and refreshes its directory listing. */
  async createWorkspaceFile(path: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    const trimmed = path.trim();
    if (!trimmed) {
      this.workspaceError.set(t("store.fileNameRequired"));
      return false;
    }
    try {
      const target = this.workspaceTarget(agent.id);
      const raw = await client.rpc<unknown>("workspace.create", { ...target, path: trimmed });
      if (client !== this.client) return false;
      const created = toWorkspaceFile(raw);
      if (!created) throw new Error("file response invalid");
      this.workspaceFile.set(created);
      this.workspaceError.set(null);
      const parent = trimmed.includes("/") ? trimmed.slice(0, trimmed.lastIndexOf("/")) : "";
      try {
        const rawListing = await client.rpc<unknown>("workspace.files", {
          ...target,
          path: parent,
        });
        if (client !== this.client) return true;
        const listing = toWorkspaceListing(rawListing);
        if (listing) {
          this.workspaceDirs.set(parent, listing.entries);
          if (parent === "") this.workspace.set(listing);
          this.bumpWorkspaceDirs();
        }
      } catch (error) {
        if (client === this.client) this.workspaceError.set(messageOf(error));
      }
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  private async reloadWorkspaceAfterMutation(
    client: FoveaClient,
    target: Record<string, unknown>,
    agentId: string,
    directory: string,
  ): Promise<void> {
    try {
      const [rawListing, rawIndex] = await Promise.all([
        client.rpc<unknown>("workspace.files", { ...target, path: directory }),
        client.rpc<unknown>("workspace.index", target),
      ]);
      if (client !== this.client || this.agent()?.id !== agentId) return;
      const listing = toWorkspaceListing(rawListing);
      if (listing) {
        this.workspaceDirs.set(listing.path, listing.entries);
        if (listing.path === "") this.workspace.set(listing);
        this.bumpWorkspaceDirs();
      }
      const index = toWorkspaceIndex(rawIndex);
      if (index) this.workspaceIndex.set(index);
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
    }
  }

  async renameWorkspaceFile(path: string, next: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    const from = path.trim();
    const to = next.trim();
    if (!from || !to) {
      this.workspaceError.set(t("store.pathRequired"));
      return false;
    }
    try {
      const target = this.workspaceTarget(agent.id);
      const directory = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
      const destination = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
      const wasOpen = this.workspaceFile()?.path === from;
      await client.rpc<unknown>("workspace.rename", { ...target, from, to });
      if (client !== this.client) return false;
      await this.reloadWorkspaceAfterMutation(client, target, agent.id, directory);
      if (client !== this.client) return true;
      if (destination !== directory) {
        await this.reloadWorkspaceAfterMutation(client, target, agent.id, destination);
      }
      if (client !== this.client) return true;
      this.workspaceDocument.rename(this.workspaceOwner, from, to);
      if (wasOpen) {
        const raw = await client.rpc<unknown>("workspace.read", { ...target, path: to });
        if (client !== this.client) return true;
        const file = toWorkspaceFile(raw);
        if (file) {
          this.workspaceFile.set(file);
          this.workspaceDocument.saved(this.workspaceOwner, file);
        } else {
          this.workspaceFile.set(null);
          this.workspaceDocument.clearOpen();
        }
      } else if (this.workspaceFile()?.path === from) {
        this.workspaceFile.set(null);
      }
      this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  async deleteWorkspaceFile(path: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) return false;
    try {
      const target = this.workspaceTarget(agent.id);
      const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const wasOpen = this.workspaceFile()?.path === path;
      await client.rpc<unknown>("workspace.delete", { ...target, path });
      if (client !== this.client) return false;
      this.workspaceDocument.removeTab(path);
      this.workspaceDocument.forget(this.workspaceOwner, path);
      if (wasOpen) {
        this.workspaceFile.set(null);
        this.workspaceDocument.clearOpen();
      }
      await this.reloadWorkspaceAfterMutation(client, target, agent.id, directory);
      if (client === this.client) this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates and switches to a new Git branch in the workspace repository. */
  async createGitBranch(name: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    const clean = name.trim();
    if (!client || !home || !agent || !clean) return false;
    try {
      await client.rpc<unknown>("git.branch.create", {
        ...this.workspaceTarget(agent.id),
        name: clean,
      });
      if (client !== this.client) return false;
      await this.refreshWorkspace();
      this.workspaceError.set(null);
      return true;
    } catch (error) {
      if (client === this.client) this.workspaceError.set(messageOf(error));
      return false;
    }
  }

  /** Creates a GitCafe pull request through the installed cafe CLI. */
  async createGitPr(input: {
    title: string;
    body: string;
    base: string | null;
    draft: boolean;
    submissionKey?: string | null;
  }): Promise<{ url: string | null; error: string | null }> {
    const client = this.client;
    const home = this.homeId();
    const agent = this.agent();
    if (!client || !home || !agent) {
      return { url: null, error: t("store.notConnected") };
    }
    try {
      const raw = await client.rpc<unknown>("git.pr.create", {
        ...this.workspaceTarget(agent.id),
        title: input.title,
        body: input.body,
        base: input.base,
        draft: input.draft,
        submissionKey: input.submissionKey ?? null,
      });
      if (client !== this.client) return { url: null, error: null };
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const url = typeof record.url === "string" ? record.url : null;
      this.workspaceError.set(null);
      return { url, error: null };
    } catch (error) {
      const message = messageOf(error);
      this.workspaceError.set(message);
      return { url: null, error: message };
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

  /** Identifies the workspace target new terminals and workspace RPCs share. */
  terminalScopeKey(): string | null {
    const home = this.homeId();
    const agent = this.agent();
    if (!home || !agent) return null;
    return JSON.stringify(this.workspaceTarget(agent.id));
  }

  terminalsFor(homeId: string, agentId: string, scopeKey: string): TerminalSession[] {
    return Object.values(this.terminals()).filter(
      (terminal) =>
        terminal.homeId === homeId &&
        terminal.agentId === agentId &&
        terminal.scopeKey === scopeKey,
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
            error: t("store.terminalEnded", { message: messageOf(error) }),
          }));
        }
      }),
    );
  }

  /** Starts a workspace shell and launches the agent's interactive TUI when known. */
  async startAgentTui(): Promise<string | null> {
    const home = this.homeId();
    const agent = this.agent();
    if (!home || !agent) return null;
    const command = agentTuiCommand(agent);
    if (!command) {
      this.showNotice(t("store.noTuiCommand", { name: agent.name }));
      return null;
    }
    const id = await this.startTerminal(home, agent.id);
    if (id) this.terminalInput(id, `${command}\r`);
    return id;
  }

  selectTerminal(id: string): void {
    if (this.terminals()[id]) this.activeTerminal.set(id);
  }

  /** Starts a shell in the selected agent's workspace and returns its id. */
  async startTerminal(homeId: string, agentId: string): Promise<string | null> {
    const client = this.client;
    if (!client) return null;
    const id = frameId("term");
    const target = this.workspaceTarget(agentId);
    const scopeKey = JSON.stringify(target);
    const session: TerminalSession = {
      id,
      homeId,
      agentId,
      scopeKey,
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
        ...target,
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
      .catch(() => {
        // Closing a disconnected terminal is best-effort; the local session is already gone.
      });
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
    this.readingPositionCount.set(Object.keys(this.prefs.readingPositions).length);
    this.touch();
  }

  clearReadingPositions(): void {
    this.prefs.readingPositions = {};
    this.readingPositionCount.set(0);
    this.touch();
  }

  setChatWidth(width: ChatWidth): void {
    if (!(width in chatWidths)) return;
    this.chatWidth.set(width);
    this.prefs.chatWidth = width;
    this.touch();
  }

  setShowMachineActivity(value: boolean): void {
    this.showMachineActivity.set(value);
    this.prefs.showMachineActivity = value;
    this.touch();
  }

  setShowComposerContext(value: boolean): void {
    this.showComposerContext.set(value);
    this.prefs.showComposerContext = value;
    this.touch();
  }

  setNotificationsEnabled(value: boolean): void {
    this.notificationsEnabled.set(value);
    this.prefs.notificationsEnabled = value;
    this.touch();
  }

  async enableNotifications(): Promise<boolean> {
    try {
      const permission = await Notifications.requestPermission();
      if (permission === "granted") {
        this.setNotificationsEnabled(true);
        return true;
      }
      this.showNotice(
        permission === "denied"
          ? t("store.notifyDenied")
          : t("store.notifyUnsupported"),
      );
      return false;
    } catch (error) {
      this.showNotice(t("store.notifyPermissionFailed", { message: messageOf(error) }));
      return false;
    }
  }

  /** Sends a visible test notification regardless of window focus. */
  async sendTestNotification(): Promise<boolean> {
    if (!this.notificationsEnabled()) {
      this.showNotice(t("store.notifyEnableFirst"));
      return false;
    }
    try {
      let permission = await Notifications.permission();
      if (permission !== "granted") {
        permission = await Notifications.requestPermission();
      }
      if (permission !== "granted") {
        this.showNotice(
          permission === "denied"
            ? t("store.notifyDenied")
            : t("store.notifyUnsupported"),
        );
        return false;
      }
      const shown = await Notifications.show({
        id: `fovea:test:${Date.now()}`,
        title: t("store.notifyTestTitle"),
        body: t("store.notifyTestBody"),
      });
      this.showNotice(shown ? t("store.notifyTestSent") : t("store.notifyTestFailed"));
      return shown;
    } catch (error) {
      this.showNotice(t("store.notifyTestError", { message: messageOf(error) }));
      return false;
    }
  }

  private notify(title: string, body: string, id: string): void {
    if (!this.notificationsEnabled()) return;
    if (hasDesktop) {
      const state = currentWindow().state();
      if (!state || state.focused) return;
    }
    if (!this.notificationPolicy.allow(id, Date.now())) return;
    void Notifications.permission()
      .then((permission) => {
        if (permission !== "granted") return false;
        return Notifications.show({ id: `fovea:${id}`, title, body });
      })
      .catch(() => {
        // Notification permission or display can fail; the in-app attention queue remains the source of truth.
        return false;
      });
  }

  setGitDiffLayout(layout: "unified" | "split"): void {
    this.gitDiffLayout.set(layout);
    this.prefs.gitDiffLayout = layout;
    this.touch();
  }

  setGitIgnoreWhitespace(enabled: boolean): void {
    this.gitIgnoreWhitespace.set(enabled);
    this.prefs.gitIgnoreWhitespace = enabled;
    this.touch();
  }

  setWorkspaceTreeHeight(height: number): void {
    const next = Math.round(Math.max(120, Math.min(460, height)));
    if (next === this.workspaceTreeHeight()) return;
    this.workspaceTreeHeight.set(next);
    this.prefs.workspaceTreeHeight = next;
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
    this.showNotice(t("store.parkedLocally"));
  }
  /** Parks the current composer draft, if any; returns whether text was parked. */
  parkDraft(source = t("composer.messageInput")): boolean {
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
    if (this.options.persist) {
      this.options.persist(this.prefs);
      return;
    }
    savePrefs(this.prefs, () => this.showNotice(t("store.prefsSaveFailed")));
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
