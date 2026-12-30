import { expect, test } from "nsh/test";
import { FoveaClient } from "./client";
import type { AgentEvent, OutboundRequest, RunEvent, TransportLike } from "./protocol";
import { setLocale } from "nsh/i18n";

setLocale("zh-CN");

class LoopTransport implements TransportLike {
  readonly sent: OutboundRequest[] = [];
  private listeners = new Set<(event: AgentEvent) => void>();
  private closeListeners = new Set<() => void>();
  closed = false;

  send(request: OutboundRequest): void {
    this.sent.push(request);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  emit(event: AgentEvent): void {
    for (const listener of Array.from(this.listeners)) listener(event);
  }

  /** Simulates the socket closing underneath the client (not a manual close). */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of Array.from(this.closeListeners)) listener();
    this.closeListeners.clear();
  }

  close(): void {
    this.closed = true;
  }
}

test("correlates rpc results by id", async () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const pending = client.rpc<{ ok: boolean }>("homes.list");
  const sent = transport.sent[0];
  expect(sent.type).toBe("rpc");
  transport.emit({ type: "result", id: sent.id, value: { ok: true } });
  const value = await pending;
  expect(value.ok).toBe(true);
  client.close();
  expect(transport.closed).toBe(true);
});

test("rejects an rpc the server answers with an error event", async () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const pending = client.rpc("conversations.create");
  const sent = transport.sent[0];
  transport.emit({ type: "error", id: sent.id, message: "home not found" });
  await expect(pending).rejects.toThrow("home not found");
  client.close();
});

test("forwards run events and leaves rpc results out of them", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const runs: RunEvent[] = [];
  client.onRun((event) => runs.push(event));
  const pending = client.rpc("messages.list");
  const sent = transport.sent[0];
  transport.emit({ type: "result", id: sent.id, value: [] });
  transport.emit({ type: "delta", id: "p-1", text: "你" });
  transport.emit({ type: "delta", id: "p-1", text: "好" });
  transport.emit({ type: "done", id: "p-1" });
  expect(runs.length).toBe(3);
  expect(runs[0].type).toBe("delta");
  expect(runs[1]).toMatchObject({ type: "delta", id: "p-1", text: "好" });
  expect(runs[2].type).toBe("done");
  void pending;
  client.close();
});

test("prompt and cancel keep the caller's ids", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  client.prompt({
    type: "prompt",
    id: "p-9",
    homeId: "h",
    conversationId: "c",
    agentId: "a",
    text: "你好",
  });
  client.cancel("p-9");
  expect(transport.sent[0]).toMatchObject({ type: "prompt", id: "p-9", text: "你好" });
  expect(transport.sent[1]).toEqual({ type: "cancel", id: "p-9" });
  client.close();
});

test("close rejects work still waiting", async () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const pending = client.rpc("homes.list");
  client.close();
  await expect(pending).rejects.toThrow("连接已断开");
});

test("prompt carries permissionMode and new run events are forwarded", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const runs: RunEvent[] = [];
  client.onRun((event) => runs.push(event));
  client.prompt({
    type: "prompt",
    id: "p-mode",
    homeId: "h",
    conversationId: "c",
    agentId: "a",
    text: "你好",
    permissionMode: "full_access",
  });
  expect(transport.sent[0]).toMatchObject({
    type: "prompt",
    id: "p-mode",
    permissionMode: "full_access",
  });
  transport.emit({
    type: "plan",
    id: "p-mode",
    seq: 1,
    entries: [{ content: "确认", status: "in_progress" }],
  });
  transport.emit({
    type: "tool",
    id: "p-mode",
    seq: 2,
    callId: "c1",
    title: "运行测试",
    status: "in_progress",
    details: "bun test",
  });
  transport.emit({
    type: "permission",
    id: "p-mode",
    seq: 3,
    requestId: "r1",
    title: "允许？",
    options: [{ optionId: "allow_once", name: "允许", kind: "allow_once" }],
  });
  expect(runs.map((event) => event.type)).toEqual(["plan", "tool", "permission"]);
  expect(runs[1]).toMatchObject({ callId: "c1", status: "in_progress", details: "bun test" });
  client.close();
});

test("decidePermission sends the contract frame and routes its errors away from runs", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  const runs: RunEvent[] = [];
  const errors: string[] = [];
  client.onRun((event) => runs.push(event));
  client.decidePermission("req-1", null, (message) => errors.push(message));
  const sent = transport.sent[0];
  expect(sent).toMatchObject({
    type: "permissionDecision",
    requestId: "req-1",
    optionId: null,
  });
  expect(sent.type).toBe("permissionDecision");
  transport.emit({
    type: "error",
    id: sent.type === "permissionDecision" ? sent.id : "",
    message: "permission request is no longer pending",
  });
  expect(errors).toEqual(["permission request is no longer pending"]);
  expect(runs.length).toBe(0);

  client.decidePermission("req-1", "allow_once", (message) => errors.push(message));
  const second = transport.sent[1];
  expect(second).toMatchObject({
    type: "permissionDecision",
    requestId: "req-1",
    optionId: "allow_once",
  });
  // The run stream still receives ordinary delta/done events.
  transport.emit({ type: "delta", id: "p-1", text: "好" });
  transport.emit({ type: "done", id: "p-1" });
  expect(runs.map((event) => event.type)).toEqual(["delta", "done"]);
  client.close();
});

test("resume sends the explicit resume frame with the cursor", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  client.resume("run-7", 3);
  expect(transport.sent[0]).toEqual({ type: "resume", id: "run-7", after: 3 });
  client.close();
  client.resume("run-7", 4);
  expect(transport.sent.length).toBe(1);
});

test("a transport close rejects pending work and notifies onClose once", async () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  let closes = 0;
  const off = client.onClose(() => {
    closes += 1;
  });
  const pending = client.rpc("homes.list");
  transport.drop();
  await expect(pending).rejects.toThrow("连接已断开");
  expect(closes).toBe(1);
  expect(client.isDisconnected).toBe(true);
  off();
  // A manual close is not an unexpected transport close.
  const other = new LoopTransport();
  const manual = new FoveaClient(other);
  let manualCloses = 0;
  manual.onClose(() => {
    manualCloses += 1;
  });
  manual.close();
  expect(manualCloses).toBe(0);
  expect(other.closed).toBe(true);
});

test("decidePermission on a closed client reports the disconnect", () => {
  const transport = new LoopTransport();
  const client = new FoveaClient(transport);
  client.close();
  const errors: string[] = [];
  client.decidePermission("req-1", "allow_once", (message) => errors.push(message));
  expect(errors).toEqual(["连接已断开"]);
  expect(transport.sent.length).toBe(0);
});
