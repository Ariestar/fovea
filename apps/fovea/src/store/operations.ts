import type { FoveaStore } from "../store";
import { selectedStyles, type ChatWidth, type Scheme } from "../theme";
import { Notifications, batch, signal } from "nsh";
import { currentWindow, isAvailable as hasDesktop } from "nsh/desktop";
import { FoveaClient, frameId } from "../client";
import type {
  RunEvent,
  TerminalEvent,
  TerminalExitEvent,
} from "../protocol";
import type { TransportConfig, TransportLike } from "../protocol";
import { ConnectionRuntime } from "../connection";
import type { ConnectionState, ReconnectOptions } from "../connection";
export type { ConnectionState } from "../connection";
import {
  contextMessages,
  conversationKey,
  conversationTree,
  findInstruction,
  mergeWithPending,
  newestFirst,
  titleFromText,
  toAgent,
  toAttention,
  toConversation,
  toHorizon,
  toInstruction,
  toMerge,
  toMergeList,
  toMessageSearchHits,
  toPersistedRun,
  toProject,
  toScopeFields,
  withInstruction,
} from "../model";
import type {
  AgentInfo,
  AcceptanceCriterion,
  AttentionHorizon,
  AttentionSnapshot,
  ChatMessage,
  Conversation,
  ConversationMerge,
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
} from "../model";
import type { ThemeMode, UiPrefs } from "../persistence";
import { savePrefs, stashItem } from "../persistence";
import { t } from "nsh/i18n";
import { TerminalRuntime } from "../runtime/terminal";
import { PreferencesRuntime } from "../runtime/preferences";
import { WorkspaceRuntime } from "../runtime/workspace";
import { NotificationPolicy } from "../store/notification-policy";
import {
  parseAgents,
  parseProjects,
  parseConversations,
  draftSlotKey,
  parseDetectedAgents,
  toAgentProbe,
  toAgentIntegrations,
  messageOf,
  titleOfRun,
} from "../store/parse";
import { RunRuntime, parseActiveRun } from "../runtime/runs";
import {
  PromptQueueRuntime,
  buildPromptRequest,
  createQueuedPrompt,
  diffPromptTarget,
} from "../runtime/prompt-queue";
import { CapabilityRuntime, capabilityScopeKey } from "../runtime/capabilities";
import type { CapabilityScope } from "../runtime/capabilities";
import type { AttentionHistoryAction } from "../attention/types";
import { workspaceScopeOf } from "../runtime/scope";
import type { WorkspaceScope } from "../runtime/scope";
import {
  mergeLatestById,
  parseHistoryPage,
  parseMessageItem,
  parseRunItem,
  parseTextChunk,
  prependOlder,
} from "../history";
import type {
  HistoryCursorState,
  MessageContentRef,
  RawHistoryPage,
  RunContentRef,
} from "../history";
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
} from "../store/types";



// Conversation, execution, catalog and history operations composed by FoveaStore.
export interface StoreOperations {
  conversation(this: FoveaStore): Conversation | null;
  key(this: FoveaStore, workspaceId?: string | null, conversationId?: string | null): string | null;
  currentMessages(this: FoveaStore): ChatMessage[];
  messagesFor(this: FoveaStore, workspaceId: string, conversationId: string): ChatMessage[];
  currentRun(this: FoveaStore): Run | null;
  runById(this: FoveaStore, runId: string): Run | null;
  runsFor(this: FoveaStore, conversationId?: string | null): Run[];
  runFor(this: FoveaStore, conversationId: string): Run | null;
  pendingPermissions(this: FoveaStore): PendingPermissionRequest[];
  notesFor(this: FoveaStore, conversationId?: string): RunNote[];
  agent(this: FoveaStore): AgentInfo | null;
  selectedAgentId(this: FoveaStore): string | null;
  agentKey(this: FoveaStore): string | null;
  resolveStoredAgent(this: FoveaStore, workspaceId: string | null, key: string | null): string | null;
  restoreAgentSelection(this: FoveaStore, workspaceId: string | null, key: string | null): void;
  commandsForAgent(this: FoveaStore, agentId?: string | null): AgentCommand[];
  configOptionsForAgent(this: FoveaStore, agentId?: string | null): AgentConfigOption[];
  agentConfigOverrides(this: FoveaStore): Record<string, string>;
  returnNote(this: FoveaStore): string | null;
  setReturnNote(this: FoveaStore, text: string): void;
  clearReturnNote(this: FoveaStore): Promise<void>;
  setSidebarWidth(this: FoveaStore, width: number): void;
  setRightWidth(this: FoveaStore, width: number): void;
  clearReturnNotes(this: FoveaStore): void;
  agentModesForAgent(this: FoveaStore, agentId?: string | null): AgentModeOption[];
  agentModeOverride(this: FoveaStore): string | null;
  agentModeValue(this: FoveaStore, agentId?: string | null): string | null;
  setAgentMode(this: FoveaStore, modeId: string | null): void;
  agentConfigValue(this: FoveaStore, option: AgentConfigOption): string;
  setAgentConfig(this: FoveaStore, id: string, value: string | null): void;
  promptConfigValues(this: FoveaStore, agentId: string, key: string | null, optionsOverride?: AgentConfigOption[], ): { id: string; value: string }[];
  capabilityScopeFor(this: FoveaStore, agentId?: string | null): CapabilityScope | null;
  currentCapabilityKey(this: FoveaStore, agentId?: string | null): string | null;
  capabilityConfigForConversation(this: FoveaStore, workspaceId: string, conversation: Conversation, agentId: string, ): AgentModelConfig | null;
  capabilityKeyForRun(this: FoveaStore, workspaceId: string, conversationId: string, agentId: string, scope: WorkspaceScope, ): string;
  currentAgentIdForConversation(this: FoveaStore, workspaceId: string, conversation: Conversation, ): string | null;
  agentModelConfig(this: FoveaStore, agentId?: string | null): AgentModelConfig | null;
  effectiveModel(this: FoveaStore): string | null;
  effectiveProject(this: FoveaStore): ProjectInfo | null;
  effectiveReferences(this: FoveaStore): ProjectReference[];
  effectiveIsolate(this: FoveaStore): boolean;
  effectiveWorktree(this: FoveaStore): { path: string; branch: string | null } | null;
  tree(this: FoveaStore): ReturnType<typeof conversationTree>;
  unseenCount(this: FoveaStore, conversation: Conversation): number;
  draftKey(this: FoveaStore): string | null;
  draft(this: FoveaStore): string;
  readingPosition(this: FoveaStore, conversationId?: string | null): ReadingPosition | null;
  connect(this: FoveaStore, url: string, token: string): Promise<boolean>;
  failConnection(this: FoveaStore, message: string): void;
  applyConnectionState(this: FoveaStore, state: ConnectionState, error: string | null): void;
  disconnect(this: FoveaStore): void;
  teardownRuns(this: FoveaStore): void;
  initialLoad(this: FoveaStore, client: FoveaClient, session: number, config: TransportConfig, ): Promise<void>;
  reconnectLoad(this: FoveaStore, client: FoveaClient, session: number): Promise<void>;
  reloadMessages(this: FoveaStore, client: FoveaClient, workspaceId: string, conversationId: string, session: number, ): Promise<void>;
  fetchMessagePage(this: FoveaStore, client: FoveaClient, workspaceId: string, conversationId: string, before?: string | null, ): Promise<RawHistoryPage>;
  fetchRunPage(this: FoveaStore, client: FoveaClient, workspaceId: string, conversationId: string, before?: string | null, ): Promise<RawHistoryPage>;
  parseMessageItems(this: FoveaStore, items: unknown[]): { messages: ChatMessage[]; refs: MessageContentRef[] };
  parseRunItems(this: FoveaStore, items: unknown[]): { runs: PersistedRun[]; refs: RunContentRef[] };
  fetchMessageContent(this: FoveaStore, client: FoveaClient, workspaceId: string, conversationId: string, messageId: string, ): Promise<string>;
  fetchRunContent(this: FoveaStore, client: FoveaClient, workspaceId: string, conversationId: string, runId: string, ): Promise<string>;
  requestMessageContent(this: FoveaStore, workspaceId: string, conversationId: string, messageId: string, ): void;
  requestRunContent(this: FoveaStore, workspaceId: string, conversationId: string, runId: string, ): void;
  applyLatestMessages(this: FoveaStore, key: string, workspaceId: string, conversationId: string, page: RawHistoryPage, ): void;
  applyLatestRuns(this: FoveaStore, key: string, workspaceId: string, conversationId: string, page: RawHistoryPage, ): void;
  loadWorkspace(this: FoveaStore, workspaceId: string, session: number): Promise<void>;
  selectAgent(this: FoveaStore, agentId: string | null): boolean;
  applyScope(this: FoveaStore, conversationId: string, raw: unknown): void;
  bindAgentScope(this: FoveaStore, conversationId: string, fields: { agentId?: string; model?: string | null }): Promise<boolean>;
  setProject(this: FoveaStore, projectId: string | null, isolate?: boolean, worktree?: { path: string; branch: string } | null): Promise<boolean>;
  setReferenceProjects(this: FoveaStore, references: ProjectReference[]): Promise<boolean>;
  switchGitBranch(this: FoveaStore, branch: string): Promise<boolean>;
  loadWorkspaceContextOptions(this: FoveaStore): Promise<void>;
  chooseModel(this: FoveaStore, agentId: string, model: string | null): Promise<boolean>;
  setModel(this: FoveaStore, model: string | null): Promise<boolean>;
  createProject(this: FoveaStore, name: string, path: string): Promise<ProjectInfo | null>;
  deleteProject(this: FoveaStore, projectId: string): Promise<boolean>;
  saveAgent(this: FoveaStore, input: { id?: string; name: string; executable: string; args: string[]; projectId: string | null; model: string | null }): Promise<AgentInfo | null>;
  deleteAgent(this: FoveaStore, agentId: string): Promise<boolean>;
  discoverAgents(this: FoveaStore): Promise<void>;
  discoveryKey(this: FoveaStore, workspaceId: string, name: string, executable: string): string;
  autoProvisionAgents(this: FoveaStore, client: FoveaClient, workspaceId: string, session: number, ): Promise<void>;
  probeProject(this: FoveaStore, projectId: string): Promise<ProjectProbe | null>;
  probeAgent(this: FoveaStore, agentId: string): Promise<AgentProbe | null>;
  loadAgentIntegrations(this: FoveaStore, agentId: string): Promise<AgentIntegrations | null>;
  renameConversation(this: FoveaStore, conversationId: string, title: string): Promise<boolean>;
  selectConversation(this: FoveaStore, conversationId: string): Promise<void>;
  openConversation(this: FoveaStore, targetId: string | null, options: { initial: boolean; session?: number }, ): Promise<void>;
  markSeen(this: FoveaStore, key: string): void;
  clearReentry(this: FoveaStore): void;
  loadRuns(this: FoveaStore, workspaceId: string, conversationId: string, session?: number, ): Promise<void>;
  loadOlderHistory(this: FoveaStore): Promise<boolean>;
  hasOlderMessages(this: FoveaStore, conversationId?: string | null): boolean;
  hasOlderRuns(this: FoveaStore, conversationId?: string | null): boolean;
  loadOlderMessages(this: FoveaStore, workspaceId?: string | null, conversationId?: string | null, session?: number, ): Promise<boolean>;
  loadOlderRuns(this: FoveaStore, workspaceId?: string | null, conversationId?: string | null, session?: number, ): Promise<boolean>;
  ensureMessageLoaded(this: FoveaStore, workspaceId: string, conversationId: string, messageId: string, session?: number, ): Promise<boolean>;
  attachActiveRuns(this: FoveaStore, workspaceId: string, conversationId: string, session?: number, ): Promise<void>;
  refreshMessages(this: FoveaStore, workspaceId: string, conversationId: string, session?: number, ): Promise<void>;
  createConversation(this: FoveaStore, input: { title: string; parentId?: string | null; messageIds?: string[]; scope?: { agentId: string; projectId: string | null; isolate: boolean; worktree?: { path: string; branch: string } | null; references?: ProjectReference[]; model: string | null } }): Promise<Conversation | null>;
  beginBranch(this: FoveaStore, messageId?: string | null): void;
  parentOf(this: FoveaStore, conversationId?: string): Conversation | null;
  loadBranchContext(this: FoveaStore, conversation: Conversation, session: number): Promise<void>;
  refreshAttention(this: FoveaStore, workspaceId?: string | null, session?: number): Promise<boolean>;
  horizon(this: FoveaStore): AttentionHorizon | null;
  setHorizon(this: FoveaStore, returnAt: string, reserveSeconds?: number, intent?: string | null): Promise<boolean>;
  clearHorizon(this: FoveaStore): Promise<boolean>;
  recordAttentionAction(this: FoveaStore, bucketKey: string, action: AttentionHistoryAction, elapsedSeconds?: number): void;
  setAttentionBudgetSeconds(this: FoveaStore, seconds: number): void;
  findInstruction(this: FoveaStore, instructionId: string): InstructionView | null;
  createInstruction(this: FoveaStore, input: InstructionCreateInput): Promise<InstructionResult>;
  cancelInstruction(this: FoveaStore, instructionId: string, reason?: string): Promise<InstructionResult>;
  applyInstruction(this: FoveaStore, workspaceId: string, instruction: InstructionView): void;
  latestAssistant(this: FoveaStore, conversationId?: string | null): ChatMessage | null;
  persistedRunsFor(this: FoveaStore, conversationId?: string | null): PersistedRun[];
  mergesFor(this: FoveaStore, conversationId?: string | null): ConversationMerge[];
  loadMerges(this: FoveaStore, workspaceId: string, conversationId: string, session?: number, ): Promise<void>;
  mergeConversation(this: FoveaStore, input: { sourceId: string; targetId: string; summary: string; messageIds?: string[] }): Promise<MergeResult>;
  persistCapabilities(this: FoveaStore): void;
  handleRunEvent(this: FoveaStore, event: RunEvent): void;
  finishRun(this: FoveaStore, run: Run, error: string | null): void;
  queuedTarget(this: FoveaStore, item: QueuedPrompt, options?: { allowDrift?: boolean }, ): { ok: true; target: QueuedPromptTarget } | { ok: false; reason: string };
  pauseStaleQueued(this: FoveaStore, workspaceId?: string | null, conversationId?: string | null, ): void;
  queuedFor(this: FoveaStore, conversationId?: string | null): QueuedPrompt[];
  removeQueued(this: FoveaStore, id: string): void;
  sendQueued(this: FoveaStore, id: string): Promise<SendOutcome>;
  queueRpcParams(this: FoveaStore, item: QueuedPrompt): Record<string, unknown>;
  enqueueOnDaemon(this: FoveaStore, item: QueuedPrompt): void;
  refreshDaemonQueue(this: FoveaStore, workspaceId: string, conversationId?: string | null): Promise<void>;
  watchDaemonQueue(this: FoveaStore, workspaceId: string, conversationId: string, attempts?: number): void;
  settleRejectedRun(this: FoveaStore, runId: string, message: string): void;
  addNote(this: FoveaStore, key: string, kind: RunNote["kind"], message: string): void;
  dismissNotes(this: FoveaStore, conversationId?: string): void;
  decidePermission(this: FoveaStore, requestId: string, optionId: string | null, runId?: string, ): boolean;
  refreshConversationScope(this: FoveaStore, conversationId: string): Promise<void>;
  buildPromptTarget(this: FoveaStore, input: { workspaceId: string; conversation: Conversation; agentId: string; agentName?: string; capability?: AgentModelConfig | null; optionsOverride?: AgentConfigOption[]; modesOverride?: AgentModeOption[]; frozenConfig?: { id: string; value: string }[]; frozenMode?: string | null }): QueuedPromptTarget;
  launchPrompt(this: FoveaStore, target: QueuedPromptTarget, text: string): boolean;
  send(this: FoveaStore, text: string): Promise<SendOutcome>;
  applyNewScope(this: FoveaStore, conversationId: string, agentId: string, scope: { projectId: string | null; isolate: boolean; worktree?: { path: string; branch: string } | null; references?: ProjectReference[]; model: string | null }): Promise<boolean>;
  createConversationForText(this: FoveaStore, text: string, scope: { agentId: string; projectId: string | null; isolate: boolean; worktree?: { path: string; branch: string } | null; references?: ProjectReference[]; model: string | null }): Promise<Conversation | null>;
  cancelRun(this: FoveaStore, runId?: string): void;
  snoozeKey(this: FoveaStore, conversationId?: string | null): string | null;
  isSnoozed(this: FoveaStore, conversationId?: string | null): boolean;
  setSnoozed(this: FoveaStore, conversationId: string, snoozed: boolean): void;
}

export const storeOperations: StoreOperations = {
  // ---------------------------------------------------------------- derived
  conversation(this: FoveaStore): Conversation | null {
    const id = this.conversationId();
    return id ? this.conversations().find((item) => item.id === id) ?? null : null;
  }

,
  key(this: FoveaStore, workspaceId?: string | null, conversationId?: string | null): string | null {
    const home = workspaceId ?? this.workspaceId();
    const conversation = conversationId ?? this.conversationId();
    return home && conversation ? conversationKey(home, conversation) : null;
  }

,
  currentMessages(this: FoveaStore): ChatMessage[] {
    const key = this.key();
    return key ? this.messages()[key] ?? [] : [];
  }

  /** Server messages plus unconfirmed local echoes for a conversation. */
,
  messagesFor(this: FoveaStore, workspaceId: string, conversationId: string): ChatMessage[] {
    const key = conversationKey(workspaceId, conversationId);
    const server = this.messages()[key] ?? [];
    const pending = this.pendingMessages()[key] ?? [];
    return mergeWithPending(server, pending);
  }

,
  currentRun(this: FoveaStore): Run | null {
    return this.runsFor()[0] ?? null;
  }

,
  runById(this: FoveaStore, runId: string): Run | null {
    return this.runRuntime.get(runId);
  }

,
  runsFor(this: FoveaStore, conversationId?: string | null): Run[] {
    const home = this.workspaceId();
    const id = conversationId === undefined ? this.conversationId() : conversationId;
    if (!home || !id) return [];
    return this.runRuntime.forConversation(home, id);
  }

,
  runFor(this: FoveaStore, conversationId: string): Run | null {
    return this.runsFor(conversationId)[0] ?? null;
  }

  /** Permission requests awaiting a human in the open Home only. */
,
  pendingPermissions(this: FoveaStore): PendingPermissionRequest[] {
    const workspaceId = this.workspaceId();
    if (!workspaceId) return [];
    const pending: PendingPermissionRequest[] = [];
    for (const run of this.runRuntime.all()) {
      if (run.workspaceId !== workspaceId) continue;
      for (const prompt of run.permissions) {
        pending.push({
          workspaceId: run.workspaceId,
          conversationId: run.conversationId,
          conversationTitle:
            this.conversations().find((item) => item.id === run.conversationId)?.title ??
            t("dialog.branch.untitled"),
          runId: run.id,
          agentId: run.agentId,
          agentName: run.agentName,
          requestId: prompt.requestId,
          title: prompt.title,
        });
      }
    }
    return pending;
  }

,
  notesFor(this: FoveaStore, conversationId?: string): RunNote[] {
    const key = this.key(null, conversationId);
    return key ? this.notes()[key] ?? [] : [];
  }

,
  agent(this: FoveaStore): AgentInfo | null {
    const id = this.selectedAgentId();
    return id ? this.agents().find((agent) => agent.id === id) ?? null : null;
  }

,
  selectedAgentId(this: FoveaStore): string | null {
    const agents = this.agents();
    if (agents.length === 0) return null;
    const chosen = this.agentSelection();
    if (chosen && agents.some((agent) => agent.id === chosen)) return chosen;
    return this.resolveStoredAgent(this.workspaceId(), this.agentKey());
  }
,
  agentKey(this: FoveaStore): string | null {
    return this.key() ?? this.draftKey();
  }
,
  resolveStoredAgent(this: FoveaStore, workspaceId: string | null, key: string | null): string | null {
    const agents = this.agents();
    if (agents.length === 0) return null;
    if (workspaceId) {
      const saved = key ? this.prefs.agentByConversation[key] : undefined;
      if (saved && agents.some((agent) => agent.id === saved)) return saved;
      const preferred = this.defaultAgents()[workspaceId];
      if (preferred && agents.some((agent) => agent.id === preferred)) return preferred;
    }
    return agents[0].id;
  }
,
  restoreAgentSelection(this: FoveaStore, workspaceId: string | null, key: string | null): void {
    const conversation =
      workspaceId && key
        ? this.conversations().find(
            (item) => conversationKey(workspaceId, item.id) === key,
          ) ?? null
        : null;
    if (
      conversation?.agentId &&
      this.agents().some((agent) => agent.id === conversation.agentId)
    ) {
      this.agentSelection.set(conversation.agentId);
      return;
    }
    this.agentSelection.set(this.resolveStoredAgent(workspaceId, key));
  }

  /** Slash commands advertised by the active session/scope, if any. */
,
  commandsForAgent(this: FoveaStore, agentId?: string | null): AgentCommand[] {
    const key = this.currentCapabilityKey(agentId);
    const home = this.workspaceId();
    const id = agentId ?? this.agent()?.id;
    if (!home || !id) return [];
    if (key && this.capabilities.commands()[key] !== undefined) return this.capabilities.commandsFor(key);
    return this.agentIntegrations()[id]?.commands ?? [];
  }

  /** Non-model select config options advertised by the active agent. */
,
  configOptionsForAgent(this: FoveaStore, agentId?: string | null): AgentConfigOption[] {
    return this.agentModelConfig(agentId)?.options ?? [];
  }

  /** Saved non-model config selections for the open conversation or draft. */
,
  agentConfigOverrides(this: FoveaStore): Record<string, string> {
    const key = this.key() ?? this.draftKey();
    return key ? this.agentConfig()[key] ?? {} : {};
  }

  /** Reentry note for the open conversation, if the user left one. */
,
  returnNote(this: FoveaStore): string | null {
    const key = this.key();
    return key ? this.returnNotes()[key] ?? null : null;
  }

  /** Stores or clears the open conversation's reentry note. */
,
  setReturnNote(this: FoveaStore, text: string): void {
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

,
  async clearReturnNote(this: FoveaStore): Promise<void> {
    const key = this.key();
    const horizon = this.horizon();
    if (horizon?.intent) {
      const updated = await this.setHorizon(horizon.returnAt, horizon.reserveSeconds, null);
      if (!updated || key !== this.key()) return;
    }
    this.setReturnNote("");
  }

,
  setSidebarWidth(this: FoveaStore, width: number): void {
    const next = Math.min(340, Math.max(200, Math.round(width)));
    this.sidebarWidth.set(next);
    this.prefs.sidebarWidth = next;
    this.touch();
  }

,
  setRightWidth(this: FoveaStore, width: number): void {
    const next = Math.min(560, Math.max(300, Math.round(width)));
    this.rightWidth.set(next);
    this.prefs.rightWidth = next;
    this.touch();
  }

,
  clearReturnNotes(this: FoveaStore): void {
    this.returnNotes.set({});
    this.prefs.returnNotes = {};
    this.touch();
  }

  /** ACP session modes advertised by the active agent. */
,
  agentModesForAgent(this: FoveaStore, agentId?: string | null): AgentModeOption[] {
    return this.agentModelConfig(agentId)?.modes ?? [];
  }

  /** Saved mode override for the open conversation or draft. */
,
  agentModeOverride(this: FoveaStore): string | null {
    const key = this.key() ?? this.draftKey();
    return key ? this.agentMode()[key] ?? null : null;
  }

  /** Effective ACP session mode: saved override or agent-reported current. */
,
  agentModeValue(this: FoveaStore, agentId?: string | null): string | null {
    const config = this.agentModelConfig(agentId);
    const modes = config?.modes ?? [];
    if (modes.length === 0) return null;
    const override = this.agentModeOverride();
    if (override && modes.some((mode) => mode.id === override)) return override;
    if (config?.mode && modes.some((mode) => mode.id === config.mode)) return config.mode;
    return modes[0]?.id ?? null;
  }

  /** Stores or clears the per-conversation ACP session mode selection. */
,
  setAgentMode(this: FoveaStore, modeId: string | null): void {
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
    this.pauseStaleQueued(this.workspaceId(), this.conversationId());
  }

  /** Effective value of one advertised config option: override or agent current. */
,
  agentConfigValue(this: FoveaStore, option: AgentConfigOption): string {
    const override = this.agentConfigOverrides()[option.id];
    if (override && option.values.some((choice) => choice.value === override)) return override;
    if (option.current && option.values.some((choice) => choice.value === option.current)) {
      return option.current;
    }
    return option.values[0]?.value ?? "";
  }

  /** Stores or clears a per-conversation non-model config selection. */
,
  setAgentConfig(this: FoveaStore, id: string, value: string | null): void {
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
    this.pauseStaleQueued(this.workspaceId(), this.conversationId());
  }

,
  promptConfigValues(this: FoveaStore,
    agentId: string,
    key: string | null,
    optionsOverride?: AgentConfigOption[],
  ): { id: string; value: string }[] {
    const options = optionsOverride ?? this.configOptionsForAgent(agentId);
    if (options.length === 0) return [];
    const selected = key ? this.agentConfig()[key] ?? {} : {};
    const values: { id: string; value: string }[] = [];
    for (const option of options) {
      const value = selected[option.id];
      if (value && option.values.some((choice) => choice.value === value)) {
        values.push({ id: option.id, value });
      }
    }
    return values;
  }

,
  capabilityScopeFor(this: FoveaStore, agentId?: string | null): CapabilityScope | null {
    const home = this.workspaceId();
    const id = agentId ?? this.agent()?.id;
    if (!home || !id) return null;
    const conversation = this.conversation();
    if (conversation) {
      return {
        workspaceId: home,
        conversationId: conversation.id,
        agentId: id,
        ...workspaceScopeOf(conversation),
      };
    }
    const parentId = this.draftParentId();
    const parent = parentId
      ? this.conversations().find((item) => item.id === parentId) ?? null
      : null;
    if (parent && (agentId == null || agentId === this.selectedAgentId())) {
      return {
        workspaceId: home,
        conversationId: parent.id,
        agentId: id,
        ...workspaceScopeOf(parent),
      };
    }
    return null;
  }

,
  currentCapabilityKey(this: FoveaStore, agentId?: string | null): string | null {
    const scope = this.capabilityScopeFor(agentId);
    return scope ? capabilityScopeKey(scope) : null;
  }

,
  capabilityConfigForConversation(this: FoveaStore,
    workspaceId: string,
    conversation: Conversation,
    agentId: string,
  ): AgentModelConfig | null {
    if (this.workspaceId() === workspaceId && this.conversationId() === conversation.id) return this.agentModelConfig(agentId);
    return this.capabilities.configFor(
      capabilityScopeKey({
        workspaceId,
        conversationId: conversation.id,
        agentId,
        ...workspaceScopeOf(conversation),
      }),
    );
  }

,
  capabilityKeyForRun(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    agentId: string,
    scope: WorkspaceScope,
  ): string {
    return capabilityScopeKey({
      workspaceId,
      conversationId,
      agentId,
      ...scope,
    });
  }

  /** Effective Agent bound to a conversation right now. */
,
  currentAgentIdForConversation(this: FoveaStore,
    workspaceId: string,
    conversation: Conversation,
  ): string | null {
    if (this.workspaceId() === workspaceId && this.conversationId() === conversation.id) {
      const selected = this.selectedAgentId();
      if (selected && this.agents().some((agent) => agent.id === selected)) return selected;
    }
    if (conversation.agentId) return conversation.agentId;
    if (this.workspaceId() === workspaceId) {
      const key = conversationKey(workspaceId, conversation.id);
      const stored = this.prefs.agentByConversation[key];
      if (stored && this.agents().some((agent) => agent.id === stored)) return stored;
    }
    return null;
  }

  /** Model selector advertised by the active session/scope, if any. */
,
  agentModelConfig(this: FoveaStore, agentId?: string | null): AgentModelConfig | null {
    const key = this.currentCapabilityKey(agentId);
    const id = agentId ?? this.agent()?.id;
    return (id ? this.modelCatalog.state(id)?.config : null) ?? (key ? this.capabilities.configFor(key) : null);
  }

,
  effectiveModel(this: FoveaStore): string | null {
    const conversation = this.conversation();
    if (conversation?.model) return conversation.model;
    if (this.conversationId() === null) {
      const draft = this.draftModel();
      if (draft) return draft;
    }
    return this.agent()?.model ?? this.agentModelConfig()?.current ?? null;
  }

  /** Agent choice never grants access to a project. */
,
  effectiveProject(this: FoveaStore): ProjectInfo | null {
    const projects = this.projects();
    const conversation = this.conversation();
    const id = conversation ? conversation.projectId : this.draftProjectId();
    return id ? projects.find((project) => project.id === id) ?? null : null;
  }

,
  effectiveReferences(this: FoveaStore): ProjectReference[] {
    const conversation = this.conversation();
    if (conversation) return conversation.referenceProjects ?? [];
    return this.draftReferences();
  }
,
  effectiveIsolate(this: FoveaStore): boolean {
    const conversation = this.conversation();
    if (conversation) return Boolean(conversation.worktreePath);
    return this.draftIsolateWorktree() || this.draftWorktree() !== null;
  }

,
  effectiveWorktree(this: FoveaStore): { path: string; branch: string | null } | null {
    const conversation = this.conversation();
    if (conversation?.worktreePath) {
      return { path: conversation.worktreePath, branch: conversation.worktreeBranch ?? null };
    }
    return this.conversationId() === null ? this.draftWorktree() : null;
  }

,
  tree(this: FoveaStore) {
    return conversationTree(this.conversations());
  }

,
  unseenCount(this: FoveaStore, conversation: Conversation): number {
    const home = this.workspaceId();
    if (!home) return 0;
    const key = conversationKey(home, conversation.id);
    const server = this.messages()[key];
    if (!server) return 0;
    const seen = this.prefs.seenCounts[key];
    if (seen === undefined) return 0;
    return Math.max(0, server.length - seen);
  }

  /** Where an unsent draft lives: the open conversation, or a local slot. */
,
  draftKey(this: FoveaStore): string | null {
    const key = this.key();
    if (key) return key;
    const home = this.workspaceId();
    const parent = this.draftParentId();
    if (home && parent) return draftSlotKey(home, parent, this.draftContextIds());
    return home ? `${home}:~draft` : "local:~draft";
  }

,
  draft(this: FoveaStore): string {
    const key = this.draftKey();
    return key ? this.drafts()[key] ?? "" : "";
  }

,
  readingPosition(this: FoveaStore, conversationId?: string | null): ReadingPosition | null {
    const key = this.key(null, conversationId);
    return key ? this.prefs.readingPositions[key] ?? null : null;
  }

  // ------------------------------------------------------------- connection

,
  async connect(this: FoveaStore, url: string, token: string): Promise<boolean> {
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

,
  failConnection(this: FoveaStore, message: string): void {
    this.connection.set("error");
    this.connectionError.set(message);
  }

,
  applyConnectionState(this: FoveaStore, state: ConnectionState, error: string | null): void {
    if (error !== null) {
      this.failConnection(error);
      return;
    }
    this.terminalRuntime.connectionChanged(state);
    this.connection.set(state);
    this.connectionError.set(error);
    if (state === "online" && Object.values(this.terminals()).some((terminal) => terminal.status === "reconnecting")) {
      void this.terminalRuntime.reattach();
    }
  }

,
  disconnect(this: FoveaStore): void {
    this.runtime.disconnect();
    this.workbench.clearWorkspace();
    this.teardownRuns();
    this.localDaemon.set({ state: "idle", detail: null });
    this.connection.set("offline");
    this.connectionError.set(null);
  }

  /** Manual teardown: active runs can no longer be resumed, so settle them as unknown. */
,
  teardownRuns(this: FoveaStore): void {
    const active = this.runRuntime.clear();
    this.runCapabilityKeys.clear();
    if (active.length === 0) return;
    const notes = { ...this.notes() };
    const now = this.now();
    for (const run of active) {
      const key = conversationKey(run.workspaceId, run.conversationId);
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
    this.pendingMessages.set({});
  }

,
  async initialLoad(this: FoveaStore,
    client: FoveaClient,
    session: number,
    config: TransportConfig,
  ): Promise<void> {
    const workspace = await client.rpc<{ id: string }>("session.workspace");
    if (session !== this.session) return;
    if (!workspace || typeof workspace.id !== "string" || !workspace.id) throw new Error("Invalid workspace identity");
    this.endpoint.set(config.url);
    await this.loadWorkspace(workspace.id, session);
    if (session !== this.session) return;
    this.touch();
  }

  /**
   * Refresh server-owned data on a replacement socket without touching local
   * UI state: drafts, the open conversation, pending echoes and active runs
   * stay as they were while homes/agents/conversations/messages/attention/
   * merges catch up.
   */
,
  async reconnectLoad(this: FoveaStore, client: FoveaClient, session: number): Promise<void> {
    const workspace = await client.rpc<{ id: string }>("session.workspace");
    if (session !== this.session) return;
    if (!workspace || typeof workspace.id !== "string" || !workspace.id) throw new Error("Invalid workspace identity");
    const workspaceId = workspace.id;
    if (workspaceId !== this.workspaceId()) {
      await this.loadWorkspace(workspaceId, session);
      if (session !== this.session) return;
      this.touch();
      return;
    }
    const [rawAgents, rawConversations, rawProjects] = await Promise.all([
      client.rpc<unknown[]>("agents.list", { workspaceId }),
      client.rpc<unknown[]>("conversations.list", { workspaceId }),
      client.rpc<unknown[]>("projects.list", { workspaceId }),
    ]);
    if (session !== this.session) return;
    const agents = parseAgents(rawAgents, workspaceId);
    const conversations = parseConversations(rawConversations);
    const projects = parseProjects(rawProjects);
    batch(() => {
      this.agents.set(agents);
      this.projects.set(projects);
      this.conversations.set(conversations);
    });
    this.pauseStaleQueued(workspaceId);
    const openId = this.conversationId();
    if (openId !== null && conversations.some((item) => item.id === openId)) {
      this.restoreAgentSelection(workspaceId, conversationKey(workspaceId, openId));
      this.workbench.syncWorkspaceOwner();
      await this.reloadMessages(client, workspaceId, openId, session);
      if (session !== this.session) return;
      const conversation = conversations.find((item) => item.id === openId);
      if (conversation?.parentId) {
        await this.loadBranchContext(conversation, session);
        if (session !== this.session) return;
      }
      await this.loadMerges(workspaceId, openId, session);
      if (session !== this.session) return;
      void this.loadRuns(workspaceId, openId, session);
      void this.attachActiveRuns(workspaceId, openId, session);
    } else if (openId !== null) {
      const target =
        conversations.find((item) => item.id === this.prefs.lastConversationByWorkspace[workspaceId]) ??
        newestFirst(conversations)[0] ??
        null;
      await this.openConversation(target?.id ?? null, { initial: true, session });
      if (session !== this.session) return;
    }
    await this.refreshAttention(workspaceId, session);
    if (session !== this.session) return;
    void this.autoProvisionAgents(client, workspaceId, session);
    this.touch();
  }

,
  async reloadMessages(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    conversationId: string,
    session: number,
  ): Promise<void> {
    const key = conversationKey(workspaceId, conversationId);
    const version = (this.refreshVersion[key] ?? 0) + 1;
    this.refreshVersion[key] = version;
    this.historyVersion[key] = (this.historyVersion[key] ?? 0) + 1;
    const page = await this.fetchMessagePage(client, workspaceId, conversationId);
    if (session !== this.session || this.refreshVersion[key] !== version) return;
    this.applyLatestMessages(key, workspaceId, conversationId, page);
  }

,
  async fetchMessagePage(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    conversationId: string,
    before: string | null = null,
  ): Promise<RawHistoryPage> {
    const params: Record<string, unknown> = { workspaceId, conversationId };
    if (before !== null) params.before = before;
    return parseHistoryPage(await client.rpc<unknown>("messages.list", params));
  }

,
  async fetchRunPage(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    conversationId: string,
    before: string | null = null,
  ): Promise<RawHistoryPage> {
    const params: Record<string, unknown> = { workspaceId, conversationId };
    if (before !== null) params.before = before;
    return parseHistoryPage(await client.rpc<unknown>("runs.list", params));
  }

,
  parseMessageItems(this: FoveaStore, items: unknown[]): {
    messages: ChatMessage[];
    refs: MessageContentRef[];
  } {
    const messages: ChatMessage[] = [];
    const refs: MessageContentRef[] = [];
    for (const item of items) {
      const parsed = parseMessageItem(item);
      if (!parsed) continue;
      messages.push(parsed.message);
      if (parsed.contentRef) refs.push(parsed.contentRef);
    }
    return { messages, refs };
  }

,
  parseRunItems(this: FoveaStore, items: unknown[]): {
    runs: PersistedRun[];
    refs: RunContentRef[];
  } {
    const runs: PersistedRun[] = [];
    const patches: Record<string, boolean> = {};
    const refs: RunContentRef[] = [];
    for (const item of items) {
      const parsed = parseRunItem(item);
      if (!parsed) continue;
      runs.push(parsed.run);
      if ((item as {hasPatch?: boolean}).hasPatch === true) patches[parsed.run.id] = true;
      if (parsed.contentRef) refs.push(parsed.contentRef);
    }
    if (Object.keys(patches).length) this.runDiffReady.update((all) => ({...all, ...patches}));
    return { runs, refs };
  }

,
  async fetchMessageContent(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<string> {
    let offset = 0;
    let text = "";
    for (let guard = 0; guard < 10_000; guard += 1) {
      const raw = await client.rpc<unknown>("messages.content", {
        workspaceId,
        conversationId,
        messageId,
        offset,
      });
      const chunk = parseTextChunk(raw);
      if (!chunk) throw new Error("invalid message content response");
      text += chunk.text;
      if (chunk.nextOffset === null) return text;
      offset = chunk.nextOffset;
    }
    throw new Error("message content chunk loop exceeded");
  }

,
  async fetchRunContent(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    conversationId: string,
    runId: string,
  ): Promise<string> {
    let offset = 0;
    let text = "";
    for (let guard = 0; guard < 10_000; guard += 1) {
      const raw = await client.rpc<unknown>("runs.content", {
        workspaceId,
        conversationId,
        runId,
        offset,
      });
      const chunk = parseTextChunk(raw);
      if (!chunk) throw new Error("invalid run content response");
      text += chunk.text;
      if (chunk.nextOffset === null) return text;
      offset = chunk.nextOffset;
    }
    throw new Error("run content chunk loop exceeded");
  }

,
  requestMessageContent(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): void {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(workspaceId, conversationId);
    const token = `${key}:${messageId}`;
    if (this.resolvingMessages.has(token)) return;
    this.resolvingMessages.add(token);
    void this.fetchMessageContent(client, workspaceId, conversationId, messageId)
      .then((text) => {
        if (client !== this.client) return;
        batch(() => {
          this.messages.update((all) => {
            const list = all[key];
            if (!list) return all;
            let changed = false;
            const next = list.map((message) => {
              if (message.id !== messageId || message.text === text) return message;
              changed = true;
              return { ...message, text };
            });
            return changed ? { ...all, [key]: next } : all;
          });
          this.branchContexts.update((all) => {
            let changed = false;
            const next = { ...all };
            for (const [contextKey, context] of Object.entries(all)) {
              const index = context.picked.findIndex((message) => message.id === messageId);
              if (index < 0 || context.picked[index].text === text) continue;
              const picked = context.picked.map((message, at) =>
                at === index ? { ...message, text } : message,
              );
              next[contextKey] = { ...context, picked };
              changed = true;
            }
            return changed ? next : all;
          });
        });
      })
      .catch((error: unknown) => {
        if (client === this.client) {
          this.showNotice(t("store.failed.readMessages", { message: messageOf(error) }));
        }
      })
      .finally(() => {
        this.resolvingMessages.delete(token);
      });
  }

,
  requestRunContent(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    runId: string,
  ): void {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(workspaceId, conversationId);
    const token = `${key}:${runId}`;
    if (this.resolvingRuns.has(token)) return;
    this.resolvingRuns.add(token);
    void this.fetchRunContent(client, workspaceId, conversationId, runId)
      .then((serialized) => {
        if (client !== this.client) return;
        const run = toPersistedRun(JSON.parse(serialized));
        if (!run) throw new Error("invalid run content payload");
        this.persistedRuns.update((all) => {
          const list = all[key];
          if (!list) return all;
          let changed = false;
          const next = list.map((entry) => {
            if (entry.id !== runId) return entry;
            changed = true;
            return run;
          });
          return changed ? { ...all, [key]: next } : all;
        });
      })
      .catch((error: unknown) => {
        if (client === this.client) {
          this.showNotice(t("store.failed.readMessages", { message: messageOf(error) }));
        }
      })
      .finally(() => {
        this.resolvingRuns.delete(token);
      });
  }

,
  applyLatestMessages(this: FoveaStore,
    key: string,
    workspaceId: string,
    conversationId: string,
    page: RawHistoryPage,
  ): void {
    const { messages: parsed, refs } = this.parseMessageItems(page.items);
    const existing = this.messages()[key] ?? [];
    const existingById = new Map(existing.map((message) => [message.id, message]));
    const refIds = new Set(refs.map((ref) => ref.messageId));
    const latest = parsed.map((message) => {
      if (!refIds.has(message.id) || message.text.length > 0) return message;
      const prior = existingById.get(message.id);
      return prior && prior.text.length > 0 ? { ...message, text: prior.text } : message;
    });
    const merged = mergeLatestById(existing, latest);
    const previous = this.messageHistory()[key];
    const hasActiveRun = Object.values(this.runs()).some(
      (run) => conversationKey(run.workspaceId, run.conversationId) === key,
    );
    const state: HistoryCursorState =
      merged.preservedOlder && previous
        ? { before: previous.before, hasMore: previous.hasMore, loading: false }
        : { before: page.before, hasMore: page.hasMore, loading: false };
    batch(() => {
      this.messages.update((all) => ({ ...all, [key]: merged.items }));
      this.messageHistory.update((all) => ({ ...all, [key]: state }));
      // The server now shows what the prompts stored; local echoes can go,
      // except while a run is active and may still be replaying.
      if (!hasActiveRun) {
        this.pendingMessages.update((all) => ({ ...all, [key]: [] }));
      }
    });
    for (const ref of refs) {
      this.requestMessageContent(workspaceId, conversationId, ref.messageId);
    }
  }

,
  applyLatestRuns(this: FoveaStore,
    key: string,
    workspaceId: string,
    conversationId: string,
    page: RawHistoryPage,
  ): void {
    const { runs: latest, refs } = this.parseRunItems(page.items);
    const existing = this.persistedRuns()[key] ?? [];
    const merged = mergeLatestById(existing, latest);
    const previous = this.runHistory()[key];
    const state: HistoryCursorState =
      merged.preservedOlder && previous
        ? { before: previous.before, hasMore: previous.hasMore, loading: false }
        : { before: page.before, hasMore: page.hasMore, loading: false };
    batch(() => {
      this.persistedRuns.update((all) => ({ ...all, [key]: merged.items }));
      this.runHistory.update((all) => ({ ...all, [key]: state }));
    });
    for (const ref of refs) {
      this.requestRunContent(workspaceId, conversationId, ref.runId);
    }
  }

  // ------------------------------------------------------------------ homes

,
  async loadWorkspace(this: FoveaStore, workspaceId: string, session: number): Promise<void> {
    const client = this.client;
    if (!client) throw new Error(t("store.notConnected"));
    const version = ++this.workspaceVersion;
    const [rawAgents, rawConversations, rawProjects] = await Promise.all([
      client.rpc<unknown[]>("agents.list", { workspaceId }),
      client.rpc<unknown[]>("conversations.list", { workspaceId }),
      client.rpc<unknown[]>("projects.list", { workspaceId }),
    ]);
    if (session !== this.session || version !== this.workspaceVersion) return;
    const agents = parseAgents(rawAgents, workspaceId);
    const conversations = parseConversations(rawConversations);
    const projects = parseProjects(rawProjects);
    batch(() => {
      this.workspaceId.set(workspaceId);
      this.agentIntegrations.set({});
      this.agentProbes.set({});
      this.agents.set(agents);
      this.projects.set(projects);
      this.conversations.set(conversations);
      this.persistedRuns.set({});
      this.runDiffs.set({});
      this.runDiffReady.set({});
      this.evidenceRunId.set(null);
      this.messageHistory.set({});
      this.runHistory.set({});
      this.branchHistoryErrors.set({});
      this.attention.set(null);
      this.attentionError.set(null);
      this.merges.set({});
      this.draftProjectId.set(null);
      this.draftIsolateWorktree.set(false);
      this.draftWorktree.set(null);
      this.draftReferences.set([]);
      this.draftModel.set(null);
    });
    this.pauseStaleQueued(workspaceId);
    this.agentSelection.set(this.resolveStoredAgent(workspaceId, null));
    const savedConversation = this.prefs.lastConversationByWorkspace[workspaceId];
    const target =
      conversations.find((item) => item.id === savedConversation) ??
      newestFirst(conversations)[0] ??
      null;
    await this.openConversation(target?.id ?? null, { initial: true, session });
    if (session !== this.session || version !== this.workspaceVersion) return;
    void this.refreshDaemonQueue(workspaceId);
    await this.refreshAttention(workspaceId, session);
    if (session !== this.session || version !== this.workspaceVersion) return;
    await this.autoProvisionAgents(client, workspaceId, session);
    if (session !== this.session || version !== this.workspaceVersion) return;
    this.touch();
  }

  /**
   * Chooses the Agent for the open conversation (or branch draft). Passing
   * null restores the default: the first available Agent, never a record-only
   * mode. Returns false when the Agent does not exist.
   */
,
  selectAgent(this: FoveaStore, agentId: string | null): boolean {
    const home = this.workspaceId();
    const agents = this.agents();
    if (!home || agents.length === 0) return false;
    if (agentId !== null && !agents.some((agent) => agent.id === agentId)) return false;
    const target = agentId ?? agents[0].id;
    const changed = target !== this.selectedAgentId();
    if (changed) this.draftModel.set(null);
    this.agentSelection.set(target);
    const key = this.agentKey();
    if (key) this.prefs.agentByConversation[key] = target;
    const conversationId = this.conversationId();
    if (conversationId) this.pauseStaleQueued(home, conversationId);
    if (conversationId && this.connection() === "online") {
      void this.bindAgentScope(conversationId, { agentId: target, ...(changed ? {model: null} : {}) }).then((ok) => {
        if (ok) this.workbench.syncWorkspaceOwner();
      });
    }
    this.touch();
    this.workbench.syncWorkspaceOwner();
    return true;
  }

,
  applyScope(this: FoveaStore, conversationId: string, raw: unknown): void {
    const scope = toScopeFields(raw);
    this.conversations.update((list) =>
      list.map((conversation) =>
        conversation.id === conversationId && (conversation.workspaceGeneration ?? 0) <= scope.workspaceGeneration
          ? {
              ...conversation,
              workspaceGeneration: scope.workspaceGeneration,
              projectId: scope.projectId ?? undefined,
              worktreePath: scope.worktreePath ?? undefined,
              worktreeBranch: scope.worktreeBranch ?? undefined,
              referenceProjects: scope.referenceProjects.length ? scope.referenceProjects : undefined,
              agentId: scope.agentId ?? undefined,
              model: scope.model ?? undefined,
            }
          : conversation,
      ),
    );
    this.pauseStaleQueued(this.workspaceId(), conversationId);
  }

,
  async bindAgentScope(this: FoveaStore,
    conversationId: string,
    fields: {
      agentId?: string;
      model?: string | null;
    },
  ): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    const params: Record<string, unknown> = { workspaceId: home, conversationId };
    if (fields.agentId !== undefined) params.agentId = fields.agentId;
    if ("model" in fields) params.model = fields.model;
    try {
      const raw = await client.rpc<unknown>("conversations.bindAgent", params);
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.applyScope(conversationId, raw);
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(t("store.failed.updateRunSettings", { message: messageOf(error) }));
      return false;
    }
  }

  /** Binds a project (and optionally an isolated Git worktree) to the draft/open conversation. */
,
  async setProject(this: FoveaStore, projectId: string | null, isolate = false, worktree: { path: string; branch: string } | null = null): Promise<boolean> {
    if (isolate && worktree) return false;
    if (worktree && !projectId) return false;
    if (this.workbench.workspaceDirty()) {
      this.showNotice(t("workspace.unsavedBlock"));
      return false;
    }
    const conversationId = this.conversationId();
    if (!conversationId) {
      batch(() => {
        this.draftProjectId.set(projectId);
        this.draftIsolateWorktree.set(Boolean(projectId) && isolate);
        this.draftWorktree.set(projectId && worktree ? worktree : null);
        this.draftReferences.update((items) => projectId ? items.filter((item) => item.projectId !== projectId) : []);
      });
      this.workbench.syncWorkspaceOwner();
      return true;
    }
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    try {
      const references = this.effectiveReferences().filter((item) => item.projectId !== projectId);
      const raw = await client.rpc<unknown>("conversations.bindProject", {
        workspaceId: home,
        conversationId,
        workspaceGeneration: this.conversation()?.workspaceGeneration ?? 0,
        projectId,
        isolate: Boolean(projectId) && isolate,
        ...(projectId && worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
        referenceProjects: projectId ? references : [],
      });
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.applyScope(conversationId, raw);
      this.workbench.syncWorkspaceOwner();
      return true;
    } catch (error) {
      if (client === this.client) {
        this.showNotice(t("store.failed.bindProject", { message: messageOf(error) }));
      }
      return false;
    }
  }
,
  async setReferenceProjects(this: FoveaStore, references: ProjectReference[]): Promise<boolean> {
    const primary = this.effectiveProject();
    const unique = new Set<string>();
    for (const entry of references) {
      if (unique.has(entry.projectId) || entry.projectId === primary?.id || !this.projects().some((p) => p.id === entry.projectId)) return false;
      unique.add(entry.projectId);
    }
    const normalized = references.slice();
    if (!primary) {
      if (normalized.length) this.showNotice(t("store.referencesNeedProject"));
      return normalized.length === 0;
    }
    const conversationId = this.conversationId();
    if (!conversationId) {
      this.draftReferences.set(normalized);
      return true;
    }
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    const worktree = this.effectiveWorktree();
    try {
      const raw = await client.rpc<unknown>("conversations.bindProject", {
        workspaceId: home,
        conversationId,
        workspaceGeneration: this.conversation()?.workspaceGeneration ?? 0,
        projectId: primary.id,
        isolate: false,
        ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch ?? "" } : {}),
        referenceProjects: normalized,
      });
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.applyScope(conversationId, raw);
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(t("store.failed.bindProject", { message: messageOf(error) }));
      return false;
    }
  }
,
  async switchGitBranch(this: FoveaStore, branch: string): Promise<boolean> {
    const draft = this.draftWorktree();
    if (!await this.workbench.switchGitBranch(branch)) return false;
    if (!this.conversationId() && draft && draft === this.draftWorktree()) this.draftWorktree.set({ ...draft, branch });
    await this.workbench.loadContextOptions();
    return true;
  }

,
  async loadWorkspaceContextOptions(this: FoveaStore): Promise<void> {
    this.workbench.syncWorkspaceOwner();
    if (this.connection() !== "online" || !this.agent() || !this.effectiveProject()) return;
    await this.workbench.loadContextOptions();
  }
,
  async chooseModel(this: FoveaStore, agentId: string, model: string | null): Promise<boolean> {
    const workspace = this.workspaceId();
    const id = this.conversationId();
    const key = this.draftKey();
    if (!workspace || !key || model === "" || !this.agents().some((item) => item.id === agentId)) return false;
    const changed = agentId !== this.selectedAgentId();
    if (id && !await this.bindAgentScope(id, {agentId, model})) return false;
    if (workspace !== this.workspaceId() || key !== this.draftKey()) return false;
    batch(() => {
      if (changed) {
        const selections = {...this.agentConfig()};
        const modes = {...this.agentMode()};
        delete selections[key];
        delete modes[key];
        this.prefs.agentConfigByConversation = selections;
        this.prefs.agentModeByConversation = modes;
        this.agentConfig.set(selections);
        this.agentMode.set(modes);
      }
      this.agentSelection.set(agentId);
      this.prefs.agentByConversation[key] = agentId;
      if (!id) this.draftModel.set(model);
    });
    this.workbench.syncWorkspaceOwner();
    this.touch();
    return true;
  },
  async setModel(this: FoveaStore, model: string | null): Promise<boolean> {
    const clean = model?.trim() ? model.trim() : null;
    const conversationId = this.conversationId();
    if (!conversationId) {
      this.draftModel.set(clean);
      return true;
    }
    return this.bindAgentScope(conversationId, { model: clean });
  }

  // ------------------------------------------------------------ projects/agents

,
  async createProject(this: FoveaStore, name: string, path: string): Promise<ProjectInfo | null> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return null;
    try {
      const raw = await client.rpc<unknown>("projects.create", {
        workspaceId: home,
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

,
  async deleteProject(this: FoveaStore, projectId: string): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    try {
      await client.rpc<unknown>("projects.delete", { workspaceId: home, projectId });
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

,
  async saveAgent(this: FoveaStore, input: {
    id?: string;
    name: string;
    executable: string;
    args: string[];
    projectId: string | null;
    model: string | null;
  }): Promise<AgentInfo | null> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return null;
    try {
      const params: Record<string, unknown> = {
        workspaceId: home,
        name: input.name.trim(),
        executable: input.executable.trim(),
        args: input.args,
        projectId: input.projectId,
        model: input.model?.trim() ? input.model.trim() : null,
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
      this.agentIntegrations.update((all) => {
        if (!(agent.id in all)) return all;
        const next = { ...all };
        delete next[agent.id];
        return next;
      });
      this.modelCatalog.invalidate(agent.id);
      this.capabilities.deleteAgent(home, agent.id);
      this.persistCapabilities();
      this.pauseStaleQueued(home);
      this.workbench.syncWorkspaceOwner();
      return agent;
    } catch (error) {
      this.showNotice(t("store.failed.saveAgent", { message: messageOf(error) }));
      return null;
    }
  }

,
  async deleteAgent(this: FoveaStore, agentId: string): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    try {
      const removed = this.agents().find((agent) => agent.id === agentId);
      await client.rpc<unknown>("agents.delete", { workspaceId: home, agentId });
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
      this.agentIntegrations.update((all) => {
        if (!(agentId in all)) return all;
        const next = { ...all };
        delete next[agentId];
        return next;
      });
      this.modelCatalog.invalidate(agentId);
      this.modelCatalog.removeFavorites(agentId);
      if (this.defaultAgents()[home] === agentId) {
        const next = {...this.defaultAgents()};
        delete next[home];
        this.defaultAgents.set(next);
        this.prefs.defaultAgentByWorkspace = next;
      }
      this.capabilities.deleteAgent(home, agentId);
      this.persistCapabilities();
      this.pauseStaleQueued(home);
      if (this.selectedAgentId() === agentId) this.agentSelection.set(null);
      this.workbench.syncWorkspaceOwner();
      return true;
    } catch (error) {
      this.showNotice(t("store.failed.deleteAgent", { message: messageOf(error) }));
      return false;
    }
  }

  /** Scans PATH for known ACP adapters the user can add as Agents. */
,
  async discoverAgents(this: FoveaStore): Promise<void> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home || this.detectingAgents()) return;
    this.detectingAgents.set(true);
    try {
      const raw = await client.rpc<unknown>("agents.discover", { workspaceId: home });
      if (client !== this.client) return;
      if (!Array.isArray(raw)) throw new Error("agents.discover response invalid");
      this.detectedAgents.set(parseDetectedAgents(raw));
    } catch (error) {
      if (client === this.client) {
        this.showNotice(t("store.failed.discoverAgents", { message: messageOf(error) }));
      }
    } finally {
      if (client === this.client) this.detectingAgents.set(false);
    }
  }

  /**
   * Detects installed ACP adapters and configures the missing ones for this
   * Home automatically, so a fresh install is ready to prompt without setup.
   */
,
  discoveryKey(this: FoveaStore, workspaceId: string, name: string, executable: string): string {
    return `${workspaceId}::${name.trim().toLowerCase()}::${executable.replace(/\\/g, "/").trim().toLowerCase()}`;
  }

,
  async autoProvisionAgents(this: FoveaStore,
    client: FoveaClient,
    workspaceId: string,
    session: number,
  ): Promise<void> {
    if (this.provisioningAgents.has(workspaceId)) return;
    this.provisioningAgents.add(workspaceId);
    try {
    let found: DetectedAgent[];
    try {
      const raw = await client.rpc<unknown>("agents.discover", { workspaceId });
      found = parseDetectedAgents(raw);
    } catch (error) {
      if (session === this.session && client === this.client && workspaceId === this.workspaceId()) {
        this.showNotice(t("store.failed.discoverAgents", { message: messageOf(error) }));
      }
      return;
    }
    const current = () =>
      session === this.session && client === this.client && workspaceId === this.workspaceId();
    if (!current()) return;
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
      if (exists || this.dismissedAgents.has(this.discoveryKey(workspaceId, item.name, item.executable))) {
        continue;
      }
      try {
        const created = await client.rpc<unknown>("agents.create", {
          workspaceId,
          name: item.name,
          executable: item.executable,
          args: item.args,
          projectId: this.projects().length === 1 ? this.projects()[0].id : null,
          model: null,
        });
        if (!current()) return;
        const agent = toAgent(created);
        if (!agent) continue;
        this.agents.update((list) => [...list, agent]);
        if (this.selectedAgentId() === null) {
          this.agentSelection.set(this.resolveStoredAgent(workspaceId, null));
        }
      } catch (error) {
        this.showNotice(t("store.failed.saveAgent", { message: messageOf(error) }));
      }
    }
    if (current()) this.workbench.syncWorkspaceOwner();
    } finally {
      this.provisioningAgents.delete(workspaceId);
    }
  }

  /** Checks that a configured Project directory still exists. */
,
  async probeProject(this: FoveaStore, projectId: string): Promise<ProjectProbe | null> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return null;
    let probe: ProjectProbe;
    try {
      const raw = await client.rpc<unknown>("projects.probe", { workspaceId: home, projectId });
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
,
  async probeAgent(this: FoveaStore, agentId: string): Promise<AgentProbe | null> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return null;
    let probe: AgentProbe;
    try {
      const raw = await client.rpc<unknown>("agents.probe", { workspaceId: home, agentId });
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

,
  async loadAgentIntegrations(this: FoveaStore, agentId: string): Promise<AgentIntegrations | null> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return null;
    const profile = this.agents().find((item: AgentInfo) => item.id === agentId);
    if (!profile) return null;
    let result: AgentIntegrations;
    try {
      const raw = await client.rpc<unknown>("agents.integrations", { workspaceId: home, agentId });
      if (client !== this.client || home !== this.workspaceId()) return null;
      result = toAgentIntegrations(raw, agentId);
    } catch (error) {
      if (client !== this.client || home !== this.workspaceId()) return null;
      result = { agentId, adapter: null, mcpServers: [], skills: [], detail: messageOf(error) };
    }
    if (!this.agents().includes(profile)) return null;
    this.agentIntegrations.update((all) => ({ ...all, [agentId]: result }));
    return result;
  }

  // ---------------------------------------------------------- conversations

  /** Renames a branch; the server validates title bounds and updates storage. */
,
  async renameConversation(this: FoveaStore, conversationId: string, title: string): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    const clean = title.trim();
    if (!clean) {
      this.showNotice(t("store.branchTitleRequired"));
      return false;
    }
    try {
      const raw = await client.rpc<unknown>("conversations.rename", {
        workspaceId: home,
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

,
  async selectConversation(this: FoveaStore, conversationId: string): Promise<void> {
    if (conversationId === this.conversationId()) return;
    await this.openConversation(conversationId, { initial: false });
  }

,
  async openConversation(this: FoveaStore,
    targetId: string | null,
    options: { initial: boolean; session?: number },
  ): Promise<void> {
    const session = options.session ?? this.session;
    const home = this.workspaceId();
    const previousKey = this.key();
    if (previousKey) {
      this.markSeen(previousKey);
    }
    this.draftTitle.set("");
    this.draftParentId.set(null);
    this.draftContextIds.set([]);
    this.draftProjectId.set(null);
    this.draftIsolateWorktree.set(false);
    this.draftWorktree.set(null);
    this.draftReferences.set([]);
    this.draftModel.set(null);
    this.conversationId.set(targetId);
    this.reentry.set(null);
    this.restoreAgentSelection(home, home && targetId ? conversationKey(home, targetId) : null);
    this.workbench.syncWorkspaceOwner();
    if (!home || !targetId) {
      this.touch();
      return;
    }
    const key = conversationKey(home, targetId);
    const conversation = this.conversations().find((item) => item.id === targetId) ?? null;
    this.prefs.lastConversationByWorkspace[home] = targetId;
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

,
  markSeen(this: FoveaStore, key: string): void {
    const count = this.messages()[key]?.length ?? 0;
    this.prefs.seenCounts[key] = count;
  }

,
  clearReentry(this: FoveaStore): void {
    const current = this.reentry();
    if (!current) return;
    const total = this.messages()[current.key]?.length ?? current.total;
    this.prefs.seenCounts[current.key] = total;
    this.reentry.set(null);
    this.touch();
  }

,
  async refreshConversationScope(this: FoveaStore, conversationId: string): Promise<void> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return;
    try {
      const raw = await client.rpc<unknown>("conversations.scope", { workspaceId: home, conversationId });
      if (client !== this.client || home !== this.workspaceId()) return;
      const found = toScopeFields(raw);
      const current = this.conversations().find((item) => item.id === conversationId);
      if (!current || (found.workspaceGeneration ?? 0) <= (current.workspaceGeneration ?? 0)) return;
      this.applyScope(conversationId, found);
      if (this.conversationId() === conversationId) this.workbench.syncWorkspaceOwner();
    } catch (error) {
      if (client === this.client) this.showNotice(messageOf(error));
    }
  }
,
  async loadRuns(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(workspaceId, conversationId);
    const version = (this.runHistoryVersion[key] ?? 0) + 1;
    this.runHistoryVersion[key] = version;
    try {
      const page = await this.fetchRunPage(client, workspaceId, conversationId);
      if (
        session !== this.session ||
        client !== this.client ||
        this.runHistoryVersion[key] !== version
      ) {
        return;
      }
      if (this.workspaceId() !== workspaceId) return;
      this.applyLatestRuns(key, workspaceId, conversationId, page);
      if (this.branchHistoryErrors()[key]) {
        const errors = { ...this.branchHistoryErrors() };
        delete errors[key];
        this.branchHistoryErrors.set(errors);
      }
    } catch (error) {
      if (session !== this.session || client !== this.client || this.workspaceId() !== workspaceId ||
          this.runHistoryVersion[key] !== version) return;
      const message = messageOf(error);
      this.branchHistoryErrors.set({ ...this.branchHistoryErrors(), [key]: message });
      if (this.conversationId() === conversationId) this.showNotice(message);
    }
  }

,
  async loadOlderHistory(this: FoveaStore): Promise<boolean> {
    const home = this.workspaceId();
    const conversation = this.conversationId();
    if (!home || !conversation) return false;
    const [messages, runs] = await Promise.all([
      this.loadOlderMessages(home, conversation),
      this.loadOlderRuns(home, conversation),
    ]);
    return messages || runs;
  }

,
  hasOlderMessages(this: FoveaStore, conversationId?: string | null): boolean {
    const key = this.key(null, conversationId);
    if (!key) return false;
    const state = this.messageHistory()[key];
    return Boolean(state?.hasMore && state.before !== null);
  }

,
  hasOlderRuns(this: FoveaStore, conversationId?: string | null): boolean {
    const key = this.key(null, conversationId);
    if (!key) return false;
    const state = this.runHistory()[key];
    return Boolean(state?.hasMore && state.before !== null);
  }

,
  async loadOlderMessages(this: FoveaStore,
    workspaceId?: string | null,
    conversationId?: string | null,
    session = this.session,
  ): Promise<boolean> {
    const home = workspaceId ?? this.workspaceId();
    const conversation = conversationId ?? this.conversationId();
    const client = this.client;
    if (!client || !home || !conversation) return false;
    const key = conversationKey(home, conversation);
    const state = this.messageHistory()[key];
    if (!state || !state.hasMore || state.before === null || state.loading) return false;
    const version = (this.historyVersion[key] ?? 0) + 1;
    this.historyVersion[key] = version;
    this.messageHistory.update((all) => ({
      ...all,
      [key]: { ...state, loading: true },
    }));
    try {
      const page = await this.fetchMessagePage(client, home, conversation, state.before);
      if (
        session !== this.session ||
        client !== this.client ||
        this.historyVersion[key] !== version
      ) {
        return false;
      }
      const { messages: older, refs } = this.parseMessageItems(page.items);
      const current = this.messages()[key] ?? [];
      const merged = prependOlder(older, current);
      batch(() => {
        this.messages.update((all) => ({ ...all, [key]: merged }));
        this.messageHistory.update((all) => ({
          ...all,
          [key]: { before: page.before, hasMore: page.hasMore, loading: false },
        }));
      });
      for (const ref of refs) {
        this.requestMessageContent(home, conversation, ref.messageId);
      }
      return older.length > 0;
    } catch (error) {
      if (
        session === this.session &&
        client === this.client &&
        this.historyVersion[key] === version
      ) {
        this.messageHistory.update((all) => {
          const current = all[key];
          return current ? { ...all, [key]: { ...current, loading: false } } : all;
        });
        this.observeTransport(messageOf(error));
        this.showNotice(t("store.failed.readMessages", { message: messageOf(error) }));
      }
      return false;
    }
  }

,
  async loadOlderRuns(this: FoveaStore,
    workspaceId?: string | null,
    conversationId?: string | null,
    session = this.session,
  ): Promise<boolean> {
    const home = workspaceId ?? this.workspaceId();
    const conversation = conversationId ?? this.conversationId();
    const client = this.client;
    if (!client || !home || !conversation) return false;
    const key = conversationKey(home, conversation);
    const state = this.runHistory()[key];
    if (!state || !state.hasMore || state.before === null || state.loading) return false;
    const version = (this.runHistoryVersion[key] ?? 0) + 1;
    this.runHistoryVersion[key] = version;
    this.runHistory.update((all) => ({
      ...all,
      [key]: { ...state, loading: true },
    }));
    try {
      const page = await this.fetchRunPage(client, home, conversation, state.before);
      if (
        session !== this.session ||
        client !== this.client ||
        this.runHistoryVersion[key] !== version
      ) {
        return false;
      }
      const { runs: older, refs } = this.parseRunItems(page.items);
      const current = this.persistedRuns()[key] ?? [];
      const merged = prependOlder(older, current);
      batch(() => {
        this.persistedRuns.update((all) => ({ ...all, [key]: merged }));
        this.runHistory.update((all) => ({
          ...all,
          [key]: { before: page.before, hasMore: page.hasMore, loading: false },
        }));
      });
      for (const ref of refs) {
        this.requestRunContent(home, conversation, ref.runId);
      }
      return older.length > 0;
    } catch {
      if (
        session === this.session &&
        client === this.client &&
        this.runHistoryVersion[key] === version
      ) {
        this.runHistory.update((all) => {
          const current = all[key];
          return current ? { ...all, [key]: { ...current, loading: false } } : all;
        });
      }
      return false;
    }
  }

,
  async ensureMessageLoaded(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    messageId: string,
    session = this.session,
  ): Promise<boolean> {
    const key = conversationKey(workspaceId, conversationId);
    if (!this.messages()[key]) {
      await this.refreshMessages(workspaceId, conversationId, session);
    }
    for (let guard = 0; guard < 10_000; guard += 1) {
      const list = this.messages()[key];
      if (list?.some((message) => message.id === messageId)) return true;
      if (session !== this.session) return false;
      const state = this.messageHistory()[key];
      if (!state || !state.hasMore || state.before === null) return false;
      const progressed = await this.loadOlderMessages(workspaceId, conversationId, session);
      if (!progressed) {
        return this.messages()[key]?.some((message) => message.id === messageId) ?? false;
      }
    }
    return this.messages()[key]?.some((message) => message.id === messageId) ?? false;
  }

  /** Reattaches to every active run in the daemon after a window/app reload. */
,
  async attachActiveRuns(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    let raw: unknown;
    try {
      raw = await client.rpc<unknown>("runs.active", { workspaceId, conversationId });
    } catch {
      return;
    }
    if (session !== this.session || client !== this.client) return;
    const list = Array.isArray(raw) ? raw : [];
    for (const item of list) {
      const parsed = parseActiveRun(item, {
        workspaceId,
        agentName: (agentId) =>
          this.agents().find((agent) => agent.id === agentId)?.name ?? agentId,
        now: this.now(),
      });
      if (!parsed || this.runRuntime.get(parsed.run.id)) continue;
      const { run, seq } = parsed;
      const owner =
        this.conversations().find((entry) => entry.id === run.conversationId) ?? null;
      this.runRuntime.put(run);
      this.runCapabilityKeys.set(
        run.id,
        this.capabilityKeyForRun(
          run.workspaceId,
          run.conversationId,
          run.agentId,
          workspaceScopeOf(owner),
        ),
      );
      this.runtime.resumeRun(run.id, seq);
    }
  }

,
  async refreshMessages(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(workspaceId, conversationId);
    const version = (this.refreshVersion[key] ?? 0) + 1;
    this.refreshVersion[key] = version;
    this.historyVersion[key] = (this.historyVersion[key] ?? 0) + 1;
    try {
      const page = await this.fetchMessagePage(client, workspaceId, conversationId);
      if (session !== this.session || this.refreshVersion[key] !== version) return;
      this.applyLatestMessages(key, workspaceId, conversationId, page);
    } catch (error) {
      if (session !== this.session) return;
      this.observeTransport(messageOf(error));
      this.showNotice(t("store.failed.readMessages", { message: messageOf(error) }));
    }
  }

  /** Creates a blank line or a fork; `null` when the request failed. */
,
  async createConversation(this: FoveaStore, input: {
    title: string;
    parentId?: string | null;
    messageIds?: string[];
    scope?: {
      agentId: string;
      projectId: string | null;
      isolate: boolean;
      worktree?: { path: string; branch: string } | null;
      references?: ProjectReference[];
      model: string | null;
    };
  }): Promise<Conversation | null> {
    const client = this.client;
    const home = this.workspaceId();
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
      const params: Record<string, unknown> = { workspaceId: home, title };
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
      };
      let bound = true;
      if (scope.agentId) {
        bound = await this.applyNewScope(conversation.id, scope.agentId, {
          projectId: scope.projectId,
          isolate: scope.isolate,
          worktree: scope.worktree,
          references: scope.references,
          model: scope.model,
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
,
  beginBranch(this: FoveaStore, messageId?: string | null): void {
    const parent = this.conversationId();
    const home = this.workspaceId();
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
      this.draftTitle.set("");
      this.draftParentId.set(parent);
      this.draftContextIds.set(contextIds);
      this.draftProjectId.set(null);
      this.draftIsolateWorktree.set(false);
      this.draftWorktree.set(null);
      this.draftReferences.set([]);
      this.draftModel.set(null);
      this.conversationId.set(null);
      this.agentSelection.set(chosen);
      this.reentry.set(null);
    });
    this.workbench.syncWorkspaceOwner();
    if (chosen) {
      this.prefs.agentByConversation[slot] = chosen;
      this.touch();
    }
  }

,
  parentOf(this: FoveaStore, conversationId?: string): Conversation | null {
    const conversation = conversationId
      ? this.conversations().find((item) => item.id === conversationId) ?? null
      : this.conversation();
    if (!conversation?.parentId) return null;
    return this.conversations().find((item) => item.id === conversation.parentId) ?? null;
  }

,
  async loadBranchContext(this: FoveaStore, conversation: Conversation, session: number): Promise<void> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home || !conversation.parentId) return;
    const parent = this.conversations().find((item) => item.id === conversation.parentId) ?? null;
    const wantedIds = conversation.contextMessageIds;
    try {
      const found = new Map<string, ChatMessage>();
      const wanted = new Set(wantedIds);
      let before: string | null = null;
      for (let guard = 0; guard < 10_000 && found.size < wanted.size; guard += 1) {
        const page = await this.fetchMessagePage(
          client,
          home,
          conversation.parentId,
          before,
        );
        if (session !== this.session) return;
        const { messages: pageMessages, refs } = this.parseMessageItems(page.items);
        const refIds = new Set(refs.map((ref) => ref.messageId));
        for (const message of pageMessages) {
          if (!wanted.has(message.id) || found.has(message.id)) continue;
          if (refIds.has(message.id)) {
            const text = await this.fetchMessageContent(
              client,
              home,
              conversation.parentId,
              message.id,
            );
            if (session !== this.session) return;
            found.set(message.id, { ...message, text });
          } else {
            found.set(message.id, message);
          }
        }
        if (found.size >= wanted.size || !page.hasMore || page.before === null) break;
        if (page.before === before) break;
        before = page.before;
      }
      const { picked, missing } = contextMessages([...found.values()], wantedIds);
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
,
  async refreshAttention(this: FoveaStore, workspaceId?: string | null, session = this.session): Promise<boolean> {
    const client = this.client;
    const home = workspaceId ?? this.workspaceId();
    if (!client || !home || session !== this.session) return false;
    const version = ++this.attentionVersion;
    try {
      const raw = await client.rpc<unknown>("attention.list", { workspaceId: home });
      if (session !== this.session || version !== this.attentionVersion) return false;
      if (this.workspaceId() !== home) return false;
      const snapshot = toAttention(raw);
      if (!snapshot || snapshot.workspaceId !== home) throw new Error(t("store.invalidAttention"));
      batch(() => {
        this.attention.set(snapshot);
        this.attentionError.set(null);
      });
      return true;
    } catch (error) {
      if (session !== this.session || version !== this.attentionVersion) return false;
      if (this.workspaceId() !== home) return false;
      this.attentionError.set(messageOf(error));
      return false;
    }
  }

,
  horizon(this: FoveaStore): AttentionHorizon | null {
    return this.attention()?.horizon ?? null;
  }

,
  async setHorizon(this: FoveaStore,
    returnAt: string,
    reserveSeconds?: number,
    intent?: string | null,
  ): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    const params: Record<string, unknown> = { workspaceId: home, returnAt };
    if (reserveSeconds !== undefined) params.reserveSeconds = reserveSeconds;
    if (intent !== undefined) params.intent = intent;
    try {
      const raw = await client.rpc<unknown>("attention.horizon.set", params);
      const horizon = toHorizon(raw);
      if (!horizon || horizon.workspaceId !== home) throw new Error(t("store.invalidHorizon"));
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.attentionVersion++;
      const current = this.attention();
      if (current && current.workspaceId === home) {
        this.attention.set({ ...current, horizon });
      } else {
        await this.refreshAttention(home);
      }
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(messageOf(error));
      return false;
    }
  }

,
  async clearHorizon(this: FoveaStore): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    try {
      await client.rpc<unknown>("attention.horizon.clear", { workspaceId: home });
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.attentionVersion++;
      const current = this.attention();
      if (current && current.workspaceId === home) {
        this.attention.set({ ...current, horizon: null });
      }
      return true;
    } catch (error) {
      if (client === this.client) this.showNotice(messageOf(error));
      return false;
    }
  }

,
  recordAttentionAction(this: FoveaStore, bucketKey: string, action: AttentionHistoryAction, elapsedSeconds?: number): void {
    this.preferences.recordAttentionAction(bucketKey, action, elapsedSeconds);
  }

,
  setAttentionBudgetSeconds(this: FoveaStore, seconds: number): void {
    this.preferences.setAttentionBudgetSeconds(seconds);
  }

,
  findInstruction(this: FoveaStore, instructionId: string): InstructionView | null {
    return findInstruction(this.attention(), instructionId);
  }

  /** Creates a conditional directive through fovead; authority and acceptance stay server-side. */
,
  async createInstruction(this: FoveaStore, input: InstructionCreateInput): Promise<InstructionResult> {
    const client = this.client;
    const home = this.workspaceId();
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
    const params: Record<string, unknown> = { workspaceId: home, title, acceptanceCriteria: criteria };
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
      const instruction = toInstruction(rawInstruction);
      if (!instruction) throw new Error(t("store.invalidDirective"));
      this.applyInstruction(home, instruction);
      await this.refreshAttention(home);
      return { instruction, error: null };
    } catch (error) {
      return { instruction: null, error: messageOf(error) };
    }
  }

  /** Cancels an active directive only when fovead lists `cancel` as an available action. */
,
  async cancelInstruction(this: FoveaStore, instructionId: string, reason?: string): Promise<InstructionResult> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return { instruction: null, error: t("store.connectToCancelDirective") };
    const params: Record<string, unknown> = { workspaceId: home, instructionId };
    const cleanReason = reason?.trim();
    if (cleanReason) params.reason = cleanReason;
    try {
      const raw = await client.rpc<unknown>("instructions.cancel", params);
      const rawInstruction =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>).instruction : null;
      const instruction = toInstruction(rawInstruction);
      if (!instruction) throw new Error(t("store.invalidDirective"));
      this.applyInstruction(home, instruction);
      void client
        .rpc("attention.receipt.put", {
          workspaceId: home,
          instructionId,
          action: "cancel",
          version: instruction.specVersion,
        })
        .then(() => this.loadAttentionReceipts?.())
        .catch(() => undefined);
      await this.refreshAttention(home);
      return { instruction, error: null };
    } catch (error) {
      return { instruction: null, error: messageOf(error) };
    }
  }

,
  applyInstruction(this: FoveaStore, workspaceId: string, instruction: InstructionView): void {
    const current = this.attention();
    if (!current || current.workspaceId !== workspaceId) return;
    this.attention.set(withInstruction(current, instruction));
  }

  // -------------------------------------------------------- branch merges

,
  latestAssistant(this: FoveaStore, conversationId?: string | null): ChatMessage | null {
    const id = conversationId ?? this.conversationId();
    const home = this.workspaceId();
    if (!home || !id) return null;
    const messages = this.messagesFor(home, id);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.role === "assistant" && message.text.trim().length > 0) return message;
    }
    return null;
  }

  /** Persisted run snapshots for a conversation (tool/plan history). */
,
  persistedRunsFor(this: FoveaStore, conversationId?: string | null): PersistedRun[] {
    const key = this.key(null, conversationId);
    return key ? this.persistedRuns()[key] ?? [] : [];
  }

  /** Persisted merges into this conversation (never merges made by other branches). */
,
  mergesFor(this: FoveaStore, conversationId?: string | null): ConversationMerge[] {
    const id = conversationId ?? this.conversationId();
    const key = this.key(null, id);
    if (!key || !id) return [];
    return (this.merges()[key] ?? []).filter((merge) => merge.targetId === id);
  }

,
  async loadMerges(this: FoveaStore,
    workspaceId: string,
    conversationId: string,
    session = this.session,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    const key = conversationKey(workspaceId, conversationId);
    const version = (this.mergeVersion[key] ?? 0) + 1;
    this.mergeVersion[key] = version;
    try {
      const raw = await client.rpc<unknown>("conversations.merges", { workspaceId, conversationId });
      if (session !== this.session || this.mergeVersion[key] !== version) return;
      const list = toMergeList(raw);
      if (!list) throw new Error("Invalid merge list");
      this.merges.update((all) => ({ ...all, [key]: list }));
    } catch (error) {
      if (session === this.session && this.mergeVersion[key] === version && this.workspaceId() === workspaceId) {
        this.showNotice(t("store.failed.loadMerges", { message: messageOf(error) }));
      }
    }
  }

  /** Records a branch merge through fovead; failures are returned verbatim, never faked. */
,
  async mergeConversation(this: FoveaStore, input: {
    sourceId: string;
    targetId: string;
    summary: string;
    messageIds?: string[];
  }): Promise<MergeResult> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return { merge: null, error: t("store.connectToMerge") };
    const summary = input.summary.trim();
    if (!summary) return { merge: null, error: t("store.mergeSummaryRequired") };
    try {
      const params: Record<string, unknown> = {
        workspaceId: home,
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

,
  persistCapabilities(this: FoveaStore): void {
    this.prefs.agentCapabilities = this.capabilities.toCache();
    this.touch();
  }

,
  handleRunEvent(this: FoveaStore, event: RunEvent): void {
    const owner = this.runRuntime.get(event.id);
    if (owner && "seq" in event && event.seq === 1 && owner.workspaceId === this.workspaceId() && this.conversations().find((item) => item.id === owner.conversationId)?.projectId) void this.refreshConversationScope(owner.conversationId);
    const outcome = this.runRuntime.applyEvent(event);
    if (!outcome || outcome.kind === "updated") return;
    if (outcome.kind === "commands") {
      const key = this.runCapabilityKeys.get(outcome.run.id) ?? null;
      if (key) {
        this.capabilities.setCommands(key, outcome.commands);
        this.persistCapabilities();
      }
      return;
    }
    if (outcome.kind === "config") {
      const key = this.runCapabilityKeys.get(outcome.run.id) ?? null;
      if (key) {
        const config = outcome.event;
        if (key === this.currentCapabilityKey(outcome.run.agentId)) this.modelCatalog.invalidate(outcome.run.agentId);
        this.capabilities.setConfig(key, {
          current: config.current,
          models: config.models.map((choice) => ({
            value: choice.value,
            name: choice.name,
          })),
          options: config.configs.map((option) => ({
            id: option.id,
            name: option.name,
            current: option.current,
            values: option.values.map((choice) => ({
              value: choice.value,
              name: choice.name,
            })),
          })),
          mode: config.mode,
          modes: config.modes.map((mode) => ({
            id: mode.id,
            name: mode.name,
            description: mode.description,
          })),
        });
        this.persistCapabilities();
      }
      return;
    }
    if (outcome.kind === "permission") {
      this.notify(
        t("notify.permissionTitle"),
        outcome.prompt.title,
        `permission:${outcome.prompt.requestId}`,
      );
      return;
    }
    this.finishRun(outcome.run, outcome.error);
  }

,
  finishRun(this: FoveaStore, run: Run, error: string | null): void {
    this.runCapabilityKeys.delete(run.id);
    const key = conversationKey(run.workspaceId, run.conversationId);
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
    void this.refreshMessages(run.workspaceId, run.conversationId).then(async () => {
      await this.refreshDaemonQueue(run.workspaceId, run.conversationId);
      if (this.queuedFor(run.conversationId).some((item) => !item.paused)) {
        this.watchDaemonQueue(run.workspaceId, run.conversationId);
      }
    });
    void this.loadRuns(run.workspaceId, run.conversationId);
    // A completed (or failed) turn may change what needs attention.
    void this.refreshAttention(run.workspaceId);
    const title =
      this.conversations().find((item) => item.id === run.conversationId)?.title ??
      t("common.conversation");
    const outcome = error
      ? t("run.failedWith", { error: [...error].slice(0, 160).join("") })
      : t("run.completed");
    // A declared horizon already owns when results are worth surfacing.
    if (!this.horizon()) this.notify(t("notify.runTitle"), `${title} · ${outcome}`, `run:${run.id}`);
  }

,
  queuedTarget(this: FoveaStore,
    item: QueuedPrompt,
    options: { allowDrift?: boolean } = {},
  ): { ok: true; target: QueuedPromptTarget } | { ok: false; reason: string } {
    const workspaceId = item.target.workspaceId;
    if (workspaceId !== this.workspaceId()) return { ok: true, target: item.target };
    const conversation = this.conversations().find(
      (entry) => entry.id === item.target.conversationId,
    );
    if (!conversation) return { ok: false, reason: "conversation-missing" };
    const agentId = this.currentAgentIdForConversation(workspaceId, conversation);
    if (!agentId) return { ok: false, reason: "agent-missing" };
    const agent = this.agents().find((entry) => entry.id === agentId);
    if (!agent) return { ok: false, reason: "agent-missing" };
    const capability = this.capabilityConfigForConversation(
      workspaceId,
      conversation,
      agentId,
    );
    const target = this.buildPromptTarget({
      workspaceId,
      conversation,
      agentId,
      agentName: agent.name,
      capability,
      frozenConfig: item.target.config,
      frozenMode: item.target.mode,
    });
    const changed = diffPromptTarget(item.target, target);
    if (changed && !options.allowDrift) {
      return { ok: false, reason: `target-changed:${changed}` };
    }
    return { ok: true, target };
  }

,
  pauseStaleQueued(this: FoveaStore,
    workspaceId: string | null = this.workspaceId(),
    conversationId?: string | null,
  ): void {
    if (!workspaceId) return;
    for (const { item } of this.promptQueue.all()) {
      if (item.paused || item.target.workspaceId !== workspaceId) continue;
      if (conversationId && item.target.conversationId !== conversationId) continue;
      const check = this.queuedTarget(item);
      if (!check.ok) {
        this.promptQueue.pause(item.id, check.reason);
        const client = this.client;
        if (client) void client.rpc("queue.pause", { workspaceId, id: item.id, reason: check.reason }).catch(() => undefined);
      }
    }
  }

,
  queuedFor(this: FoveaStore, conversationId?: string | null): QueuedPrompt[] {
    const key = this.key(null, conversationId);
    return key ? this.promptQueue.items(key) : [];
  }

,
  removeQueued(this: FoveaStore, id: string): void {
    const removed = this.promptQueue.remove(id);
    const client = this.client;
    if (!removed || !client) return;
    void client.rpc("queue.remove", { workspaceId: removed.item.target.workspaceId, id }).catch((error) => {
      if (client !== this.client) return;
      this.promptQueue.prepend(removed.key, removed.item);
      this.showNotice(messageOf(error));
    });
  }

  /** Explicit resume re-freezes the target in the daemon; automatic dispatch never changes it. */
,
  async sendQueued(this: FoveaStore, id: string): Promise<SendOutcome> {
    const found = this.promptQueue.find(id);
    const client = this.client;
    if (!found || !client) return "ignored";
    const { item } = found;
    if (this.runRuntime.hasConversation(item.target.workspaceId, item.target.conversationId)) {
      return "busy";
    }
    const check = this.queuedTarget(item, { allowDrift: true });
    if (!check.ok) {
      this.promptQueue.pause(item.id, check.reason);
      return "ignored";
    }
    if (!item.paused) return "queued";
    const params = this.queueRpcParams({ ...item, target: check.target });
    try {
      await client.rpc("queue.resume", params);
      if (client !== this.client) return "ignored";
      if (this.horizon()) void this.refreshAttention(check.target.workspaceId);
      this.promptQueue.remove(item.id);
      this.watchDaemonQueue(check.target.workspaceId, check.target.conversationId);
      return "prompted";
    } catch (error) {
      if (client === this.client) this.showNotice(messageOf(error));
      return "ignored";
    }
  }

,
  queueRpcParams(this: FoveaStore, item: QueuedPrompt): Record<string, unknown> {
    const request = buildPromptRequest(item.id, item.target, item.text);
    const { type: _type, ...params } = request;
    return params as unknown as Record<string, unknown>;
  }

,
  enqueueOnDaemon(this: FoveaStore, item: QueuedPrompt): void {
    const client = this.client;
    if (!client) return;
    this.pendingQueueAcks.add(item.id);
    void client.rpc("queue.enqueue", this.queueRpcParams(item)).then(
      () => {
        this.pendingQueueAcks.delete(item.id);
        if (client === this.client) {
          void this.refreshDaemonQueue(item.target.workspaceId, item.target.conversationId);
          this.watchDaemonQueue(item.target.workspaceId, item.target.conversationId);
        }
      },
      (error) => {
        this.pendingQueueAcks.delete(item.id);
        if (client !== this.client) return;
        this.promptQueue.remove(item.id);
        this.showNotice(messageOf(error));
      },
    );
  }

  /** Reconciles displayed pending work with durable daemon ownership. */
,
  async refreshDaemonQueue(this: FoveaStore, workspaceId: string, conversationId?: string | null): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const raw = await client.rpc<unknown>("queue.list", {
        workspaceId,
        ...(conversationId ? { conversationId } : {}),
      });
      if (client !== this.client) return;
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      if (!record || !Array.isArray(record.items)) throw new Error("invalid queue.list response");
      const grouped: Record<string, QueuedPrompt[]> = {};
      let hasRunning = false;
      const serverIds = new Set<string>();
      for (const value of record.items) {
        const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
        if (
          typeof row.id !== "string" || typeof row.conversationId !== "string" ||
          typeof row.agentId !== "string" || typeof row.text !== "string"
        ) throw new Error("invalid queued prompt record");
        serverIds.add(row.id);
        if (row.running === true) {
          hasRunning = true;
          void this.attachActiveRuns(workspaceId, row.conversationId, this.session);
          continue;
        }
        const conversation = this.conversations().find((entry) => entry.id === row.conversationId) ?? null;
        const agent = this.agents().find((entry) => entry.id === row.agentId);
        const rawConfig = Array.isArray(row.config) ? row.config : [];
        const config = rawConfig.flatMap((entry) => {
          const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
          return typeof item.id === "string" && typeof item.value === "string"
            ? [{ id: item.id, value: item.value }] : [];
        });
        const target: QueuedPromptTarget = {
          workspaceId,
          conversationId: row.conversationId,
          agentId: row.agentId,
          agentName: agent?.name ?? row.agentId,
          model: typeof row.model === "string" ? row.model : null,
          config,
          mode: typeof row.mode === "string" ? row.mode : null,
          ...workspaceScopeOf(conversation),
          workspaceGeneration: typeof row.workspaceGeneration === "number" ? row.workspaceGeneration : null,
        };
        const item: QueuedPrompt = {
          id: row.id, text: row.text, target,
          paused: row.paused === true,
          pausedReason: typeof row.reason === "string" ? row.reason : null,
        };
        const key = conversationKey(workspaceId, row.conversationId);
        (grouped[key] ??= []).push(item);
      }
      // Preserve local entries only while their enqueue acknowledgment is in flight.
      for (const entry of this.promptQueue.all()) {
        if (entry.item.target.workspaceId !== workspaceId) continue;
        if (conversationId && entry.item.target.conversationId !== conversationId) continue;
        if (!serverIds.has(entry.item.id) && this.pendingQueueAcks.has(entry.item.id)) {
          (grouped[entry.key] ??= []).push(entry.item);
        }
      }
      this.promptQueue.queued.update((all) => {
        const next = { ...all };
        for (const key of Object.keys(next)) {
          if (!key.startsWith(`${workspaceId}:`)) continue;
          if (conversationId && key !== conversationKey(workspaceId, conversationId)) continue;
          delete next[key];
        }
        for (const [key, items] of Object.entries(grouped)) if (items.length > 0) next[key] = items;
        return next;
      });
      if (hasRunning && conversationId) {
        // Run events may still be arriving; finishRun will reconcile the next item.
      }
    } catch (error) {
      if (client === this.client) this.showNotice(messageOf(error));
    }
  }

,
  watchDaemonQueue(this: FoveaStore, workspaceId: string, conversationId: string, attempts = 0): void {
    if (attempts > 60) return;
    setTimeout(() => {
      if (!this.client) return;
      void this.refreshDaemonQueue(workspaceId, conversationId).then(() => {
        const pending = this.queuedFor(conversationId).some((item) => !item.paused);
        const active = this.runRuntime.hasConversation(workspaceId, conversationId);
        if (pending && !active) this.watchDaemonQueue(workspaceId, conversationId, attempts + 1);
      });
    }, attempts === 0 ? 220 : 350);
  }

,
  settleRejectedRun(this: FoveaStore, runId: string, message: string): void {
    const run = this.runRuntime.remove(runId);
    if (!run) return;
    this.finishRun(run, t("run.interruptedUnrecoverable", { message }));
  }

,
  addNote(this: FoveaStore, key: string, kind: RunNote["kind"], message: string): void {
    const note: RunNote = { id: frameId("note"), kind, message, at: this.now() };
    this.notes.update((all) => ({ ...all, [key]: [...(all[key] ?? []), note] }));
  }

,
  dismissNotes(this: FoveaStore, conversationId?: string): void {
    const key = this.key(null, conversationId);
    if (!key) return;
    this.notes.update((all) => ({ ...all, [key]: [] }));
  }
  /**
   * Answers one pending permission request of an active run. Without `runId`
   * it targets a run of the open conversation; cross-Home runs are rejected.
   */
,
  decidePermission(this: FoveaStore,
    requestId: string,
    optionId: string | null,
    runId?: string,
  ): boolean {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    const run = runId
      ? this.runRuntime.get(runId)
      : this.runsFor().find((item) =>
          item.permissions.some((prompt) => prompt.requestId === requestId),
        ) ?? null;
    if (!run || run.workspaceId !== home) return false;
    const decision = this.runRuntime.decidePermission(run.id, requestId, optionId);
    if (!decision) return false;
    if (this.horizon()) void this.clearHorizon();
    client.decidePermission(requestId, optionId, (message) => {
      this.runRuntime.failPermission(run.id, requestId, message);
    });
    return true;
  }

  // ---------------------------------------------------------------- sending

,
  buildPromptTarget(this: FoveaStore, input: {
    workspaceId: string;
    conversation: Conversation;
    agentId: string;
    agentName?: string;
    capability?: AgentModelConfig | null;
    optionsOverride?: AgentConfigOption[];
    modesOverride?: AgentModeOption[];
    frozenConfig?: { id: string; value: string }[];
    frozenMode?: string | null;
  }): QueuedPromptTarget {
    const key = conversationKey(input.workspaceId, input.conversation.id);
    const capability =
      input.capability ??
      this.capabilityConfigForConversation(
        input.workspaceId,
        input.conversation,
        input.agentId,
      );
    const options = input.optionsOverride ?? capability?.options ?? [];
    const modes = input.modesOverride ?? capability?.modes ?? [];
    const config =
      input.frozenConfig !== undefined && options.length === 0
        ? input.frozenConfig.map((value) => ({ ...value }))
        : this.promptConfigValues(
            input.agentId,
            key,
            options,
          );
    const requestedMode = this.agentMode()[key] ?? null;
    const mode =
      input.frozenMode !== undefined && modes.length === 0
        ? input.frozenMode
        : requestedMode && modes.some((item) => item.id === requestedMode)
          ? requestedMode
          : null;
    const agent = this.agents().find((item) => item.id === input.agentId) ?? null;
    const scope = workspaceScopeOf(input.conversation);
    return {
      workspaceId: input.workspaceId,
      conversationId: input.conversation.id,
      agentId: input.agentId,
      agentName: input.agentName ?? agent?.name ?? input.agentId,
      model: input.conversation.model ?? agent?.model ?? null,
      config,
      mode,
      ...scope,
    };
  }

,
  launchPrompt(this: FoveaStore, target: QueuedPromptTarget, text: string): boolean {
    const client = this.client;
    if (!client) return false;
    const key = conversationKey(target.workspaceId, target.conversationId);
    const runId = frameId("p");
    const baseline = this.messages()[key]?.length ?? 0;
    const run: Run = {
      id: runId,
      workspaceId: target.workspaceId,
      conversationId: target.conversationId,
      agentId: target.agentId,
      agentName: target.agentName,
      userText: text,
      text: "",
      status: "streaming",
      startedAt: this.now(),
      tools: [],
      plan: null,
      thoughts: "",
      permissions: [],
    };
    batch(() => {
      this.runRuntime.put(run);
      this.pendingMessages.update((all) => ({
        ...all,
        [key]: [...(all[key] ?? []), { id: runId, text, baseline }],
      }));
    });
    this.runCapabilityKeys.set(
      runId,
      this.capabilityKeyForRun(run.workspaceId, run.conversationId, run.agentId, {
        projectId: target.projectId,
        worktreePath: target.worktreePath,
        worktreeBranch: target.worktreeBranch,
        workspaceGeneration: target.workspaceGeneration,
      }),
    );
    this.runtime.sendPrompt(buildPromptRequest(runId, target, text));
    return true;
  }

,
  async send(this: FoveaStore, text: string): Promise<SendOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return "ignored";
    const home = this.workspaceId();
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
    if (this.horizon() && (!await this.clearHorizon() || home !== this.workspaceId())) return "ignored";
    const draftScope = {
      projectId: this.draftProjectId(),
      isolate: this.draftIsolateWorktree(),
      worktree: this.draftWorktree(),
      references: this.draftReferences(),
      model: this.draftModel(),
    };
    const scratchConfig = scratch ? this.agentConfig()[scratch] : undefined;
    const scratchMode = scratch ? this.agentMode()[scratch] : undefined;
    const wasDraft = this.conversationId() === null;
    const draftOptions = wasDraft ? this.configOptionsForAgent(agent.id) : undefined;
    const draftModes = wasDraft ? this.agentModesForAgent(agent.id) : undefined;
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
    const conversation =
      this.conversations().find((item) => item.id === conversationId) ?? null;
    if (!conversation) return "ignored";
    const target = this.buildPromptTarget({
      workspaceId: home,
      conversation,
      agentId: agent.id,
      agentName: agent.name,
      optionsOverride: draftOptions,
      modesOverride: draftModes,
    });
    if (this.runRuntime.hasConversation(home, conversationId)) {
      const item = createQueuedPrompt(frameId("queued"), trimmed, target);
      this.promptQueue.enqueue(activeKey, item);
      this.enqueueOnDaemon(item);
      if (scratch) this.setDraft(scratch, "");
      this.setDraft(activeKey, "");
      return "queued";
    }
    // The chosen Agent follows the first message into the new conversation.
    this.agentSelection.set(agent.id);
    this.prefs.agentByConversation[activeKey] = agent.id;
    if (scratch) this.setDraft(scratch, "");
    this.setDraft(activeKey, "");
    const launched = this.launchPrompt(target, trimmed);
    return launched ? "prompted" : "ignored";
  }
,
  async applyNewScope(this: FoveaStore,
    conversationId: string,
    agentId: string,
    scope: {
      projectId: string | null;
      isolate: boolean;
      worktree?: { path: string; branch: string } | null;
      references?: ProjectReference[];
      model: string | null;
    },
  ): Promise<boolean> {
    const client = this.client;
    const home = this.workspaceId();
    if (!client || !home) return false;
    if ((scope.isolate || scope.worktree) && !scope.projectId) {
      this.showNotice(t("store.worktreeNeedsProject"));
      return false;
    }
    if (scope.projectId || scope.isolate || scope.worktree) {
      try {
        const raw = await client.rpc<unknown>("conversations.bindProject", {
          workspaceId: home,
          conversationId,
          projectId: scope.projectId,
          isolate: Boolean(scope.projectId) && scope.isolate,
          ...(scope.projectId && scope.worktree
            ? { worktreePath: scope.worktree.path, worktreeBranch: scope.worktree.branch }
            : {}),
          ...(scope.references ? { referenceProjects: scope.references } : {}),
        });
        if (client !== this.client) return false;
        this.applyScope(conversationId, raw);
      } catch (error) {
        if (client === this.client) this.showNotice(t("store.failed.bindProject", { message: messageOf(error) }));
        return false;
      }
    }
    const params: Record<string, unknown> = { workspaceId: home, conversationId, agentId };
    if (scope.model) params.model = scope.model;
    try {
      const raw = await client.rpc<unknown>("conversations.bindAgent", params);
      if (client !== this.client || home !== this.workspaceId()) return false;
      this.applyScope(conversationId, raw);
    } catch (error) {
      if (client === this.client) this.showNotice(t("store.failed.bindAgent", { message: messageOf(error) }));
      return false;
    }
    return true;
  }

,
  async createConversationForText(this: FoveaStore,
    text: string,
    scope: {
      agentId: string;
      projectId: string | null;
      isolate: boolean;
      worktree?: { path: string; branch: string } | null;
      references?: ProjectReference[];
      model: string | null;
    },
  ): Promise<Conversation | null> {
    const parentId = this.draftParentId();
    return this.createConversation({
      title: this.draftTitle().trim() || titleFromText(text),
      parentId,
      messageIds: parentId ? this.draftContextIds().slice() : [],
      scope,
    });
  }
,
  cancelRun(this: FoveaStore, runId?: string): void {
    const run = runId ? this.runRuntime.get(runId) : this.currentRun();
    if (!run || !this.client || run.status === "cancelling") return;
    if (!this.runRuntime.markCancelling(run.id)) return;
    this.client.cancel(run.id);
  }

  // ------------------------------------------------------------------ prefs

,
  snoozeKey(this: FoveaStore, conversationId?: string | null): string | null {
    const home = this.workspaceId();
    const id = conversationId ?? this.conversationId();
    return home && id ? conversationKey(home, id) : null;
  }

,
  isSnoozed(this: FoveaStore, conversationId?: string | null): boolean {
    const key = this.snoozeKey(conversationId);
    return key ? this.snoozed().includes(key) : false;
  }

,
  setSnoozed(this: FoveaStore, conversationId: string, snoozed: boolean): void {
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

} as const;
