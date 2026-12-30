/**
 * The single TypeScript definition of the wire contract between the Fovea UI
 * and `fovead`.
 *
 * `src/bridge.ts` is the runtime validator and transport; `contracts/wire.json`
 * is the cross-language contract file checked by both Rust and TypeScript
 * tests. Every frame after the handshake carries an `id`: a prompt's `id` is
 * reused by its `cancel` and `resume`, and the server replies with events that
 * carry the same `id`.
 *
 * ```text
 * client → fovead: { type: "auth", token, protocolVersion?, capabilities? }
 * fovead → client: { type: "ready", protocolVersion?, capabilities? }
 * client → fovead: { type: "prompt", id, homeId, conversationId, agentId, text,
 *                    permissionMode?, model?, config?, mode?, workspaceGeneration? }
 * client → fovead: { type: "cancel", id }
 * client → fovead: { type: "resume", id, after }
 * client → fovead: { type: "rpc", id, method, params }
 * client → fovead: { type: "permissionDecision", id, requestId, optionId }
 * fovead → client: { type: "delta", id, text, seq }
 * fovead → client: { type: "tool", id, seq?, callId, title, kind?, status?, details? }
 * fovead → client: { type: "plan", id, seq?, entries }
 * fovead → client: { type: "permission", id, seq?, requestId, title, options }
 * fovead → client: { type: "done", id, seq }
 * fovead → client: { type: "error", id, message, code?, seq? }
 * fovead → client: { type: "result", id, value }
 * ```
 *
 * A legacy handshake (`{ type: "auth", token }` / `{ type: "ready" }`) is
 * accepted so older peers keep working. When a client sends a protocol
 * version, the server replies with the negotiated version and capabilities.
 *
 * Run events are numbered per run from 1. `resume` asks fovead to replay every
 * retained event with `seq > after` and then continue with live events; it does
 * not start or repeat a prompt. Tool, plan and permission events may carry a
 * `seq` and then follow the same ordered replay rules, or omit it and are
 * delivered as transient run updates. A control error (resume rejection,
 * invalid request, subscriber lag) has no `seq` and is not part of a run
 * stream. `optionId: null` answers the permission request as cancelled.
 */

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL_VERSIONS = [PROTOCOL_VERSION] as const;
export const CLIENT_CAPABILITIES = [
  "structuredErrors",
  "workspaceGeneration",
] as const;
export const SERVER_CAPABILITIES = [
  "structuredErrors",
  "workspaceGeneration",
  "replay",
  "terminals",
] as const;

/** Structured codes fovead may attach to an `error` frame. */
export const WIRE_ERROR_CODES = [
  "SUBSCRIBER_LAGGED",
  "REPLAY_EXPIRED",
  "RUN_FAILED",
  "RUN_CANCELLED",
  "SCOPE_CHANGED",
] as const;
export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number];

/** Local transport/protocol codes emitted by the bridge itself. */
export const LOCAL_ERROR_CODES = [
  "TRANSPORT_OFFLINE",
  "INVALID_REQUEST",
  "SEQUENCE_GAP",
] as const;
export type LocalErrorCode = (typeof LOCAL_ERROR_CODES)[number];

export type ErrorCode = WireErrorCode | LocalErrorCode;

export function isWireErrorCode(value: unknown): value is WireErrorCode {
  return (
    typeof value === "string" &&
    (WIRE_ERROR_CODES as readonly string[]).includes(value)
  );
}

export type PermissionMode = "ask" | "full_access";

export interface PromptConfig {
  id: string;
  value: string;
}

export interface PromptRequest {
  type: "prompt";
  id: string;
  homeId: string;
  conversationId: string;
  agentId: string;
  text: string;
  /** Sent when the selected agent declares its permission policy. */
  permissionMode?: PermissionMode;
  /** Per-conversation model override recorded with the run. */
  model?: string;
  /** Non-model session config values applied before the prompt. */
  config?: PromptConfig[];
  /** ACP session mode applied through `session/set_mode` before the prompt. */
  mode?: string;
  /** Workspace identity generation the prompt was prepared for. */
  workspaceGeneration?: number;
}
export interface CancelRequest {
  type: "cancel";
  id: string;
}
/** Replay retained run events with `seq > after`; never re-sends a prompt. */
export interface ResumeRequest {
  type: "resume";
  id: string;
  after: number;
}
export interface PermissionDecisionRequest {
  type: "permissionDecision";
  id: string;
  requestId: string;
  /** `null` answers the permission request as cancelled. */
  optionId: string | null;
}
export interface RpcRequest {
  type: "rpc";
  id: string;
  method: string;
  params: Record<string, unknown>;
}
export type OutboundRequest =
  | PromptRequest
  | CancelRequest
  | PermissionDecisionRequest
  | RpcRequest;
/** Requests the client can put on a transport, including explicit resume. */
export type Request = OutboundRequest | ResumeRequest;
export type TransportRequest = Request;

export const PROMPT_FIELDS = [
  "type",
  "id",
  "homeId",
  "conversationId",
  "agentId",
  "text",
  "permissionMode",
  "model",
  "config",
  "mode",
  "workspaceGeneration",
] as const;
export const CANCEL_FIELDS = ["type", "id"] as const;
export const RESUME_FIELDS = ["type", "id", "after"] as const;
export const PERMISSION_DECISION_FIELDS = [
  "type",
  "id",
  "requestId",
  "optionId",
] as const;
export const RPC_FIELDS = ["type", "id", "method", "params"] as const;

export const REQUEST_FIELDS = {
  prompt: PROMPT_FIELDS,
  cancel: CANCEL_FIELDS,
  resume: RESUME_FIELDS,
  permissionDecision: PERMISSION_DECISION_FIELDS,
  rpc: RPC_FIELDS,
} as const;

export interface AuthFrame {
  type: "auth";
  token: string;
  protocolVersion?: number;
  capabilities?: string[];
}

export interface ReadyFrame {
  type: "ready";
  protocolVersion?: number;
  capabilities?: string[];
}

export interface AgentCommandInfo {
  name: string;
  description: string;
  inputHint?: string;
}
export interface CommandsEvent {
  type: "commands";
  id: string;
  seq?: number;
  commands: AgentCommandInfo[];
}
export interface ModelChoice {
  value: string;
  name: string;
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
export interface ConfigEvent {
  type: "config";
  id: string;
  seq?: number;
  current: string | null;
  models: ModelChoice[];
  configs: AgentConfigOptionInfo[];
  mode: string | null;
  modes: AgentModeInfo[];
}
export interface ThoughtEvent {
  type: "thought";
  id: string;
  text: string;
  /** Required on the wire; optional for synthetic/domain run events. */
  seq?: number;
}
export interface DeltaEvent {
  type: "delta";
  id: string;
  text: string;
  /** Required on the wire; optional for synthetic/domain run events. */
  seq?: number;
}
export interface DoneEvent {
  type: "done";
  id: string;
  /** Required on the wire; optional for synthetic/domain run events. */
  seq?: number;
}
export interface ErrorEvent {
  type: "error";
  id: string;
  message: string;
  /** Absent on fovead control errors, which do not consume a run sequence. */
  seq?: number;
  /** Structured classification; never infer state from the message text. */
  code?: ErrorCode;
  /** Present on the bridge's local sequence-gap report. */
  reason?: "sequence-gap";
}
export interface ResultEvent {
  type: "result";
  id: string;
  value: unknown;
}
export interface ToolCallEvent {
  type: "tool";
  id: string;
  seq?: number;
  callId: string;
  title: string;
  kind?: string;
  status?: string;
  details?: string;
}
export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}
export interface PlanEvent {
  type: "plan";
  id: string;
  seq?: number;
  entries: PlanEntry[];
}
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}
export interface PermissionDiff {
  path: string;
  patch: string;
}
export interface PermissionLocation {
  path: string;
  line?: number;
}
export interface PermissionEvent {
  type: "permission";
  id: string;
  seq?: number;
  requestId: string;
  title: string;
  kind?: string;
  details?: string;
  diffs?: PermissionDiff[];
  locations?: PermissionLocation[];
  options: PermissionOption[];
}
/** Output pushed by a daemon terminal session; `id` is the terminal id. */
export interface TerminalEvent {
  type: "terminal";
  id: string;
  data: string;
}
export interface TerminalExitEvent {
  type: "terminalExit";
  id: string;
  exitCode: number | null;
  error?: string;
}
export type AgentEvent =
  | CommandsEvent
  | ConfigEvent
  | ThoughtEvent
  | DeltaEvent
  | DoneEvent
  | ErrorEvent
  | ResultEvent
  | ToolCallEvent
  | PlanEvent
  | PermissionEvent
  | TerminalEvent
  | TerminalExitEvent;
export type RunEvent =
  | CommandsEvent
  | ConfigEvent
  | ThoughtEvent
  | DeltaEvent
  | DoneEvent
  | ErrorEvent
  | ToolCallEvent
  | PlanEvent
  | PermissionEvent;

export const EVENT_FIELDS = {
  commands: ["type", "id", "seq", "commands"],
  config: ["type", "id", "seq", "current", "models", "configs", "mode", "modes"],
  thought: ["type", "id", "seq", "text"],
  delta: ["type", "id", "seq", "text"],
  done: ["type", "id", "seq"],
  error: ["type", "id", "seq", "message", "code", "reason"],
  result: ["type", "id", "value"],
  tool: ["type", "id", "seq", "callId", "title", "kind", "status", "details"],
  plan: ["type", "id", "seq", "entries"],
  permission: [
    "type",
    "id",
    "seq",
    "requestId",
    "title",
    "kind",
    "details",
    "diffs",
    "locations",
    "options",
  ],
  terminal: ["type", "id", "data"],
  terminalExit: ["type", "id", "exitCode", "error"],
} as const;

/** What `createTransport()` returns; `Transport` in `src/transport.ts`. */
export interface TransportLike {
  send(request: TransportRequest): void;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  /** Optional: transports that can lose their socket notify once on close. */
  subscribeClose?(listener: () => void): () => void;
  close(): void;
}
export interface TransportConfig {
  url: string;
  token: string;
}
