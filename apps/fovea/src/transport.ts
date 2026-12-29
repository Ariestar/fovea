/**
 * Wire contract between the Fovea UI and `fovead`.
 *
 * One `Transport` owns one WebSocket and one authentication handshake. Every
 * frame after `{ "type": "auth", "token": "…" }` / `{ "type": "ready" }`
 * carries an `id` (requests use a non-empty one); a prompt's `id` is reused by
 * its `cancel` and `resume`, and the server replies with events that carry the
 * same `id`.
 *
 * ```text
 * client → fovead: { type: "auth", token }
 * fovead → client: { type: "ready" }
 * client → fovead: { type: "prompt", id, homeId, conversationId, agentId, text }
 * client → fovead: { type: "cancel", id }
 * client → fovead: { type: "resume", id, after }
 * client → fovead: { type: "rpc", id, method, params }
 * fovead → client: { type: "delta", id, text, seq }
 * fovead → client: { type: "done", id, seq }
 * fovead → client: { type: "error", id, message, seq }
 * fovead → client: { type: "error", id, message }        (control errors)
 * fovead → client: { type: "result", id, value }
 * ```
 *
 * Run events are numbered per run from 1. `resume` asks fovead to replay every
 * retained event with `seq > after` and then continue with live events; it does
 * not start or repeat a prompt. A control error (resume rejected, invalid
 * request, subscriber fell behind) has no `seq` and is not part of a run
 * stream.
 *
 * This file is types only. The implementation is in `./bridge.ts`.
 */

/** A request the UI sends to fovead. `id` is required on every request. */
export type Request =
  | {
      type: "prompt";
      id: string;
      homeId: string;
      conversationId: string;
      agentId: string;
      text: string;
    }
  | { type: "cancel"; id: string }
  | { type: "resume"; id: string; after: number }
  | { type: "rpc"; id: string; method: string; params: object };

/** An event fovead sends back, or a local transport error. */
export type AgentEvent =
  | { type: "delta"; id: string; text: string; seq: number }
  | { type: "done"; id: string; seq: number }
  | {
      type: "error";
      id: string;
      message: string;
      /**
       * Present for an error that terminates a run. Absent for fovead's
       * control errors (`wire::error`): resume rejection, invalid request, or
       * a subscriber that fell behind. Those do not consume a run sequence.
       */
      seq?: number;
    }
  | { type: "result"; id: string; value: unknown };

/**
 * A local, in-memory connection to fovead.
 *
 * Events are delivered synchronously while a WebSocket message is handled, and
 * local errors (offline, invalid request, closed socket, sequence gap) are
 * delivered synchronously inside `send()` or the message handler. `subscribe`
 * returns an idempotent unsubscribe function.
 *
 * There is no reconnect and no automatic resend: after a socket closes, each
 * in-flight request receives one `error` event and later `send()` calls report
 * the offline reason instead of writing to the network. A sequence gap is
 * reported once; the caller decides whether to `send({ type: "resume", id,
 * after })` to replay the missing run events. Prompts are never re-sent
 * automatically.
 */
export interface Transport {
  send(request: Request): void;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  close(): void;
}
