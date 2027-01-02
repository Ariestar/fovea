/**
 * Wire contract between the Fovea UI and `fovead`.
 *
 * The canonical frame types and constants live in `./protocol.ts`; this module
 * re-exports them and adds the `Transport` interface implemented by
 * `./bridge.ts`. Keeping one definition prevents the transport and UI types
 * from drifting apart.
 *
 * One `Transport` owns one WebSocket and one authentication handshake. Every
 * frame after the handshake carries an `id` (requests use a non-empty one); a
 * prompt's `id` is reused by its `cancel` and `resume`, and the server replies
 * with events that carry the same `id`.
 *
 * Run events are numbered per run from 1. `resume` asks fovead to replay every
 * retained event with `seq > after` and then continue with live events; it does
 * not start or repeat a prompt. Tool, plan and permission events may carry a
 * `seq` and then follow the same ordered replay rules, or omit it and are
 * delivered as transient run updates. A control error (resume rejected,
 * invalid request, subscriber fell behind) has no `seq` and is not part of a
 * run stream. `optionId: null` answers the permission request as cancelled.
 *
 * A local, in-memory connection to fovead:
 *
 * Events are delivered synchronously while a WebSocket message is handled, and
 * local errors (offline, invalid request, closed socket, sequence gap) are
 * delivered synchronously inside `send()` or the message handler. `subscribe`
 * returns an idempotent unsubscribe function.
 *
 * There is no reconnect and no automatic resend: after a socket closes, each
 * in-flight request receives one `error` event and later `send()` calls report
 * the offline reason instead of writing to the network. `subscribeClose`
 * notifies listeners once when the socket closes or the transport terminates,
 * so the app can create a fresh transport and resume active runs. A sequence
 * gap is reported once; the caller decides whether to `send({ type: "resume",
 * id, after })` to replay the missing run events. Prompts are never re-sent
 * automatically.
 */
import type { AgentEvent, Request } from "./protocol";

export * from "./protocol";

export interface Transport {
  send(request: Request): void;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /** Notifies once when this transport closes or terminates. */
  subscribeClose(listener: () => void): () => void;
  close(): void;
  /** Negotiated protocol version; null until the ready frame is accepted. */
  readonly protocolVersion: number | null;
  /** Negotiated server capabilities; null until the ready frame is accepted. */
  readonly capabilities: readonly string[] | null;
}
