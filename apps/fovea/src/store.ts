import { selectedStyles, type ChatWidth, type Scheme } from "./theme";
import { Notifications, batch, signal } from "nsh";
import { getRunDiffSnapshot, loadRunDiffSnapshots, rememberRunDiffSnapshot } from "./runDiffSnapshots";
import { currentWindow, isAvailable as hasDesktop } from "nsh/desktop";
import { FoveaClient, frameId } from "./client";
import type {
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
  mergeWithPending,
  newestFirst,
  titleFromText,
  toAgent,
  toAttention,
  toConversation,
  toHome,
  toInstruction,
  toMerge,
  toMergeList,
  toMessageSearchHits,
  toPersistedRun,
  toProject,
  toScopeFields,
  withInstruction,
} from "./model";
import type {
  AgentInfo,
  AcceptanceCriterion,
  AttentionSnapshot,
  ChatMessage,
  Conversation,
  ConversationMerge,
  HomeInfo,
  InstructionView,
  MessageSearchHit,
  PendingMessage,
  PersistedRun,
  ProjectInfo,
  ProjectReference,
  ReadingPosition,
  Run,
  RunNote,
  StashItem,
} from "./model";
import type { ThemeMode, UiPrefs } from "./persistence";
import { savePrefs, stashItem } from "./persistence";
import { t } from "nsh/i18n";
import { TerminalRuntime } from "./runtime/terminal";
import { PreferencesRuntime } from "./runtime/preferences";
import { WorkspaceRuntime } from "./runtime/workspace";
import { storeOperations } from "./store/operations";
import { NotificationPolicy } from "./store/notification-policy";
import {
  parseHomes,
  parseAgents,
  parseProjects,
  parseConversations,
  draftSlotKey,
  parseDetectedAgents,
  toAgentProbe,
  messageOf,
  titleOfRun,
} from "./store/parse";
import { RunRuntime, parseActiveRun } from "./runtime/runs";
import {
  PromptQueueRuntime,
  buildPromptRequest,
  createQueuedPrompt,
  diffPromptTarget,
} from "./runtime/prompt-queue";
import { CapabilityRuntime, capabilityScopeKey } from "./runtime/capabilities";
import type { CapabilityScope } from "./runtime/capabilities";
import { workspaceScopeOf } from "./runtime/scope";
import type { DockPanel } from "./runtime/dock";
import type { WorkspaceScope } from "./runtime/scope";
import {
  mergeLatestById,
  parseHistoryPage,
  parseMessageItem,
  parseRunItem,
  parseTextChunk,
  prependOlder,
} from "./history";
import type {
  HistoryCursorState,
  MessageContentRef,
  RawHistoryPage,
  RunContentRef,
} from "./history";
import type {
  SendOutcome,
  QueuedPrompt,
  QueuedPromptTarget,
  PendingPermissionRequest,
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
  AgentIntegrations,
  AgentConfigOption,
  AgentModeOption,
  AgentModelConfig,
  StoreOptions,
} from "./store/types";

export * from "./store/types";
type StoreOperations = typeof storeOperations;
export interface FoveaStore extends StoreOperations {}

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
  /** Cursor state for lazy-loading older message history per conversation. */
  readonly messageHistory = signal<Record<string, HistoryCursorState>>({});
  readonly pendingMessages = signal<Record<string, PendingMessage[]>>({});
  readonly runRuntime = new RunRuntime();
  /** Active runs indexed by run id; several Agents may run in one conversation. */
  readonly runs = this.runRuntime.runs;
  readonly notes = signal<Record<string, RunNote[]>>({});
  readonly promptQueue = new PromptQueueRuntime();
  readonly pendingQueueAcks = new Set<string>();
  /** Follow-ups waiting for the conversation's active runs to finish. */
  readonly queued = this.promptQueue.queued;
  readonly branchContexts = signal<Record<string, BranchContext>>({});
  readonly reentry = signal<ReentryState | null>(null);
  /** Latest `attention.list` snapshot for the open Home; null until real data arrives. */
  readonly attention = signal<AttentionSnapshot | null>(null);
  readonly attentionError = signal<string | null>(null);
  /** Persisted branch merges by target conversation key (`home:conversation`). */
  readonly merges = signal<Record<string, ConversationMerge[]>>({});
  readonly snoozed = signal<string[]>([]);
  readonly workbench = new WorkspaceRuntime({
    client: () => this.client,
    agent: () => this.agent(),
    target: (id) => this.workspaceTarget(id),
    key: () => this.terminalScopeKey(),
    tab: () => this.rightTab(),
    onScope: (generation, worktreeBranch) => {
      const conversationId = this.conversationId();
      if (!conversationId) return;
      this.conversations.update((list) =>
        list.map((item) =>
          item.id === conversationId
            ? { ...item, workspaceGeneration: generation, worktreeBranch }
            : item,
        ),
      );
    },
  });
  readonly terminalRuntime = new TerminalRuntime({
    client: () => this.client,
    homeId: () => this.homeId(),
    agentId: () => this.agent()?.id ?? null,
    target: (id) => this.workspaceTarget(id),
    scope: () => this.terminalScopeKey(),
    onNotice: (message) => this.showNotice(message),
  });
  get terminals() { return this.terminalRuntime.terminals; }
  get activeTerminal() { return this.terminalRuntime.activeTerminal; }
  dismissedAgents = new Set<string>();
  private notificationPolicy = new NotificationPolicy();
  /** Conversation message content matches for the sidebar search query. */
  readonly messageSearch = signal<MessageSearchHit[]>([]);
  /** Message the transcript should reveal after a content-search jump. */
  readonly focusedMessageId = signal<string | null>(null);
  /** Last transcript message that received keyboard focus. */
  readonly lastFocusedMessageId = signal<string | null>(null);
  readonly evidenceRunId = signal<string | null>(null);
  readonly messageSearching = signal(false);
  readonly persistedRuns = signal<Record<string, PersistedRun[]>>({});
  /** Cursor state for lazy-loading older persisted runs per conversation. */
  readonly branchHistoryErrors = signal<Record<string, string>>({});
  readonly runHistory = signal<Record<string, HistoryCursorState>>({});
  readonly draftProjectId = signal<string | null>(null);
  readonly draftIsolateWorktree = signal(false);
  readonly draftWorktree = signal<{ path: string; branch: string } | null>(null);
  readonly draftReferences = signal<ProjectReference[]>([]);
  readonly draftModel = signal<string | null>(null);
  readonly draftPermissionMode = signal<PermissionMode | null>(null);
  /** Active tab of the right panel (Context / Files / Git / Terminal). */
  readonly rightTab = signal<"overview" | "files" | "git" | "terminal" | "preview">("overview");
  /** Global attention spotlight; peripheral surfaces dim while active. */
  readonly spotlight = signal(false);
  /** Full-page pull request detail opened from the workspace overview or Git tab. */
  readonly prDetailOpen = signal(false);
  /** Panel temporarily maximized over the entire main window. */
  readonly maximizedDock = signal<DockPanel | null>(null);
  readonly capabilities: CapabilityRuntime;
  /** Agent-reported model selectors learned from live ACP sessions. */
  get agentModelConfigs() {
    return this.capabilities.configs;
  }
  /** Slash commands advertised by each concrete ACP session/scope. */
  get agentCommands() {
    return this.capabilities.commands;
  }
  /** Per-conversation non-model Agent session config selections. */
  readonly agentConfig = signal<Record<string, Record<string, string>>>({});
  /** Per-conversation ACP session mode selections. */
  readonly agentMode = signal<Record<string, string>>({});
  /** Saved "look here first" notes per conversation key. */
  readonly returnNotes = signal<Record<string, string>>({});
  /** Last explicit executable probe result per Agent. */
  readonly agentProbes = signal<Record<string, AgentProbe>>({});
  /** System-level MCP servers and skills discovered for each Agent. */
  readonly agentIntegrations = signal<Record<string, AgentIntegrations>>({});
  /** Last explicit directory probe result per Project. */
  readonly projectProbes = signal<Record<string, ProjectProbe>>({});
  /** Known ACP adapters detected on PATH for quick onboarding. */
  readonly detectedAgents = signal<DetectedAgent[]>([]);
  readonly detectingAgents = signal(false);
  readonly agentSelection = signal<string | null>(null);
  readonly notice = signal<string | null>(null);

  readonly preferences: PreferencesRuntime;
  get styles() { return this.preferences.styles; }
  get theme() { return this.preferences.theme; }
  get chatWidth() { return this.preferences.chatWidth; }
  get showMachineActivity() { return this.preferences.showMachineActivity; }
  get attentionDeferred() { return this.preferences.attentionDeferred; }
  get attentionRead() { return this.preferences.attentionRead; }
  get rightFollow() { return this.preferences.rightFollow; }
  get showComposerContext() { return this.preferences.showComposerContext; }
  get notificationsEnabled() { return this.preferences.notificationsEnabled; }
  get readingPositionCount() { return this.preferences.readingPositionCount; }
  get sidebarWidth() { return this.preferences.sidebarWidth; }
  get rightWidth() { return this.preferences.rightWidth; }
  get workspaceTreeHeight() { return this.preferences.workspaceTreeHeight; }
  get gitDiffLayout() { return this.preferences.gitDiffLayout; }
  get gitIgnoreWhitespace() { return this.preferences.gitIgnoreWhitespace; }
  get dockLayout() { return this.preferences.dockLayout; }
  get dockLayouts() { return this.preferences.layouts; }
  get activeDockLayoutId() { return this.preferences.activeLayoutId; }
  get drafts() { return this.preferences.drafts; }
  get stash() { return this.preferences.stash; }
  private readonly options: StoreOptions;
  readonly runtime: ConnectionRuntime;
  prefs: UiPrefs;
  homeVersion = 0;
  refreshVersion: Record<string, number> = {};
  historyVersion: Record<string, number> = {};
  runHistoryVersion: Record<string, number> = {};
  readonly resolvingMessages = new Set<string>();
  readonly resolvingRuns = new Set<string>();
  mergeVersion: Record<string, number> = {};
  attentionVersion = 0;
  private messageSearchVersion = 0;
  private noticeToken = 0;
  readonly runCapabilityKeys = new Map<string, string>();

  constructor(options: StoreOptions) {
    this.options = options;
    this.prefs = options.prefs;
    this.preferences = new PreferencesRuntime(options.prefs,
      () => this.touch(), (message) => this.showNotice(message),
      () => this.draftKey(), () => this.draft(), () => this.key());
    this.dismissedAgents = new Set(options.prefs.dismissedAgents);
    this.endpoint.set(options.prefs.url);
    this.agentConfig.set(options.prefs.agentConfigByConversation);
    this.agentMode.set(options.prefs.agentModeByConversation);
    this.returnNotes.set(options.prefs.returnNotes);
    this.capabilities = new CapabilityRuntime(options.prefs.agentCapabilities);
    this.snoozed.set(options.prefs.snoozed.slice());
    this.runtime = new ConnectionRuntime(
      {
        createTransport: (config) => options.connect(config),
        initialLoad: (client, session, config) => this.initialLoad(client, session, config),
        reconnectLoad: (client, session) => this.reconnectLoad(client, session),
        onState: (state, error) => this.applyConnectionState(state, error),
        onRunEvent: (event) => this.handleRunEvent(event),
        onResumeRejected: (runId, message) => this.settleRejectedRun(runId, message),
        onTerminalEvent: (event) => this.terminalRuntime.handleEvent(event),
      },
      options.reconnect,
    );
    void loadRunDiffSnapshots().then((snapshots) => {
      for (const [runId, snapshot] of Object.entries(snapshots)) {
        if (!this.runSnapshots.has(runId)) this.runSnapshots.set(runId, snapshot);
      }
      if (Object.keys(snapshots).length > 0) {
        this.runDiffReady.set({ ...this.runDiffReady(), ...Object.fromEntries(Object.keys(snapshots).map((id) => [id, true])) });
      }
    });
  }

  get client(): FoveaClient | null {
    return this.runtime.client;
  }

  get session(): number {
    return this.runtime.session;
  }

  private workspaceTarget(agentId: string): Record<string, unknown> {
    const conversationId = this.conversationId();
    const projectId = this.effectiveProject()?.id ?? null;
    const worktree = conversationId === null ? this.draftWorktree() : null;
    return {
      homeId: this.homeId(),
      agentId,
      ...(conversationId ? {
        conversationId,
        expectedProjectId: projectId,
        workspaceGeneration: this.conversation()?.workspaceGeneration ?? 0,
      } : { projectId, ...(worktree ? { worktreePath: worktree.path } : {}) }),
    };
  }

  /** Markdown transcript of the open branch for copying or external handoff. */
  transcriptMarkdown(): string {
    const title = this.conversation()?.title ?? "";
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

  /** Exports the open Home as a self-checking bundle under the daemon data directory. */
  async exportHomeBundle(outPath?: string): Promise<{
    path: string;
    lines: number;
    messages: number;
    merges: number;
    bytes: number;
  } | null> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return null;
    try {
      const raw = await client.rpc<Record<string, unknown>>(
        "homes.export",
        outPath ? { homeId: home, path: outPath } : { homeId: home },
      );
      const path = typeof raw.path === "string" ? raw.path : null;
      if (!path) throw new Error("missing export path");
      return {
        path,
        lines: typeof raw.lines === "number" ? raw.lines : 0,
        messages: typeof raw.messages === "number" ? raw.messages : 0,
        merges: typeof raw.merges === "number" ? raw.merges : 0,
        bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
      };
    } catch (error) {
      this.showNotice(t("settings.storage.exportFailed", { message: messageOf(error) }));
      return null;
    }
  }

  /** Imports one Home bundle into the daemon and refreshes the Home catalog. */
  async importHomeBundle(path: string): Promise<boolean> {
    const client = this.client;
    const clean = path.trim();
    if (!client || !clean) return false;
    try {
      await client.rpc<unknown>("homes.import", { path: clean });
      await this.reconnectLoad(client, this.session);
      this.showNotice(t("settings.storage.importDone"));
      return true;
    } catch (error) {
      this.showNotice(t("settings.storage.importFailed", { message: messageOf(error) }));
      return false;
    }
  }

  readonly attentionClientId = frameId("client");
  async acquireAttentionLease(instructionId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      await client.rpc("attention.lease.acquire", {
        homeId: home,
        instructionId,
        clientId: this.attentionClientId,
        ttlMs: 60_000,
      });
      await this.loadAttentionLeases();
      return true;
    } catch (error) {
      this.showNotice(messageOf(error));
      return false;
    }
  }

  async releaseAttentionLease(instructionId: string): Promise<boolean> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return false;
    try {
      await client.rpc("attention.lease.release", {
        homeId: home,
        instructionId,
        clientId: this.attentionClientId,
      });
      await this.loadAttentionLeases();
      return true;
    } catch (error) {
      this.showNotice(messageOf(error));
      return false;
    }
  }

  readonly attentionDeadlines = signal<Record<string, number>>({});
  readonly attentionLeases = signal<Record<string, { clientId: string; expiresAt: number }>>({});

  async loadAttentionDeadlines(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return;
    try {
      const raw = await client.rpc<unknown[]>("attention.deadline.list", { homeId: home });
      if (client !== this.client || home !== this.homeId()) return;
      const map: Record<string, number> = {};
      for (const item of Array.isArray(raw) ? raw : []) {
        const row = item as Record<string, unknown> | null;
        if (row && typeof row.instructionId === "string" && typeof row.deadlineAt === "number") map[row.instructionId] = row.deadlineAt;
      }
      this.attentionDeadlines.set(map);
    } catch { /* deadlines are optional metadata */ }
  }

  async loadAttentionLeases(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return;
    try {
      const raw = await client.rpc<unknown[]>("attention.lease.list", { homeId: home });
      if (client !== this.client || home !== this.homeId()) return;
      const map: Record<string, { clientId: string; expiresAt: number }> = {};
      for (const item of Array.isArray(raw) ? raw : []) {
        const row = item as Record<string, unknown> | null;
        if (row && typeof row.instructionId === "string" && typeof row.clientId === "string" && typeof row.expiresAt === "number") {
          map[row.instructionId] = { clientId: row.clientId, expiresAt: row.expiresAt };
        }
      }
      this.attentionLeases.set(map);
    } catch { /* leases are best-effort metadata */ }
  }

  readonly attentionReceipts = signal<{ id: string; instructionId: string; action: string; version: number }[]>([]);

  async loadAttentionReceipts(): Promise<void> {
    const client = this.client;
    const home = this.homeId();
    if (!client || !home) return;
    try {
      const raw = await client.rpc<unknown[]>("attention.receipt.list", { homeId: home });
      if (!client || client !== this.client || home !== this.homeId()) return;
      const list = Array.isArray(raw) ? raw : [];
      this.attentionReceipts.set(
        list.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          if (typeof row.id !== "string" || typeof row.instructionId !== "string" || typeof row.action !== "string") return [];
          return [{
            id: row.id,
            instructionId: row.instructionId,
            action: row.action,
            version: typeof row.version === "number" ? row.version : 0,
          }];
        }),
      );
    } catch {
      // Receipts are audit metadata; a connection change can omit them.
    }
  }

  readonly runDiffReady = signal<Record<string, boolean>>({});
  readonly runDiffs = signal<Record<string, string>>({});
  readonly runSnapshots = new Map<string, { rev: string; params: Record<string, unknown> }>();

  /** Captures a lightweight Git snapshot before a turn starts. */
  async captureRunSnapshot(target: QueuedPromptTarget): Promise<{ rev: string; params: Record<string, unknown> } | null> {
    const client = this.client;
    if (!client) return null;
    const params = {
      homeId: target.homeId,
      conversationId: target.conversationId,
      agentId: target.agentId,
    };
    try {
      const raw = await client.rpc<Record<string, unknown>>("git.snapshot", params);
      const rev = typeof raw.rev === "string" && raw.rev.length > 0 ? raw.rev : null;
      return rev ? { rev, params } : null;
    } catch {
      return null;
    }
  }

  /** Loads the working-tree diff since a run's start snapshot. */
  async loadRunDiff(runId: string): Promise<void> {
    const client = this.client;
    let snapshot = this.runSnapshots.get(runId) ?? await getRunDiffSnapshot(runId);
    if (!snapshot && client) {
      try {
        const remote = await client.rpc<Record<string, unknown>>("runDiff.get", { runId });
        if (remote && typeof remote.rev === "string" && remote.params && typeof remote.params === "object") {
          snapshot = { rev: remote.rev, params: remote.params as Record<string, unknown> };
        }
      } catch {
        snapshot = null;
      }
    }
    if (!client || !snapshot) {
      this.showNotice(t("store.failed.gitDiff", { message: "no run snapshot" }));
      return;
    }
    if (!this.runSnapshots.has(runId)) {
      this.runSnapshots.set(runId, snapshot);
      this.runDiffReady.update((all) => ({ ...all, [runId]: true }));
    }
    try {
      const raw = await client.rpc<Record<string, unknown>>("git.diff_ref", {
        ...snapshot.params,
        hash: snapshot.rev,
      });
      const patch = typeof raw.patch === "string" ? raw.patch : "";
      this.runDiffs.update((all) => ({ ...all, [runId]: patch }));
    } catch (error) {
      this.showNotice(t("store.failed.gitDiff", { message: messageOf(error) }));
    }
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
      this.capabilities.deleteSession(home, conversationId, agentId);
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
    const home = this.homeId();
    if (home) {
      await this.ensureMessageLoaded(home, conversationId, messageId);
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

  /** Starts the host-provided interactive CLI as a PTY, without sending shell text. */
  async startAgentTui(): Promise<string | null> {
    const home = this.homeId();
    const agent = this.agent();
    if (!home || !agent) return null;
    if (!agent.interactive) {
      this.showNotice(t("store.noTuiCommand", { name: agent.name }));
      return null;
    }
    return this.terminalRuntime.start(home, agent.id, "agent");
  }

  terminalScopeKey(): string | null { return this.terminalRuntime.scope(); }
  terminalsFor(homeId: string, agentId: string, scopeKey: string): TerminalSession[] {
    return this.terminalRuntime.sessionsFor(homeId, agentId, scopeKey);
  }
  async startTerminal(homeId: string, agentId: string): Promise<string | null> {
    return this.terminalRuntime.start(homeId, agentId, "shell");
  }
  selectTerminal(id: string): void { this.terminalRuntime.selectTerminal(id); }
  terminalInput(id: string, data: string): void { this.terminalRuntime.terminalInput(id, data); }
  resizeTerminal(id: string, cols: number, rows: number): void { this.terminalRuntime.resizeTerminal(id, cols, rows); }
  closeTerminal(id: string): void { this.terminalRuntime.closeTerminal(id); }



















  /** Sends a visible test notification regardless of window focus. */















  /** Parks the current composer draft, if any; returns whether text was parked. */






  followMessageEvidence(messageId: string): void {
    const conversationId = this.conversationId();
    if (!conversationId) return;
    const run = this.persistedRunsFor(conversationId).find(
      (item) => item.userMessageId === messageId || item.assistantMessageId === messageId,
    );
    this.evidenceRunId.set(run?.id ?? null);
    if (!run) return;
    void this.loadRunDiff(run.id);
    if (this.rightFollow()) this.rightTab.set("overview");
  }

  notify(title: string, body: string, id: string): void {
    this.preferences.notify(title, body, id);
  }
  setDraft(key: string, text: string): void { this.preferences.setDraft(key, text); }
  saveReadingPosition(key: string, position: ReadingPosition): void { this.preferences.saveReadingPosition(key, position); }
  clearReadingPositions(): void { this.preferences.clearReadingPositions(); }
  setChatWidth(width: ChatWidth): void { this.preferences.setChatWidth(width); }
  setRightFollow(value: boolean): void { this.preferences.setRightFollow(value); }
  deferAttention(id: string, until: number): void { this.preferences.deferAttention(id, until); }
  markAttentionRead(id: string): void { this.preferences.markAttentionRead(id); }
  clearAttentionRead(): void { this.preferences.clearAttentionRead(); }
  setShowMachineActivity(value: boolean): void { this.preferences.setShowMachineActivity(value); }
  setShowComposerContext(value: boolean): void { this.preferences.setShowComposerContext(value); }
  setNotificationsEnabled(value: boolean): void { this.preferences.setNotificationsEnabled(value); }
  enableNotifications(): Promise<boolean> { return this.preferences.enableNotifications(); }
  sendTestNotification(): Promise<boolean> { return this.preferences.sendTestNotification(); }
  setGitDiffLayout(layout: "unified" | "split"): void { this.preferences.setGitDiffLayout(layout); }
  setGitIgnoreWhitespace(enabled: boolean): void { this.preferences.setGitIgnoreWhitespace(enabled); }
  setWorkspaceTreeHeight(height: number): void { this.preferences.setWorkspaceTreeHeight(height); }
  setDockLayout(next: import("./runtime/dock").DockNode): void { this.preferences.setDockLayout(next); }
  switchDockLayout(id: string): boolean { return this.preferences.switchLayout(id); }
  saveDockLayout(name: string): import("./runtime/dock").DockLayoutDocument | null { return this.preferences.saveLayout(name); }
  deleteDockLayout(id: string): boolean { return this.preferences.deleteLayout(id); }
  resetDockLayout(): void { this.preferences.resetLayout(); }
  setStyle(scheme: Scheme, value: string): void { this.preferences.setStyle(scheme, value); }
  setTheme(mode: ThemeMode): void { this.preferences.setTheme(mode); }
  addStash(text: string, source: string): void { this.preferences.addStash(text, source); }
  parkDraft(source?: string): boolean { return this.preferences.parkDraft(source); }
  removeStash(id: string): void { this.preferences.removeStash(id); }
  useStash(id: string): void { this.preferences.useStash(id); }

  /** A bridge-local "offline: …" means the socket is gone; reconnect owns it. */
  observeTransport(message: string): void {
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

  touch(): void {
    if (this.options.persist) {
      this.options.persist(this.prefs);
      return;
    }
    savePrefs(this.prefs, () => this.showNotice(t("store.prefsSaveFailed")));
  }

  now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

Object.assign(FoveaStore.prototype, storeOperations);
