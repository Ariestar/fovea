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
}
export interface CancelRequest {
  type: "cancel";
  id: string;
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
export interface DeltaEvent {
  type: "delta";
  id: string;
  text: string;
}
export interface DoneEvent {
  type: "done";
  id: string;
}
export interface ErrorEvent {
  type: "error";
  id: string;
  message: string;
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
export interface PermissionEvent {
  type: "permission";
  id: string;
  seq?: number;
  requestId: string;
  title: string;
  options: PermissionOption[];
}
export type AgentEvent =
  | DeltaEvent
  | DoneEvent
  | ErrorEvent
  | ResultEvent
  | ToolCallEvent
  | PlanEvent
  | PermissionEvent;
export type RunEvent =
  | DeltaEvent
  | DoneEvent
  | ErrorEvent
  | ToolCallEvent
  | PlanEvent
  | PermissionEvent;
/** What `createTransport()` returns; `Transport` in `src/transport.ts`. */
export interface TransportLike {
  send(request: OutboundRequest): void;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  close(): void;
}
export interface TransportConfig {
  url: string;
  token: string;
}
