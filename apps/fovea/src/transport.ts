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
 * client → fovead: { type: "prompt", id, homeId, conversationId, agentId, text, permissionMode? }
 * client → fovead: { type: "cancel", id }
 * client → fovead: { type: "resume", id, after }
 * client → fovead: { type: "rpc", id, method, params }
 * client → fovead: { type: "permissionDecision", id, requestId, optionId }
 * fovead → client: { type: "delta", id, text, seq }
 * fovead → client: { type: "tool", id, seq?, callId, title, kind?, status?, details? }
 * fovead → client: { type: "plan", id, seq?, entries }
 * fovead → client: { type: "permission", id, seq?, requestId, title, options }
 * fovead → client: { type: "done", id, seq }
 * fovead → client: { type: "error", id, message, seq }
 * fovead → client: { type: "error", id, message }        (control errors)
 * fovead → client: { type: "result", id, value }
 * ```
 *
 * Run events are numbered per run from 1. `resume` asks fovead to replay every
 * retained event with `seq > after` and then continue with live events; it does
 * not start or repeat a prompt. Tool, plan and permission events may carry a
 * `seq` and then follow the same ordered replay rules, or omit it and are
 * delivered as transient run updates. A control error (resume rejected,
 * invalid request, subscriber fell behind) has no `seq` and is not part of a
 * run stream. `optionId: null` answers the permission request as cancelled.
 *
 * This file is types only. The implementation is in `./bridge.ts`.
 */

/** A request the UI sends to fovead. `id` is required on every request. */
export type PermissionMode = "ask" | "full_access";
export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}
export type Request =
  | {
      type: "prompt";
      id: string;
      homeId: string;
      conversationId: string;
      agentId: string;
      text: string;
      /** Sent when the selected agent declares its permission policy. */
      permissionMode?: PermissionMode;
    }
  | { type: "cancel"; id: string }
  | { type: "resume"; id: string; after: number }
  | { type: "rpc"; id: string; method: string; params: object }
  | {
      type: "permissionDecision";
      id: string;
      requestId: string;
      /** `null` answers the permission request as cancelled. */
      optionId: string | null;
    };

/** An event fovead sends back, or a local transport error. */
export interface ModelChoice {
  value: string;
  name: string;
}

export interface AgentCommandInfo {
  name: string;
  description: string;
}

export interface AgentConfigOptionInfo {
  id: string;
  name: string;
  current: string | null;
  values: ModelChoice[];
}

export interface AgentModeInfo {
  id: string;
  name: string;
  description: string;
}

export type AgentEvent =
  | {
      type: "commands";
      id: string;
      seq?: number;
      commands: AgentCommandInfo[];
    }
  | {
      type: "config";
      id: string;
      seq?: number;
      current: string | null;
      models: ModelChoice[];
      configs: AgentConfigOptionInfo[];
      mode: string | null;
      modes: AgentModeInfo[];
    }
  | { type: "thought"; id: string; text: string; seq: number }
  | { type: "delta"; id: string; text: string; seq: number }
  | {
      type: "tool";
      id: string;
      seq?: number;
      callId: string;
      title: string;
      kind?: string;
      status?: string;
      details?: string;
    }
  | { type: "plan"; id: string; seq?: number; entries: PlanEntry[] }
  | {
      type: "permission";
      id: string;
      seq?: number;
      requestId: string;
      title: string;
      kind?: string;
      details?: string;
      diffs?: { path: string; patch: string }[];
      locations?: { path: string; line?: number }[];
      options: PermissionOption[];
    }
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
      /** Present on the bridge's local sequence-gap report. */
      reason?: "sequence-gap";
    }
  | { type: "result"; id: string; value: unknown }
  | { type: "terminal"; id: string; data: string }
  | { type: "terminalExit"; id: string; exitCode: number | null; error?: string };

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
 * the offline reason instead of writing to the network. `subscribeClose`
 * notifies listeners once when the socket closes or the transport terminates,
 * so the app can create a fresh transport and resume active runs. A sequence
 * gap is reported once; the caller decides whether to `send({ type: "resume",
 * id, after })` to replay the missing run events. Prompts are never re-sent
 * automatically.
 */
export interface Transport {
  send(request: Request): void;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /** Notifies once when this transport closes or terminates. */
  subscribeClose(listener: () => void): () => void;
  close(): void;
}
