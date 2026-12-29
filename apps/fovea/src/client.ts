import type {
  AgentEvent,
  CancelRequest,
  OutboundRequest,
  PromptRequest,
  ResultEvent,
  RunEvent,
  RpcRequest,
  TransportLike,
} from "./protocol";

const RPC_TIMEOUT_MS = 20_000;

interface PendingRpc {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: number;
}

let counter = 0;

/** Unique enough within a session; the server only matches frames by id. */
export function frameId(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

/**
 * Sits between the screen and the transport: correlates `rpc` results by id,
 * forwards prompt runs, and remembers nothing else. The transport may drop or
 * reconnect underneath; every promise still settles (timeout or close).
 */
export class FoveaClient {
  private readonly transport: TransportLike;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly runListeners = new Set<(event: RunEvent) => void>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(transport: TransportLike) {
    this.transport = transport;
    this.unsubscribe = transport.subscribe((event) => this.receive(event));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("连接已断开"));
    const id = frameId("rpc");
    const request: RpcRequest = { type: "rpc", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时：${method}`));
      }, RPC_TIMEOUT_MS) as unknown as number;
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.send(request, reject);
    });
  }

  /** Starts a run; its deltas, done or error arrive on `onRun`. */
  prompt(request: PromptRequest): void {
    this.send(request, () => {});
  }

  cancel(id: string): void {
    const request: CancelRequest = { type: "cancel", id };
    this.send(request, () => {});
  }

  onRun(listener: (event: RunEvent) => void): () => void {
    this.runListeners.add(listener);
    return () => {
      this.runListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("连接已断开"));
      this.pending.delete(id);
    }
    this.runListeners.clear();
    this.unsubscribe();
    this.transport.close();
  }

  private send(request: OutboundRequest, reject: (error: Error) => void): void {
    try {
      this.transport.send(request);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private receive(event: AgentEvent): void {
    if (event.type === "result") {
      this.settle(event);
      return;
    }
    if (event.type === "error") {
      const entry = this.pending.get(event.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(event.id);
        entry.reject(new Error(event.message));
        return;
      }
    }
    if (event.type === "delta" || event.type === "done" || event.type === "error") {
      for (const listener of Array.from(this.runListeners)) listener(event);
    }
  }

  private settle(event: ResultEvent): void {
    const entry = this.pending.get(event.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(event.id);
    entry.resolve(event.value);
  }
}
