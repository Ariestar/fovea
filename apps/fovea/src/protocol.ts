/**
 * The app-facing view of the fovead bridge contract.
 *
 * `src/bridge.ts` (owned by the transport author) creates the `Transport`;
 * this module only names the frames the UI sends and receives, so the store,
 * the client and the tests can be written and exercised without the socket.
 */
import type { PermissionMode } from "./transport";
export type { PermissionMode } from "./transport";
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
  config?: { id: string; value: string }[];
  /** ACP session mode applied through `session/set_mode` before the prompt. */
  mode?: string;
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
export type TransportRequest = OutboundRequest | ResumeRequest;
export interface AgentCommandInfo {
  name: string;
  description: string;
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
  seq?: number;
}
export interface DeltaEvent {
  type: "delta";
  id: string;
  text: string;
  seq?: number;
}
export interface DoneEvent {
  type: "done";
  id: string;
  seq?: number;
}
export interface ErrorEvent {
  type: "error";
  id: string;
  message: string;
  seq?: number;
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
