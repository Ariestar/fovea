/**
 * The app-facing view of the fovead bridge contract.
 *
 * `src/bridge.ts` (owned by the transport author) creates the `Transport`;
 * this module only names the frames the UI sends and receives, so the store,
 * the client and the tests can be written and exercised without the socket.
 */

export interface PromptRequest {
  type: "prompt";
  id: string;
  homeId: string;
  conversationId: string;
  agentId: string;
  text: string;
}

export interface CancelRequest {
  type: "cancel";
  id: string;
}

export interface RpcRequest {
  type: "rpc";
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export type OutboundRequest = PromptRequest | CancelRequest | RpcRequest;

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

export type AgentEvent = DeltaEvent | DoneEvent | ErrorEvent | ResultEvent;
export type RunEvent = DeltaEvent | DoneEvent | ErrorEvent;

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
