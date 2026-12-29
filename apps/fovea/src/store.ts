import { selectedStyles, type Scheme } from "./theme";
import { batch, signal } from "nsh";
import { FoveaClient, frameId } from "./client";
import type { RunEvent } from "./protocol";
import type { TransportConfig, TransportLike } from "./protocol";
import {
  contextMessages,
  conversationKey,
  conversationTree,
  isAncestor,
  mergeWithPending,
  newestFirst,
  titleFromText,
  toAgent,
  toConversation,
  toHome,
  toMessage,
} from "./model";
import type {
  AgentInfo,
  ChatMessage,
  Conversation,
  HomeInfo,
  PendingMessage,
  ReadingPosition,
  Run,
  RunNote,
  StashItem,
} from "./model";
import type { ThemeMode, UiPrefs } from "./persistence";
import { savePrefs, stashItem } from "./persistence";

export type ConnectionState = "offline" | "connecting" | "online" | "error";
export type SendOutcome = "prompted" | "recorded" | "stashed" | "busy" | "ignored";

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

export interface StoreOptions {
  connect(config: TransportConfig): TransportLike;
  prefs: UiPrefs;
  persist?(prefs: UiPrefs): void;
  now?(): number;
}

export class FoveaStore {
  readonly connection = signal<ConnectionState>("offline");
  readonly connectionError = signal<string | null>(null);
  readonly endpoint = signal("");
  readonly homes = signal<HomeInfo[]>([]);
  readonly homeId = signal<string | null>(null);
  readonly agents = signal<AgentInfo[]>([]);
  readonly conversations = signal<Conversation[]>([]);
  readonly draftParentId = signal<string | null>(null);
  readonly conversationId = signal<string | null>(null);
  readonly messages = signal<Record<string, ChatMessage[]>>({});
  readonly pendingMessages = signal<Record<string, PendingMessage[]>>({});
  readonly runs = signal<Record<string, Run>>({});
  readonly notes = signal<Record<string, RunNote[]>>({});
  readonly branchContexts = signal<Record<string, BranchContext>>({});
  readonly reentry = signal<ReentryState | null>(null);
  readonly drafts = signal<Record<string, string>>({});
  readonly stash = signal<StashItem[]>([]);
  private readonly agentSelection = signal<string | null>(null);
  readonly styles = signal(selectedStyles());
  readonly theme = signal<ThemeMode>("system");
  readonly notice = signal<string | null>(null);

  private readonly options: StoreOptions;
  private prefs: UiPrefs;
  private client: FoveaClient | null = null;
  private offRun: (() => void) | null = null;
  private session = 0;
  private homeVersion = 0;
  private refreshVersion: Record<string, number> = {};
  private noticeToken = 0;

  constructor(options: StoreOptions) {
    this.options = options;
    this.prefs = options.prefs;
    this.endpoint.set(options.prefs.url);
    this.theme.set(options.prefs.theme);
    this.styles.set(options.prefs.styles);
    this.drafts.set({ ...options.prefs.drafts });
    this.stash.set(options.prefs.stash.slice());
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
    const home = this.homeId();
    if (!home) return null;
    const chosen = this.agentSelection();
    return chosen && this.agents().some(agent => agent.id === chosen) ? chosen : null;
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
    if (home && parent) return `${home}:~draft:${parent}`;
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
    this.teardown();
    const session = ++this.session;
    this.connection.set("connecting");
    this.connectionError.set(null);
    try {
      const transport = this.options.connect({ url: cleanUrl, token: cleanToken });
      const client = new FoveaClient(transport);
      this.client = client;
      this.offRun = client.onRun((event) => this.handleRunEvent(event));
      const rawHomes = await client.rpc<unknown[]>("homes.list");
      if (session !== this.session) return false;
      const homes = Array.isArray(rawHomes)
        ? rawHomes.map(toHome).filter((home): home is HomeInfo => home !== null)
        : [];
      if (homes.length === 0) throw new Error("这个 fovead 还没有 Home");
      this.homes.set(homes);
      this.endpoint.set(cleanUrl);
      this.prefs.url = cleanUrl;
      const saved = this.prefs.lastHomeId;
      const preferred =
        homes.find((home) => home.id === saved) ??
        homes.find((home) => home.isDefault) ??
        homes[0];
      await this.loadHome(preferred.id, session);
      if (session !== this.session) return false;
      this.connection.set("online");
      this.touch();
      return true;
    } catch (error) {
      if (session !== this.session) return false;
      this.teardown();
      this.failConnection(messageOf(error));
      return false;
    }
  }

  private failConnection(message: string): void {
    this.connection.set("error");
    this.connectionError.set(message);
  }

  disconnect(): void {
    this.session += 1;
    this.teardown();
    this.connection.set("offline");
    this.connectionError.set(null);
  }

  private teardown(): void {
    if (this.offRun) {
      this.offRun();
      this.offRun = null;
    }
    if (this.client) {
      this.client.close();
      this.client = null;
    }
    const active = Object.entries(this.runs());
    if (active.length > 0) {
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
    const [rawAgents, rawConversations] = await Promise.all([
      client.rpc<unknown[]>("agents.list", { homeId }),
      client.rpc<unknown[]>("conversations.list", { homeId }),
    ]);
    if (session !== this.session || version !== this.homeVersion) return;
    const agents = Array.isArray(rawAgents)
      ? rawAgents
          .map(toAgent)
          .filter((agent): agent is AgentInfo => agent !== null)
          .filter((agent) => !agent.homeId || agent.homeId === homeId)
      : [];
    const conversations = Array.isArray(rawConversations)
      ? rawConversations
          .map(toConversation)
          .filter((conversation): conversation is Conversation => conversation !== null)
      : [];
    batch(() => {
      this.homeId.set(homeId);
      this.agents.set(agents);
      this.conversations.set(conversations);
    });
    this.prefs.lastHomeId = homeId;
    const savedAgent = this.prefs.agentByHome[homeId];
    this.agentSelection.set(savedAgent && agents.some(a => a.id === savedAgent) ? savedAgent : null);
    const savedConversation = this.prefs.lastConversationByHome[homeId];
    const target =
      conversations.find((item) => item.id === savedConversation) ??
      newestFirst(conversations)[0] ??
      null;
    await this.openConversation(target?.id ?? null, { initial: true, session });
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

  selectAgent(agentId: string | null): void {
    const home = this.homeId();
    if (!home) return;
    if (agentId && !this.agents().some(agent => agent.id === agentId)) return;
    this.agentSelection.set(agentId);
    this.prefs.agentByHome[home] = agentId;
    this.touch();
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
    this.conversationId.set(targetId);
    this.reentry.set(null);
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
      const list = Array.isArray(raw)
        ? raw.map(toMessage).filter((message): message is ChatMessage => message !== null)
        : [];
      batch(() => {
        this.messages.update((all) => ({ ...all, [key]: list }));
        // The server now shows what the prompts stored; local echoes can go.
        this.pendingMessages.update((all) => ({ ...all, [key]: [] }));
      });
    } catch (error) {
      if (session !== this.session) return;
      this.observeTransport(messageOf(error));
      this.showNotice(`读取消息失败：${messageOf(error)}`);
    }
  }

  /** Creates a blank line or a fork; `null` when the request failed. */
  async createConversation(input: {
    title: string;
    parentId?: string | null;
    messageIds?: string[];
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
      await this.openConversation(conversation.id, { initial: true });
      if (conversation.parentId) this.prefs.seenCounts[conversationKey(home, conversation.id)] = 0;
      this.touch();
      return conversation;
    } catch (error) {
      this.showNotice(`新建分支失败：${messageOf(error)}`);
      return null;
    }
  }

  beginBranch(): void {
    const parent = this.conversationId();
    if (!parent || this.connection() !== "online") return;
    batch(() => {
      this.draftParentId.set(parent);
      this.conversationId.set(null);
      this.agentSelection.set(null);
      this.reentry.set(null);
    });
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

  // ------------------------------------------------------------------ events

  private handleRunEvent(event: RunEvent): void {
    const entry = Object.entries(this.runs()).find(([, run]) => run.id === event.id);
    if (!entry) return;
    const [key, run] = entry;
    if (event.type === "delta") {
      this.runs.update((all) => {
        const current = all[key];
        if (!current || current.id !== event.id) return all;
        return { ...all, [key]: { ...current, text: current.text + event.text } };
      });
      return;
    }
    if (event.type === "done") {
      this.finishRun(key, run, null);
      return;
    }
    if (event.type === "error") {
      this.finishRun(key, run, event.message);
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
      this.showNotice("离线：想法已存入本机暂存");
      return "stashed";
    }
    let conversationId = this.conversationId();
    if (!conversationId) {
      const created = await this.createConversationForText(trimmed);
      if (!created) return "ignored";
      conversationId = created.id;
    }
    const activeKey = conversationKey(home, conversationId);
    if (this.runs()[activeKey]) {
      this.showNotice("当前回复尚未结束；可取消或先暂存这条想法");
      return "busy";
    }
    if (scratch) this.setDraft(scratch, "");
    this.setDraft(activeKey, "");
    const agentId = this.selectedAgentId();
    if (!agentId) {
      try {
        const value = await this.client.rpc<unknown>("messages.add", {
          homeId: home,
          conversationId,
          text: trimmed,
        });
        const message = toMessage(value);
        if (message) {
          this.messages.update((all) => {
            const list = all[activeKey] ?? [];
            return { ...all, [activeKey]: [...list, message] };
          });
        }
        return "recorded";
      } catch (error) {
        const message = messageOf(error);
        this.observeTransport(message);
        this.addNote(activeKey, "error", message);
        this.showNotice("只记录失败：消息未写入");
        return "ignored";
      }
    }
    const agent = this.agents().find((item) => item.id === agentId) ?? null;
    const runId = frameId("p");
    const baseline = this.messages()[activeKey]?.length ?? 0;
    const run: Run = {
      id: runId,
      homeId: home,
      conversationId,
      agentId,
      agentName: agent?.name ?? "Agent",
      userText: trimmed,
      text: "",
      status: "streaming",
      startedAt: this.now(),
    };
    batch(() => {
      this.runs.update((all) => ({ ...all, [activeKey]: run }));
      this.pendingMessages.update((all) => ({
        ...all,
        [activeKey]: [...(all[activeKey] ?? []), { id: runId, text: trimmed, baseline }],
      }));
    });
    this.client.prompt({
      type: "prompt",
      id: runId,
      homeId: home,
      conversationId,
      agentId,
      text: trimmed,
    });
    return "prompted";
  }

  private async createConversationForText(text: string): Promise<Conversation | null> {
    return this.createConversation({
      title: titleFromText(text),
      parentId: this.draftParentId(),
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
    this.showNotice("已存入本机暂存");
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

  /** A bridge-local "offline: …" means the socket is gone; say so plainly. */
  private observeTransport(message: string): void {
    if (!message.startsWith("offline:")) return;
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

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function titleOfRun(run: Run): string {
  const line = run.userText.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 24 ? `${line.slice(0, 23)}…` : line || run.agentName;
}
