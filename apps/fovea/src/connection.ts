import { FoveaClient } from "./client";
import { t } from "nsh/i18n";
import type {
  PromptRequest,
  RunEvent,
  TerminalEvent,
  TerminalExitEvent,
  TransportConfig,
  TransportLike,
} from "./protocol";

/**
 * Connection lifecycle for the Fovea app.
 *
 * The transport (`src/bridge.ts`) owns exactly one socket and never retries.
 * This module owns everything above it: the in-memory URL/token, one client
 * per socket, bounded reconnect scheduling after an unexpected close, and the
 * per-run `seq` cursors used to `resume` active runs on the replacement
 * socket. Credentials are kept only in this object; nothing here is persisted.
 *
 * Prompts are never re-sent. A reconnect refreshes server views through the
 * host, then sends `resume { id, after: lastSeq }` for every active run. A
 * rejected resume settles that run through the host as an explicit error.
 */

export type ConnectionState = "offline" | "connecting" | "online" | "error";

export interface ReconnectClock {
  setTimeout(handler: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ReconnectOptions {
  /** First retry delay; doubles on each consecutive failure. */
  baseDelayMs?: number;
  /** Upper bound for the retry delay, so retries never busy-loop. */
  maxDelayMs?: number;
  /** Injectable timers for deterministic tests. */
  clock?: ReconnectClock;
}

export const DEFAULT_RECONNECT_BASE_MS = 500;
export const DEFAULT_RECONNECT_MAX_MS = 15_000;

export interface ConnectionHost {
  createTransport(config: TransportConfig): TransportLike;
  /** First connection: load homes and the preferred Home. Throw on failure. */
  initialLoad(client: FoveaClient, session: number, config: TransportConfig): Promise<void>;
  /** Reconnection: refresh homes/agents/conversations/messages/attention/merges. */
  reconnectLoad(client: FoveaClient, session: number): Promise<void>;
  onState(state: ConnectionState, error: string | null): void;
  /** An accepted (sequence-checked) run event. */
  onRunEvent(event: RunEvent): void;
  /** The replacement socket refused to resume a run; settle it as an error. */
  onResumeRejected(runId: string, message: string): void;
  /** Terminal output or exit pushed for one of this connection's terminals. */
  onTerminalEvent(event: TerminalEvent | TerminalExitEvent): void;
}

export interface RunCursor {
  readonly id: string;
  lastSeq: number;
  pendingResume: boolean;
}

/** Per-run replay cursors kept across a transport swap. */
export class RunCursors {
  private readonly entries = new Map<string, RunCursor>();

  start(id: string): void {
    if (!this.entries.has(id)) {
      this.entries.set(id, { id, lastSeq: 0, pendingResume: false });
    }
  }

  get(id: string): RunCursor | undefined {
    return this.entries.get(id);
  }

  delete(id: string): void {
    this.entries.delete(id);
  }

  list(): RunCursor[] {
    return Array.from(this.entries.values());
  }

  clear(): void {
    this.entries.clear();
  }

  resetPendingResume(): void {
    for (const cursor of this.entries.values()) cursor.pendingResume = false;
  }
}

type OpenOutcome =
  | { ok: true }
  | { ok: false; message: string }
  | { cancelled: true };

const defaultClock: ReconnectClock = {
  setTimeout(handler, delayMs) {
    return setTimeout(handler, delayMs);
  },
  clearTimeout(handle) {
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  },
};

export class ConnectionRuntime {
  private readonly host: ConnectionHost;
  private readonly cursors = new RunCursors();
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly clock: ReconnectClock;
  private credentials: TransportConfig | null = null;
  private clientValue: FoveaClient | null = null;
  private offRun: (() => void) | null = null;
  private offTerminal: (() => void) | null = null;
  private offClose: (() => void) | null = null;
  private sessionValue = 0;
  private stateValue: ConnectionState = "offline";
  private reconnectTimer: unknown = null;
  private attempts = 0;
  private manual = true;
  private established = false;

  constructor(host: ConnectionHost, options: ReconnectOptions = {}) {
    this.host = host;
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.maxDelayMs = Math.max(
      this.baseDelayMs,
      options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.clock = options.clock ?? defaultClock;
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  /** Changes on every connection attempt and teardown; stales in-flight loads. */
  get session(): number {
    return this.sessionValue;
  }

  get client(): FoveaClient | null {
    return this.clientValue;
  }

  /** Whether a reconnect timer is currently waiting to fire (tests/diagnostics). */
  get reconnectScheduled(): boolean {
    return this.reconnectTimer !== null;
  }

  async connect(url: string, token: string): Promise<boolean> {
    this.manual = true;
    this.established = false;
    this.clearReconnectTimer();
    this.closeActiveClient();
    this.sessionValue += 1;
    this.credentials = { url, token };
    this.attempts = 0;
    this.cursors.clear();
    this.manual = false;
    this.setState("connecting", null);
    const session = this.sessionValue;
    const outcome = await this.openSession(session, "initial");
    if ("cancelled" in outcome || session !== this.sessionValue) return false;
    if (!outcome.ok) {
      this.sessionValue += 1;
      this.closeActiveClient();
      this.credentials = null;
      this.manual = true;
      this.setState("error", outcome.message);
      return false;
    }
    this.established = true;
    this.attempts = 0;
    this.setState("online", null);
    return true;
  }

  /** Manual disconnect: stops retries, clears credentials and run cursors. */
  disconnect(): void {
    this.manual = true;
    this.established = false;
    this.credentials = null;
    this.clearReconnectTimer();
    this.attempts = 0;
    this.sessionValue += 1;
    this.closeActiveClient();
    this.cursors.clear();
    this.setState("offline", null);
  }

  /** Marks a new run so its events are cursor-tracked across reconnects. */
  startRun(runId: string): void {
    this.cursors.start(runId);
  }

  sendPrompt(request: PromptRequest): void {
    const client = this.clientValue;
    if (!client) return;
    this.cursors.start(request.id);
    client.prompt(request);
  }

  /**
   * The store noticed an `offline: …` RPC/run error before or instead of a
   * close notification. Returns true when the runtime owns the transition.
   */
  reportOffline(message: string): boolean {
    if (!message.startsWith("offline:")) return false;
    if (this.manual || this.credentials === null) return false;
    if (!this.established) return false;
    if (this.stateValue === "online") {
      this.beginReconnect();
      return true;
    }
    return this.stateValue === "connecting";
  }

  private async openSession(
    session: number,
    mode: "initial" | "reconnect",
  ): Promise<OpenOutcome> {
    const config = this.credentials;
    if (!config) return { ok: false, message: t("store.notConnected") };
    try {
      const transport = this.host.createTransport({
        url: config.url,
        token: config.token,
      });
      if (session !== this.sessionValue) {
        transport.close();
        return { cancelled: true };
      }
      const client = new FoveaClient(transport);
      this.attach(client, session);
      if (session !== this.sessionValue) return { cancelled: true };
      if (mode === "initial") {
        await this.host.initialLoad(client, session, config);
      } else {
        await this.host.reconnectLoad(client, session);
      }
      if (session !== this.sessionValue) return { cancelled: true };
      if (client.isDisconnected) {
        return { ok: false, message: "offline: transport closed during connect" };
      }
      return { ok: true };
    } catch (error) {
      if (session !== this.sessionValue) return { cancelled: true };
      this.closeActiveClient();
      return { ok: false, message: messageOf(error) };
    }
  }

  private attach(client: FoveaClient, session: number): void {
    this.clientValue = client;
    this.offRun = client.onRun((event) => {
      if (session === this.sessionValue) this.handleEvent(event);
    });
    this.offTerminal = client.onTerminal((event) => {
      if (session === this.sessionValue) this.host.onTerminalEvent(event);
    });
    this.offClose = client.onClose(() => {
      if (session === this.sessionValue) this.handleTransportClosed();
    });
  }

  private handleTransportClosed(): void {
    if (this.manual || this.credentials === null) return;
    if (!this.established) {
      // A close during the first handshake fails `connect()`; only an
      // established session is reconnected automatically.
      return;
    }
    this.beginReconnect();
  }

  private beginReconnect(): void {
    if (this.manual || this.credentials === null) return;
    if (!this.established) return;
    if (this.reconnectTimer !== null) return;
    this.sessionValue += 1;
    this.closeActiveClient();
    this.cursors.resetPendingResume();
    this.setState("connecting", null);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.manual || this.credentials === null) return;
    if (this.reconnectTimer !== null) return;
    const exponent = Math.min(this.attempts, 16);
    const delay = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * 2 ** exponent,
    );
    this.attempts += 1;
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private async reconnect(): Promise<void> {
    if (this.manual || this.credentials === null) return;
    const session = this.sessionValue + 1;
    this.sessionValue = session;
    this.cursors.resetPendingResume();
    this.setState("connecting", null);
    const outcome = await this.openSession(session, "reconnect");
    if ("cancelled" in outcome || session !== this.sessionValue) return;
    if (outcome.ok) {
      this.attempts = 0;
      this.setState("online", null);
      this.requestResumes();
      return;
    }
    this.sessionValue += 1;
    this.closeActiveClient();
    this.setState("connecting", null);
    this.scheduleReconnect();
  }

  private requestResumes(): void {
    for (const cursor of this.cursors.list()) {
      this.sendResume(cursor);
    }
  }

  private sendResume(cursor: RunCursor): void {
    const client = this.clientValue;
    if (!client || this.manual || cursor.pendingResume) return;
    cursor.pendingResume = true;
    client.resume(cursor.id, cursor.lastSeq);
  }

  /** Reattaches to a run discovered after connect without re-sending a prompt. */
  resumeRun(runId: string, after: number): void {
    const client = this.clientValue;
    if (!client || this.manual) return;
    this.cursors.start(runId);
    const cursor = this.cursors.get(runId);
    if (!cursor) return;
    if (after > cursor.lastSeq) cursor.lastSeq = after;
    cursor.pendingResume = true;
    client.resume(runId, after);
  }

  private closeActiveClient(): void {
    if (this.offRun) {
      this.offRun();
      this.offRun = null;
    }
    if (this.offTerminal) {
      this.offTerminal();
      this.offTerminal = null;
    }
    if (this.offClose) {
      this.offClose();
      this.offClose = null;
    }
    const client = this.clientValue;
    this.clientValue = null;
    if (client) client.close();
  }

  private setState(state: ConnectionState, error: string | null): void {
    this.stateValue = state;
    this.host.onState(state, error);
  }

  private handleEvent(event: RunEvent): void {
    if (
      event.type === "error" &&
      event.seq === undefined &&
      isOfflineError(event)
    ) {
      if (this.reportOffline(event.message)) return;
    }
    const cursor = this.cursors.get(event.id);
    if (!cursor) {
      this.host.onRunEvent(event);
      return;
    }
    if (event.type === "error" && event.seq === undefined) {
      if (isOfflineError(event)) return;
      if (event.code === "SUBSCRIBER_LAGGED") {
        // Backpressure is a subscription failure, not a run failure: the run
        // may still be executing on fovead, so replay from our cursor instead
        // of settling it. The bridge keeps the run open on control errors.
        cursor.pendingResume = false;
        this.sendResume(cursor);
        return;
      }
      if (isGapError(event)) {
        // The bridge closed the gap and dropped its resume state; replay
        // explicitly from the cursor instead of guessing the missing seqs.
        cursor.pendingResume = false;
        this.sendResume(cursor);
        return;
      }
      if (event.code === "REPLAY_EXPIRED" || cursor.pendingResume) {
        this.cursors.delete(event.id);
        this.host.onResumeRejected(event.id, event.message);
        return;
      }
      this.cursors.delete(event.id);
      this.host.onRunEvent(event);
      return;
    }
    if (event.seq !== undefined) {
      if (event.seq <= cursor.lastSeq) return;
      if (event.seq > cursor.lastSeq + 1) {
        if (!cursor.pendingResume) this.sendResume(cursor);
        return;
      }
      cursor.lastSeq = event.seq;
      cursor.pendingResume = false;
      if (event.type === "done" || event.type === "error") {
        this.cursors.delete(event.id);
      }
      this.host.onRunEvent(event);
      return;
    }
    if (event.type === "done" || event.type === "error") {
      this.cursors.delete(event.id);
    }
    this.host.onRunEvent(event);
  }
}

function isOfflineError(
  event: Extract<RunEvent, { type: "error" }>,
): boolean {
  if (event.code === "TRANSPORT_OFFLINE") return true;
  return event.code === undefined && event.message.startsWith("offline:");
}

function isGapError(event: Extract<RunEvent, { type: "error" }>): boolean {
  return event.code === "SEQUENCE_GAP" || event.reason === "sequence-gap";
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
