// @ts-nocheck
// Bun protocol tests for the NSH WebSocket bridge. Run with:
//   bun test apps/fovea/src/bridge.test.ts
// The app itself is type-checked and tested by NSH, whose tsconfig has no Bun
// types; NSH's `nsh test` also discovers `*.test.ts`, so the Bun runner is
// loaded only when the Bun runtime is present.

import { createTransport } from "./bridge";
import { CLIENT_CAPABILITIES, PROTOCOL_VERSION } from "./protocol";
import type { AgentEvent, Request, Transport } from "./transport";

const isBun = typeof (globalThis as any).Bun?.serve === "function";
// Under NSH these are no-ops, so `nsh test` sees a file with no tests instead
// of failing on a Bun-only module; under Bun the real runner replaces them.
let afterEach: any = () => {};
let describe: any = () => {};
let expect: any = () => {};
let test: any = () => {};
if (isBun) {
  const bunTest = ["bun", "test"].join(":");
  ({ afterEach, describe, expect, test } = await import(bunTest));
}

const TOKEN = "t".repeat(64);
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

function authFrame(token: string) {
  return {
    type: "auth",
    token,
    protocolVersion: PROTOCOL_VERSION,
    capabilities: [...CLIENT_CAPABILITIES],
  };
}

function authReady() {
  return {
    type: "ready",
    protocolVersion: PROTOCOL_VERSION,
    capabilities: [...CLIENT_CAPABILITIES],
  };
}

type Frame = Record<string, any>;

interface FakeState {
  connections: number;
  frames: Frame[];
  closes: Array<{ code: number; reason: string }>;
  authenticated: boolean;
}

interface FakeOptions {
  token?: string;
  reject?: "close" | "silent";
  authReply?: (socket: any, state: FakeState) => void;
  onRequest?: (frame: Frame, socket: any, state: FakeState) => void;
}

const servers: any[] = [];
const transports: Transport[] = [];

afterEach(() => {
  while (transports.length > 0) {
    try {
      transports.pop()!.close();
    } catch {
      // teardown is best-effort
    }
  }
  while (servers.length > 0) {
    try {
      servers.pop()!.stop(true);
    } catch {
      // teardown is best-effort
    }
  }
});

function fakeFovead(options: FakeOptions = {}) {
  const token = options.token ?? TOKEN;
  const state: FakeState = {
    connections: 0,
    frames: [],
    closes: [],
    authenticated: false,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, bunServer) {
      if (bunServer.upgrade(req, { data: { authed: false } })) return;
      return new Response("WebSocket upgrade failed", { status: 400 });
    },
    websocket: {
      open() {
        state.connections += 1;
      },
      message(socket, raw) {
        const text =
          typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        let frame: Frame;
        try {
          frame = JSON.parse(text);
        } catch {
          socket.close(4000, "test server received invalid JSON");
          return;
        }
        state.frames.push(frame);

        if (!socket.data.authed) {
          if (frame.type === "auth" && frame.token === token) {
            socket.data.authed = true;
            state.authenticated = true;
            if (options.authReply) options.authReply(socket, state);
            else {
              socket.send(
                JSON.stringify({
                  type: "ready",
                  protocolVersion: PROTOCOL_VERSION,
                  capabilities: [...CLIENT_CAPABILITIES],
                }),
              );
            }
          } else if (options.reject === "silent") {
            socket.terminate();
          } else {
            socket.close(1008, "unauthorized");
          }
          return;
        }

        options.onRequest?.(frame, socket, state);
      },
      close(_socket, code, reason) {
        state.closes.push({ code, reason });
      },
    },
  });

  servers.push(server);
  return { server, state, url: `ws://127.0.0.1:${server.port}/ws` };
}

function transportFor(config?: { url: string; token: string }): Transport {
  const transport = createTransport(config);
  transports.push(transport);
  return transport;
}

function record(transport: Transport) {
  const events: AgentEvent[] = [];
  const unsubscribe = transport.subscribe((event) => events.push(event));
  return {
    events,
    stop: unsubscribe,
    errorFor(id: string) {
      return events.find(
        (event) => event.type === "error" && event.id === id,
      ) as Extract<AgentEvent, { type: "error" }> | undefined;
    },
    errorsFor(id: string) {
      return events.filter(
        (event) => event.type === "error" && event.id === id,
      ) as Array<Extract<AgentEvent, { type: "error" }>>;
    },
  };
}

function prompt(id: string, text = "hello"): Request {
  return {
    type: "prompt",
    id,
    homeId: "home-1",
    conversationId: "conversation-1",
    agentId: "agent-1",
    text,
  };
}

function event(
  type: "delta" | "done" | "error",
  id: string,
  seq: number,
  extra: Record<string, unknown> = {},
) {
  return JSON.stringify({ type, id, seq, ...extra });
}

async function waitFor<T>(
  read: () => T | undefined | false,
  what: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value as T;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

describe("offline and configuration", () => {
  test("no config is offline and reports errors instead of throwing", () => {
    const transport = transportFor();
    const recorder = record(transport);

    expect(() => transport.send(prompt("p1"))).not.toThrow();
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0].type).toBe("error");
    expect(recorder.events[0].id).toBe("p1");
    expect(recorder.events[0].message).toContain("offline");
    expect(recorder.events[0].message).toContain("endpoint configured");

    transport.send(prompt("p2"));
    expect(recorder.events).toHaveLength(2);

    transport.close();
    expect(() => transport.close()).not.toThrow();
  });

  test("refuses remote ws, credentials, queries, bad hosts, and wrong paths", () => {
    const tokenInHost = "q".repeat(40);
    const cases = [
      {
        config: { url: "ws://fovead.example.com/ws", token: TOKEN },
        message: "remote endpoints must use wss",
      },
      {
        config: { url: "wss://user:pw@fovead.example.com/ws", token: TOKEN },
        message: "credentials",
      },
      {
        config: {
          url: `wss://fovead.example.com/ws?token=${TOKEN}`,
          token: TOKEN,
        },
        message: "query string or fragment",
      },
      {
        config: { url: "wss://fovead.example.com/ws#token", token: TOKEN },
        message: "query string or fragment",
      },
      {
        config: { url: "https://fovead.example.com/ws", token: TOKEN },
        message: "ws: or wss:",
      },
      {
        config: { url: "wss://fovead.example.com/socket", token: TOKEN },
        message: "/ws",
      },
      {
        config: { url: "wss://bad_host.example/ws", token: TOKEN },
        message: "invalid hostname",
      },
      {
        config: { url: "wss://-bad.example/ws", token: TOKEN },
        message: "invalid hostname",
      },
      {
        config: { url: "wss://bad-.example/ws", token: TOKEN },
        message: "invalid hostname",
      },
      {
        config: { url: "wss://a..b/ws", token: TOKEN },
        message: "invalid hostname",
      },
      {
        config: {
          url: `wss://${"a".repeat(64)}.example/ws`,
          token: TOKEN,
        },
        message: "invalid hostname",
      },
      {
        config: {
          url: `wss://${tokenInHost}.example/ws`,
          token: tokenInHost,
        },
        message: "must not appear",
      },
      {
        config: { url: "wss://exa mple.com/ws", token: TOKEN },
        message: "not a valid URL",
      },
      {
        config: { url: "wss://[zzzz]/ws", token: TOKEN },
        message: "not a valid URL",
      },
      {
        config: { url: "wss://fovead.example.com/ws", token: "short" },
        message: "at least 32",
      },
      {
        config: { url: "not a url", token: TOKEN },
        message: "valid URL",
      },
    ];

    for (const { config, message } of cases) {
      const transport = transportFor(config);
      const recorder = record(transport);
      transport.send(prompt("check"));
      const error = recorder.errorFor("check");
      expect(error).toBeDefined();
      expect(error!.message).toContain("offline");
      expect(error!.message).toContain(message);
      if (config.token.length >= 32) {
        expect(error!.message).not.toContain(config.token);
      }
      transport.close();
    }
  });

  test("accepts an explicit remote wss URL and authenticates over it", () => {
    const OriginalWebSocket = globalThis.WebSocket;
    const instances: any[] = [];

    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: any = null;
      onmessage: any = null;
      onerror: any = null;
      onclose: any = null;
      sent: string[] = [];
      constructor(public url: string) {
        instances.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = FakeWebSocket;
    const transport = transportFor({
      url: "wss://fovead.example.com:8443/ws",
      token: TOKEN,
    });
    try {
      expect(instances).toHaveLength(1);
      expect(instances[0].url).toBe("wss://fovead.example.com:8443/ws");
      expect(instances[0].url).not.toContain(TOKEN);

      instances[0].readyState = 1;
      instances[0].onopen();
      expect(JSON.parse(instances[0].sent[0])).toEqual(authFrame(TOKEN));

      instances[0].onmessage({ data: JSON.stringify(authReady()) });
      transport.send(prompt("p-remote"));
      expect(JSON.parse(instances[0].sent[1])).toEqual(prompt("p-remote"));
    } finally {
      transport.close();
      globalThis.WebSocket = OriginalWebSocket;
    }
  });

  test("subscribe is reusable, fan-outs, and unsubscribes idempotently", () => {
    const transport = transportFor();
    const a: AgentEvent[] = [];
    const b: AgentEvent[] = [];
    const unsubscribeA = transport.subscribe((event) => a.push(event));
    transport.subscribe((event) => b.push(event));

    transport.send(prompt("sub-1"));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);

    unsubscribeA();
    unsubscribeA();
    transport.send(prompt("sub-2"));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);
  });
});

describe("authenticated protocol", () => {
  test("sends auth first, then deltas and done with seq", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "hel" }));
        socket.send(event("delta", frame.id, 2, { text: "lo" }));
        socket.send(event("done", frame.id, 3));
      },
    });

    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p1", "hi"));

    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p1",
        ),
      "done event",
    );

    expect(fake.state.frames[0]).toEqual(authFrame(TOKEN));
    expect(fake.state.frames[1]).toEqual(prompt("p1", "hi"));
    expect(fake.state.connections).toBe(1);
    expect(fake.url).not.toContain(TOKEN);
    expect(fake.state.frames.slice(1).some((frame) => "token" in frame)).toBe(
      false,
    );

    const deltas = recorder.events.filter((event) => event.type === "delta");
    expect(deltas.map((event) => [event.text, event.seq])).toEqual([
      ["hel", 1],
      ["lo", 2],
    ]);
    const done = recorder.events.find((event) => event.type === "done");
    expect(done!.seq).toBe(3);
  });

  test("cancel reuses the prompt id and ends with done", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "one" }));
        } else if (frame.type === "cancel") {
          socket.send(event("done", frame.id, 2));
        }
      },
    });

    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-cancel"));

    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "delta" && event.id === "p-cancel",
        ),
      "delta before cancel",
    );
    transport.send({ type: "cancel", id: "p-cancel" });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p-cancel",
        ),
      "done after cancel",
    );

    expect(fake.state.frames[1]).toEqual(prompt("p-cancel"));
    expect(fake.state.frames[2]).toEqual({
      type: "cancel",
      id: "p-cancel",
    });
    expect(
      fake.state.frames.filter((frame) => frame.type === "cancel"),
    ).toHaveLength(1);
  });

  test("delivers rpc results with the request id", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "rpc") return;
        socket.send(
          JSON.stringify({
            type: "result",
            id: frame.id,
            value: { lines: [1, 2] },
          }),
        );
      },
    });

    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send({
      type: "rpc",
      id: "rpc-1",
      method: "store.listLines",
      params: { homeId: "home-1" },
    });

    const result = await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "result" && event.id === "rpc-1",
        ),
      "rpc result",
    );
    expect(result.value).toEqual({ lines: [1, 2] });
    expect(fake.state.frames[1]).toEqual({
      type: "rpc",
      id: "rpc-1",
      method: "store.listLines",
      params: { homeId: "home-1" },
    });
  });

  test("keeps transports isolated even when ids repeat", async () => {
    const fakeA = fakeFovead({
      token: TOKEN_A,
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "from A" }));
        socket.send(event("done", frame.id, 2));
      },
    });
    const fakeB = fakeFovead({
      token: TOKEN_B,
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "from B" }));
        socket.send(event("done", frame.id, 2));
      },
    });

    const transportA = transportFor({ url: fakeA.url, token: TOKEN_A });
    const transportB = transportFor({ url: fakeB.url, token: TOKEN_B });
    const recorderA = record(transportA);
    const recorderB = record(transportB);

    transportA.send(prompt("same-id"));
    transportB.send(prompt("same-id"));

    await waitFor(
      () =>
        recorderA.events.find(
          (event) => event.type === "done" && event.id === "same-id",
        ),
      "transport A done",
    );
    await waitFor(
      () =>
        recorderB.events.find(
          (event) => event.type === "done" && event.id === "same-id",
        ),
      "transport B done",
    );

    expect(
      recorderA.events
        .filter((event) => event.type === "delta")
        .map((event) => event.text),
    ).toEqual(["from A"]);
    expect(
      recorderB.events
        .filter((event) => event.type === "delta")
        .map((event) => event.text),
    ).toEqual(["from B"]);
    expect(fakeA.state.frames[0]).toEqual(authFrame(TOKEN_A));
    expect(fakeB.state.frames[0]).toEqual(authFrame(TOKEN_B));
  });
});

describe("local validation", () => {
  test("forwards model and non-model session config prompt fields", async () => {
    const received: any[] = [];
    const fake = fakeFovead({
      onRequest(frame) {
        received.push(frame);
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send({
      ...prompt("p-options"),
      model: "model-2",
      config: [{ id: "thought_level", value: "high" }],
      mode: "plan",
      workspaceGeneration: 5,
    });
    await waitFor(() => received.find((frame) => frame.id === "p-options"), "prompt forwarded");
    expect(recorder.errorFor("p-options")).toBeUndefined();
    expect(received.find((frame) => frame.id === "p-options")).toMatchObject({
      type: "prompt",
      model: "model-2",
      config: [{ id: "thought_level", value: "high" }],
      mode: "plan",
      workspaceGeneration: 5,
    });
  });

  test("rejects malformed requests without writing them", async () => {
    const fake = fakeFovead();
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    const bad: Array<{ request: any; message: string }> = [
      {
        request: { ...prompt("bad-cwd"), cwd: "/tmp" },
        message: "unexpected field",
      },
      {
        request: { ...prompt("bad-command"), command: "rm -rf /" },
        message: "unexpected field",
      },
      {
        request: { ...prompt("bad-model"), model: 42 },
        message: "prompt.model must be a string",
      },
      {
        request: { ...prompt("bad-config"), config: "thought_level=high" },
        message: "prompt.config must be an array",
      },
      {
        request: { ...prompt("bad-config-entry"), config: [{ id: "thought_level", value: "" }] },
        message: "prompt.config entries require id and value strings",
      },
      {
        request: { ...prompt("bad-mode"), mode: "" },
        message: "prompt.mode must be a non-empty string",
      },
      {
        request: { ...prompt("bad-mode-type"), mode: 7 },
        message: "prompt.mode must be a non-empty string",
      },
      {
        request: { ...prompt("bad-workspace-generation"), workspaceGeneration: -1 },
        message: "prompt.workspaceGeneration must be a non-negative safe integer",
      },
      {
        request: { ...prompt("bad-workspace-generation-type"), workspaceGeneration: "3" },
        message: "prompt.workspaceGeneration must be a non-negative safe integer",
      },
      {
        request: {
          ...prompt("bad-config-unknown"),
          config: [{ id: "thought_level", value: "high", extra: 1 }],
        },
        message: "prompt.config entries require id and value strings",
      },
      {
        request: {
          type: "prompt",
          id: "bad-missing-text",
          homeId: "h",
          conversationId: "c",
          agentId: "a",
        },
        message: "text must be a string",
      },
      {
        request: { type: "resume", id: "bad-type", after: 1, cwd: "/" },
        message: "unexpected field",
      },
      {
        request: { type: "resume", id: "bad-after-string", after: "1" },
        message: "non-negative safe integer",
      },
      {
        request: { type: "resume", id: "bad-after-float", after: 1.5 },
        message: "non-negative safe integer",
      },
      {
        request: { type: "resume", id: "bad-after-negative", after: -1 },
        message: "non-negative safe integer",
      },
      {
        request: {
          type: "resume",
          id: "bad-after-huge",
          after: Number.MAX_SAFE_INTEGER + 1,
        },
        message: "non-negative safe integer",
      },
      {
        request: {
          type: "rpc",
          id: "bad-params",
          method: "m",
          params: [],
        },
        message: "params must be a JSON object",
      },
      {
        request: {
          type: "rpc",
          id: "bad-nan",
          method: "m",
          params: { n: NaN },
        },
        message: "unsupported JSON number",
      },
      {
        request: {
          type: "rpc",
          id: "bad-undefined",
          method: "m",
          params: { n: undefined },
        },
        message: "unsupported JSON value",
      },
      {
        request: { type: "cancel", id: "x".repeat(129) },
        message: "at most 128",
      },
    ];

    for (const { request, message } of bad) {
      transport.send(request);
      const error = recorder.errorFor(request.id);
      expect(error).toBeDefined();
      expect(error!.message).toContain("invalid request");
      expect(error!.message).toContain(message);
    }

    expect(() => transport.send({ type: "cancel" })).toThrow(
      "id must be a string",
    );

    await waitFor(() => fake.state.authenticated, "server authentication");
    await Bun.sleep(40);
    expect(fake.state.frames).toHaveLength(1);
    expect(fake.state.frames[0]).toEqual(authFrame(TOKEN));
  });

  test("requires unique run ids and never re-prompts the same run", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "open" }));
        } else if (frame.type === "cancel") {
          socket.send(event("done", frame.id, 2));
        }
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("dup"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "delta" && event.id === "dup",
        ),
      "first delta",
    );

    transport.send(prompt("dup"));
    expect(recorder.errorFor("dup")!.message).toContain("already been used");

    transport.send({ type: "cancel", id: "missing" });
    expect(recorder.errorFor("missing")!.message).toContain(
      "must reference an in-flight prompt or resumed run",
    );

    await Bun.sleep(40);
    expect(
      fake.state.frames.slice(1).map((frame) => frame.type),
    ).toEqual(["prompt"]);

    transport.send({ type: "cancel", id: "dup" });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "dup",
        ),
      "done after cancel",
    );
    expect(
      fake.state.frames.slice(1).map((frame) => frame.type),
    ).toEqual(["prompt", "cancel"]);

    transport.send(prompt("dup"));
    expect(recorder.errorFor("dup")!.message).toContain("already been used");
  });
});

describe("sequences and resume", () => {
  test("explicit resume replays after a cursor and drops duplicate seqs", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "one" }));
          socket.send(event("delta", frame.id, 2, { text: "two" }));
        } else if (frame.type === "resume") {
          socket.send(event("delta", frame.id, 2, { text: "two" }));
          socket.send(event("delta", frame.id, 3, { text: "three" }));
          socket.send(event("done", frame.id, 4));
        }
      },
    });

    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("run-resume"));

    await waitFor(
      () =>
        recorder.events.filter(
          (event) => event.type === "delta" && event.id === "run-resume",
        ).length === 2,
      "two initial deltas",
    );
    expect(fake.state.frames.map((frame) => frame.type)).toEqual([
      "auth",
      "prompt",
    ]);

    transport.send({ type: "resume", id: "run-resume", after: 1 });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "run-resume",
        ),
      "done after resume",
    );

    expect(fake.state.frames[2]).toEqual({
      type: "resume",
      id: "run-resume",
      after: 1,
    });
    expect(
      recorder.events
        .filter((event) => event.type === "delta")
        .map((event) => event.text),
    ).toEqual(["one", "two", "three"]);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
  });

  test("reports a gap once, drops the future event, and resumes explicitly", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "one" }));
          socket.send(event("delta", frame.id, 3, { text: "three" }));
          socket.send(event("delta", frame.id, 4, { text: "four" }));
        } else if (frame.type === "resume") {
          socket.send(event("delta", frame.id, 2, { text: "two" }));
          socket.send(event("delta", frame.id, 3, { text: "three" }));
          socket.send(event("delta", frame.id, 4, { text: "four" }));
          socket.send(event("done", frame.id, 5));
        }
      },
    });

    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("gap"));

    await waitFor(
      () => recorder.errorsFor("gap").length > 0,
      "sequence gap error",
    );
    const gap = recorder.errorFor("gap")!;
    expect(gap.seq).toBeUndefined();
    expect(gap.message).toContain("sequence gap");
    expect(gap.message).toContain("expected seq 2");
    expect(gap.message).toContain("after: 1");
    expect(gap.message).toContain("no prompt was re-sent");
    await Bun.sleep(40);
    expect(recorder.errorsFor("gap")).toHaveLength(1);
    expect(
      recorder.events
        .filter((event) => event.type === "delta")
        .map((event) => event.text),
    ).toEqual(["one"]);
    expect(fake.state.frames.map((frame) => frame.type)).toEqual([
      "auth",
      "prompt",
    ]);

    transport.send({ type: "resume", id: "gap", after: 1 });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "gap",
        ),
      "done after gap resume",
    );

    expect(
      recorder.events
        .filter((event) => event.type === "delta")
        .map((event) => [event.text, event.seq]),
    ).toEqual([
      ["one", 1],
      ["two", 2],
      ["three", 3],
      ["four", 4],
    ]);
    expect(recorder.errorsFor("gap")).toHaveLength(1);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
    expect(fake.state.frames[2]).toEqual({
      type: "resume",
      id: "gap",
      after: 1,
    });
  });

  test("resumes an unknown run from a persisted cursor", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "resume") return;
        socket.send(event("delta", frame.id, 8, { text: "later" }));
        socket.send(event("done", frame.id, 9));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send({ type: "resume", id: "run-persisted", after: 7 });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "run-persisted",
        ),
      "done after persisted resume",
    );

    expect(fake.state.frames[1]).toEqual({
      type: "resume",
      id: "run-persisted",
      after: 7,
    });
    expect(
      recorder.events.find((event) => event.type === "delta")!.seq,
    ).toBe(8);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(0);
  });

  test("delivers a resume failure control error without a seq", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "resume") return;
        socket.send(
          JSON.stringify({
            type: "error",
            id: frame.id,
            message: "unknown run: run-missing",
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send({ type: "resume", id: "run-missing", after: 0 });
    const failure = await waitFor(
      () => recorder.errorFor("run-missing"),
      "resume failure error",
    );
    expect(failure.message).toBe("unknown run: run-missing");
    expect(failure.seq).toBeUndefined();
  });

  test("a run error carries seq and ends the run", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "partial" }));
        socket.send(
          event("error", frame.id, 2, { message: "agent failed" }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-run-error"));
    const failure = await waitFor(
      () => recorder.errorFor("p-run-error"),
      "run error",
    );
    expect(failure.message).toBe("agent failed");
    expect(failure.seq).toBe(2);

    transport.send(prompt("p-run-error"));
    expect(
      recorder
        .errorsFor("p-run-error")
        .some((error) => error.message.includes("already been used")),
    ).toBe(true);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
  });

  test("retries a refused resume with a different cursor", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "resume") return;
        if (frame.after === 7) {
          socket.send(
            JSON.stringify({
              type: "error",
              id: frame.id,
              message: "events after seq 7 are no longer retained",
            }),
          );
          return;
        }
        socket.send(event("delta", frame.id, 1, { text: "one" }));
        socket.send(event("done", frame.id, 2));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send({ type: "resume", id: "run-retry", after: 7 });
    await waitFor(
      () => recorder.errorsFor("run-retry").length > 0,
      "refused resume",
    );

    transport.send({ type: "resume", id: "run-retry", after: 0 });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "run-retry",
        ),
      "done after retry",
    );

    expect(
      fake.state.frames
        .filter((frame) => frame.type === "resume")
        .map((frame) => frame.after),
    ).toEqual([7, 0]);
    expect(
      recorder.events
        .filter((event) => event.type === "delta")
        .map((event) => event.seq),
    ).toEqual([1]);
    expect(recorder.errorsFor("run-retry")[0].seq).toBeUndefined();
  });

  test("guards resume cursors and duplicate resumes locally", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "one" }));
          if (frame.id === "finished") {
            socket.send(event("done", frame.id, 2));
          }
        }
        // A resume of "active" intentionally has no reply; it stays live.
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("active"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "delta" && event.id === "active",
        ),
      "active delta",
    );

    transport.send({ type: "resume", id: "active", after: 5 });
    expect(recorder.errorFor("active")!.message).toContain(
      "ahead of the last delivered seq 1",
    );

    transport.send({ type: "resume", id: "active", after: 1 });
    transport.send({ type: "resume", id: "active", after: 1 });
    expect(
      recorder
        .errorsFor("active")
        .some((error) => error.message.includes("already active")),
    ).toBe(true);

    await waitFor(
      () =>
        fake.state.frames.filter((frame) => frame.type === "resume").length ===
        1,
      "single resume frame",
    );
    expect(
      fake.state.frames.filter((frame) => frame.type === "resume"),
    ).toHaveLength(1);

    transport.send(prompt("finished"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "finished",
        ),
      "finished done",
    );
    transport.send({ type: "resume", id: "finished", after: 1 });
    const errors = recorder.errorsFor("finished");
    expect(errors.some((error) => error.message.includes("already finished"))).toBe(
      true,
    );
    expect(
      fake.state.frames.filter((frame) => frame.type === "resume"),
    ).toHaveLength(1);
  });
});

describe("disconnect and teardown", () => {
  test("reports auth rejection and never sends queued prompts", async () => {
    const fake = fakeFovead({ token: TOKEN_A });
    const transport = transportFor({ url: fake.url, token: TOKEN_B });
    const recorder = record(transport);

    transport.send(prompt("p-auth"));
    const error = await waitFor(
      () => recorder.errorFor("p-auth"),
      "auth rejection error",
    );
    expect(error.message).toContain("offline");
    expect(error.message).toContain("authentication did not complete");
    expect(error.message).toContain("not retried");
    expect(fake.state.frames.map((frame) => frame.type)).toEqual(["auth"]);
    expect(fake.state.connections).toBe(1);

    transport.send(prompt("p-auth-later"));
    expect(recorder.errorFor("p-auth-later")!.message).toContain("offline");

    await Bun.sleep(60);
    expect(fake.state.frames.map((frame) => frame.type)).toEqual(["auth"]);
    expect(fake.state.connections).toBe(1);
  });

  test("reports a silent auth drop like fovead's unauthenticated close", async () => {
    const fake = fakeFovead({ token: TOKEN_A, reject: "silent" });
    const transport = transportFor({ url: fake.url, token: TOKEN_B });
    const recorder = record(transport);

    transport.send(prompt("p-silent"));
    const error = await waitFor(
      () => recorder.errorFor("p-silent"),
      "silent auth rejection error",
    );
    expect(error.message).toContain("offline");
    expect(error.message).toContain("authentication did not complete");
    expect(fake.state.frames.map((frame) => frame.type)).toEqual(["auth"]);
  });

  test("fails in-flight requests after a disconnect and never re-prompts", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "partial" }));
        socket.close(1011, "boom");
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-drop"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "delta" && event.id === "p-drop",
        ),
      "partial delta",
    );
    const error = await waitFor(
      () => recorder.errorFor("p-drop"),
      "disconnect error",
    );
    expect(error.message).toContain("code 1011");
    expect(error.message).toContain("not retried");

    transport.send(prompt("p-after"));
    expect(recorder.errorFor("p-after")!.message).toContain("offline");

    await Bun.sleep(80);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
    expect(fake.state.connections).toBe(1);
  });

  test("close fails in-flight work once and is idempotent", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "open" }));
        }
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-close"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "delta" && event.id === "p-close",
        ),
      "delta before close",
    );

    transport.close();
    const errors = recorder.errorsFor("p-close");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("closed by the client");

    transport.close();
    expect(recorder.errorsFor("p-close")).toHaveLength(1);

    await waitFor(
      () => fake.state.closes.find((close) => close.code === 1000),
      "client close frame",
    );
    await Bun.sleep(40);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
  });

  test("subscribeClose notifies once on an unexpected close and once on manual close", async () => {
    const dropped = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") socket.close(1011, "boom");
      },
    });
    const first = transportFor({ url: dropped.url, token: TOKEN });
    let unexpected = 0;
    first.subscribeClose(() => {
      unexpected += 1;
    });
    first.send(prompt("p-drop-notify"));
    await waitFor(() => unexpected === 1, "unexpected close notification");
    await Bun.sleep(40);
    expect(unexpected).toBe(1);
    first.close();
    expect(unexpected).toBe(1);

    const manualServer = fakeFovead();
    const second = transportFor({ url: manualServer.url, token: TOKEN });
    let manual = 0;
    second.subscribeClose(() => {
      manual += 1;
    });
    second.send(prompt("p-manual-notify"));
    await waitFor(
      () => manualServer.state.frames.some((frame) => frame.type === "prompt"),
      "prompt reached the server",
    );
    second.close();
    expect(manual).toBe(1);
    second.close();
    expect(manual).toBe(1);
  });
});

describe("server frame validation", () => {
  test("closes on malformed JSON and fails in-flight requests", async () => {
    const fake = fakeFovead({
      onRequest(_frame, socket) {
        socket.send("{");
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-json"));
    const error = await waitFor(
      () => recorder.errorFor("p-json"),
      "protocol error",
    );
    expect(error.message).toContain("protocol error");
    expect(error.message).toContain("not retried");

    const closed = await waitFor(
      () => fake.state.closes.find((close) => close.code === 4002),
      "client protocol close",
    );
    expect(closed.code).toBe(4002);
  });

  test("closes on an event with the wrong field type", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        socket.send(
          JSON.stringify({ type: "delta", id: frame.id, text: 42, seq: 1 }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-bad-delta"));
    const error = await waitFor(
      () => recorder.errorFor("p-bad-delta"),
      "delta validation error",
    );
    expect(error.message).toContain("delta.text must be a string");
  });

  test("requires seq on delta and done", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        socket.send(JSON.stringify({ type: "delta", id: frame.id, text: "x" }));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-no-seq"));
    const error = await waitFor(
      () => recorder.errorFor("p-no-seq"),
      "missing seq error",
    );
    expect(error.message).toContain("delta.seq must be a positive safe integer");
  });

  test("closes when a frame arrives before ready", async () => {
    const fake = fakeFovead({
      authReply(socket) {
        socket.send(
          JSON.stringify({
            type: "delta",
            id: "p-early",
            text: "early",
            seq: 1,
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-early"));
    const error = await waitFor(
      () => recorder.errorFor("p-early"),
      "before-ready error",
    );
    expect(error.message).toContain("before");
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(0);
  });

  test("closes on a second ready", async () => {
    const fake = fakeFovead({
      authReply(socket) {
        socket.send(JSON.stringify(authReady()));
        socket.send(JSON.stringify(authReady()));
      },
      onRequest() {
        // Leave the prompt in flight.
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);

    transport.send(prompt("p-twice"));
    const error = await waitFor(
      () => recorder.errorFor("p-twice"),
      "second-ready error",
    );
    expect(error.message).toContain("second");
  });
});


describe("structured events and permission decisions", () => {
  test("prompt permissionMode and permissionDecision frames are forwarded", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(event("delta", frame.id, 1, { text: "ok" }));
        socket.send(event("done", frame.id, 2));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    const request = {
      ...prompt("p-mode"),
      permissionMode: "full_access",
    } as Request;
    transport.send(request);
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p-mode",
        ),
      "done for permissionMode prompt",
    );

    transport.send({
      type: "permissionDecision",
      id: "perm-1",
      requestId: "req-1",
      optionId: "allow_once",
    });
    transport.send({
      type: "permissionDecision",
      id: "perm-2",
      requestId: "req-2",
      optionId: null,
    });
    await waitFor(
      () =>
        fake.state.frames.filter((frame) => frame.type === "permissionDecision")
          .length === 2,
      "permissionDecision frames",
    );
    expect(fake.state.frames[1]).toEqual({
      type: "prompt",
      id: "p-mode",
      homeId: "home-1",
      conversationId: "conversation-1",
      agentId: "agent-1",
      text: "hello",
      permissionMode: "full_access",
    });
    expect(fake.state.frames[2]).toEqual({
      type: "permissionDecision",
      id: "perm-1",
      requestId: "req-1",
      optionId: "allow_once",
    });
    expect(fake.state.frames[3]).toEqual({
      type: "permissionDecision",
      id: "perm-2",
      requestId: "req-2",
      optionId: null,
    });
  });

  test("validates permissionMode and permissionDecision locally", async () => {
    const fake = fakeFovead();
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    const bad: Array<{ request: any; message: string }> = [
      {
        request: { ...prompt("bad-mode"), permissionMode: "always" },
        message: 'prompt.permissionMode must be "ask" or "full_access"',
      },
      {
        request: {
          type: "permissionDecision",
          id: "bad-req-missing",
          optionId: "allow_once",
        },
        message: "permissionDecision.requestId must be a non-empty string",
      },
      {
        request: {
          type: "permissionDecision",
          id: "bad-option-type",
          requestId: "req-1",
          optionId: 7,
        },
        message: "permissionDecision.optionId must be a string or null",
      },
      {
        request: {
          type: "permissionDecision",
          id: "bad-extra",
          requestId: "req-1",
          optionId: null,
          cwd: "/",
        },
        message: "unexpected field",
      },
    ];
    for (const { request, message } of bad) {
      transport.send(request);
      const error = recorder.errorFor(request.id);
      expect(error).toBeDefined();
      expect(error!.message).toContain("invalid request");
      expect(error!.message).toContain(message);
    }
    await waitFor(() => fake.state.authenticated, "server authentication");
    await Bun.sleep(40);
    expect(
      fake.state.frames.filter((frame) => frame.type !== "auth"),
    ).toHaveLength(0);
  });

  test("seq-bearing tool, plan and permission events use gap and resume rules", async () => {
    let resumed = false;
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(
            JSON.stringify({
              type: "plan",
              id: frame.id,
              seq: 1,
              entries: [{ content: "第一步", priority: "high", status: "in_progress" }],
            }),
          );
          // seq 2 is intentionally missing; seq 3 must be held and reported.
          socket.send(
            JSON.stringify({
              type: "tool",
              id: frame.id,
              seq: 3,
              callId: "call-1",
              title: "运行测试",
              kind: "execute",
              status: "in_progress",
              details: "bun test",
            }),
          );
          socket.send(
            JSON.stringify({
              type: "permission",
              id: frame.id,
              seq: 4,
              requestId: "req-1",
              title: "允许？",
              options: [{ optionId: "allow_once", name: "允许", kind: "allow_once" }],
            }),
          );
        } else if (frame.type === "resume") {
          resumed = true;
          expect(frame.after).toBe(1);
          socket.send(
            JSON.stringify({
              type: "tool",
              id: frame.id,
              seq: 2,
              callId: "call-1",
              title: "运行测试",
              kind: "execute",
              status: "in_progress",
              details: "bun test",
            }),
          );
          socket.send(
            JSON.stringify({
              type: "permission",
              id: frame.id,
              seq: 3,
              requestId: "req-1",
              title: "允许？",
              options: [{ optionId: "allow_once", name: "允许", kind: "allow_once" }],
            }),
          );
          // A replay duplicate at seq 2 must be dropped.
          socket.send(
            JSON.stringify({
              type: "tool",
              id: frame.id,
              seq: 2,
              callId: "call-1",
              title: "重复",
            }),
          );
          socket.send(event("done", frame.id, 4));
        }
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-structured"));
    const gap = await waitFor(
      () =>
        recorder.events.find(
          (event) =>
            event.type === "error" &&
            event.id === "p-structured" &&
            event.message.includes("sequence gap"),
        ),
      "sequence gap error",
    );
    expect(gap.message).toContain("seq 2");
    expect(recorder.events.some((event) => event.type === "tool")).toBe(false);
    expect(recorder.events.some((event) => event.type === "permission")).toBe(false);

    transport.send({ type: "resume", id: "p-structured", after: 1 });
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p-structured",
        ),
      "done after resume",
    );
    expect(resumed).toBe(true);
    expect(
      recorder.events.map((event) =>
        event.type === "result" ? "result" : `${event.type}:${"seq" in event ? event.seq : "-"}`,
      ),
    ).toEqual([
      "plan:1",
      "error:-",
      "tool:2",
      "permission:3",
      "done:4",
    ]);
    expect(
      recorder.events.filter(
        (event) => event.type === "error" && event.id === "p-structured",
      ),
    ).toHaveLength(1);
  });

  test("seq-less tool, plan and permission events are delivered as transient updates", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(
          JSON.stringify({
            type: "tool",
            id: frame.id,
            callId: "call-1",
            title: "读取文件",
          }),
        );
        socket.send(
          JSON.stringify({
            type: "plan",
            id: frame.id,
            entries: [{ content: "检查" }],
          }),
        );
        socket.send(
          JSON.stringify({
            type: "permission",
            id: frame.id,
            requestId: "req-1",
            title: "允许？",
            options: [],
          }),
        );
        socket.send(event("done", frame.id, 1));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-transient"));
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p-transient",
        ),
      "done after transient events",
    );
    expect(recorder.events.map((event) => event.type)).toEqual([
      "tool",
      "plan",
      "permission",
      "done",
    ]);
    expect(recorder.events[0]).toEqual({
      type: "tool",
      id: "p-transient",
      callId: "call-1",
      title: "读取文件",
    });
    expect(recorder.events[1]).toEqual({
      type: "plan",
      id: "p-transient",
      entries: [{ content: "检查" }],
    });
    expect(recorder.events[2]).toEqual({
      type: "permission",
      id: "p-transient",
      requestId: "req-1",
      title: "允许？",
      options: [],
    });
  });

  test("accepts fovead's null optional event fields as absent", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(
          JSON.stringify({
            type: "tool",
            id: frame.id,
            seq: 1,
            callId: "call-null",
            title: "读取文件",
            kind: null,
            status: null,
            details: null,
          }),
        );
        socket.send(event("done", frame.id, 2));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send({ ...prompt("p-null-fields"), permissionMode: null } as any);
    await waitFor(
      () =>
        recorder.events.find(
          (event) => event.type === "done" && event.id === "p-null-fields",
        ),
      "done after null-field tool event",
    );
    expect(fake.state.frames[1]).toEqual(prompt("p-null-fields"));
    expect(recorder.events[0]).toEqual({
      type: "tool",
      id: "p-null-fields",
      seq: 1,
      callId: "call-null",
      title: "读取文件",
    });
  });

  test("closes on malformed tool, plan and permission frames", async () => {
    const cases: Array<{ frame: Record<string, any>; message: string }> = [
      {
        frame: {
          type: "tool",
          callId: "",
          title: "x",
        },
        message: "tool.callId must be a non-empty string",
      },
      {
        frame: {
          type: "tool",
          callId: "c1",
          title: "x",
          details: 42,
        },
        message: "tool.details must be a string when present",
      },
      {
        frame: {
          type: "tool",
          callId: "c1",
          title: "x",
          seq: 0,
        },
        message: "tool.seq must be a positive safe integer when present",
      },
      {
        frame: {
          type: "plan",
          entries: [{ content: 1 }],
        },
        message: "plan entry content must be a string",
      },
      {
        frame: {
          type: "permission",
          requestId: "r1",
          title: "允许？",
          options: [{ optionId: "a", name: "允许" }],
        },
        message: "permission option kind must be a string",
      },
      {
        frame: {
          type: "permission",
          requestId: "",
          title: "允许？",
          options: [],
        },
        message: "permission.requestId must be a non-empty string",
      },
      {
        frame: {
          type: "commands",
          commands: [{ name: "", description: "x" }],
        },
        message: "commands.commands[].name must be a non-empty string",
      },
      {
        frame: {
          type: "commands",
          commands: [{ name: "compact", description: 42 }],
        },
        message: "commands.commands[].description must be a string when present",
      },
      {
        frame: {
          type: "config",
          current: null,
          models: "model-1",
        },
        message: "config.models must be an array",
      },
      {
        frame: {
          type: "config",
          current: null,
          models: [{ value: "", name: "Model" }],
        },
        message: "config.models[].value must be a non-empty string",
      },
      {
        frame: {
          type: "config",
          current: 42,
          models: [],
        },
        message: "config.current must be a string or null",
      },
      {
        frame: {
          type: "config",
          current: null,
          models: [],
          configs: [],
          mode: null,
        },
        message: "config.modes must be an array",
      },
      {
        frame: {
          type: "config",
          current: null,
          models: [],
          configs: [],
          mode: 7,
          modes: [],
        },
        message: "config.mode must be a string or null",
      },
    ];
    for (const [index, item] of cases.entries()) {
      const id = `p-bad-structured-${index}`;
      const fake = fakeFovead({
        onRequest(frame, socket) {
          socket.send(JSON.stringify({ ...item.frame, id: frame.id }));
        },
      });
      const transport = transportFor({ url: fake.url, token: TOKEN });
      const recorder = record(transport);
      transport.send(prompt(id));
      const error = await waitFor(
        () => recorder.errorFor(id),
        `validation error for ${item.frame.type}`,
      );
      expect(error.message).toContain("protocol error");
      expect(error.message).toContain(item.message);
      const closed = await waitFor(
        () => fake.state.closes.find((close) => close.code === 4002),
        "protocol close",
      );
      expect(closed.code).toBe(4002);
    }
  });

  test("delivers streamed agent thought chunks with sequence numbers", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(JSON.stringify({ type: "thought", id: frame.id, seq: 1, text: "thinking" }));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-thought"));
    const event = await waitFor(
      () => recorder.events.find((item) => item.type === "thought"),
      "thought event",
    );
    expect(event).toEqual({ type: "thought", id: "p-thought", seq: 1, text: "thinking" });
  });

  test("delivers agent slash commands advertised on a run", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(
          JSON.stringify({
            type: "commands",
            id: frame.id,
            seq: 1,
            commands: [{ name: "compact", description: "Compact context" }],
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-commands"));
    const event = await waitFor(
      () => recorder.events.find((item) => item.type === "commands"),
      "commands event",
    );
    expect(event).toEqual({
      type: "commands",
      id: "p-commands",
      seq: 1,
      commands: [{ name: "compact", description: "Compact context" }],
    });
  });

  test("delivers an advertised model config event before model deltas", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(
          JSON.stringify({
            type: "config",
            id: frame.id,
            seq: 1,
            current: "model-1",
            models: [
              { value: "model-1", name: "Model 1" },
              { value: "model-2", name: "" },
            ],
            configs: [
              {
                id: "thought_level",
                name: "Reasoning",
                current: "medium",
                values: [{ value: "high", name: "High" }],
              },
            ],
            mode: "plan",
            modes: [{ id: "plan", name: "Plan", description: "Read-only" }],
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-config"));
    const event = await waitFor(
      () => recorder.events.find((item) => item.type === "config"),
      "config event",
    );
    expect(event).toEqual({
      type: "config",
      id: "p-config",
      seq: 1,
      current: "model-1",
      models: [
        { value: "model-1", name: "Model 1" },
        { value: "model-2", name: "model-2" },
      ],
      configs: [
        {
          id: "thought_level",
          name: "Reasoning",
          current: "medium",
          values: [{ value: "high", name: "High" }],
        },
      ],
      mode: "plan",
      modes: [{ id: "plan", name: "Plan", description: "Read-only" }],
    });
  });

  test("delivers terminal output and exit without run sequence bookkeeping", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "rpc") return;
        socket.send(JSON.stringify({ type: "result", id: frame.id, value: { id: "term-1" } }));
        socket.send(JSON.stringify({ type: "terminal", id: "term-1", data: "hi\r\n" }));
        socket.send(JSON.stringify({ type: "terminalExit", id: "term-1", exitCode: 0 }));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send({ type: "rpc", id: "rpc-term", method: "terminal.start", params: {} });
    const exited = await waitFor(
      () => recorder.events.find((event) => event.type === "terminalExit"),
      "terminal exit",
    );
    expect(recorder.events.some((event) => event.type === "result" && event.id === "rpc-term")).toBe(true);
    expect(recorder.events.find((event) => event.type === "terminal")).toEqual({
      type: "terminal",
      id: "term-1",
      data: "hi\r\n",
    });
    expect(exited).toEqual({ type: "terminalExit", id: "term-1", exitCode: 0 });
  });

  test("rejects a terminal exit frame with a non-integer exit code", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        socket.send(JSON.stringify({ type: "terminalExit", id: frame.id, exitCode: "0" }));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send({ type: "rpc", id: "rpc-bad-term", method: "terminal.start", params: {} });
    const error = await waitFor(() => recorder.errorFor("rpc-bad-term"), "terminal validation error");
    expect(error.message).toContain("terminalExit.exitCode");
  });

  test("delivers permission evidence fields and rejects malformed diffs", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type !== "prompt") return;
        socket.send(
          JSON.stringify({
            type: "permission",
            id: frame.id,
            seq: 1,
            requestId: "req-1",
            title: "Write file",
            kind: "edit",
            details: "{\"path\":\"src/main.ts\"}",
            diffs: [{ path: "src/main.ts", patch: "--- a/src/main.ts\n+++ b/src/main.ts\n" }],
            locations: [{ path: "src/main.ts", line: 3 }],
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-evidence"));
    const event = await waitFor(
      () => recorder.events.find((item) => item.type === "permission" && item.id === "p-evidence"),
      "permission evidence",
    );
    expect(event.kind).toBe("edit");
    expect(event.diffs).toEqual([
      { path: "src/main.ts", patch: "--- a/src/main.ts\n+++ b/src/main.ts\n" },
    ]);
    expect(event.locations).toEqual([{ path: "src/main.ts", line: 3 }]);

    const bad = fakeFovead({
      onRequest(frame, socket) {
        socket.send(
          JSON.stringify({
            type: "permission",
            id: frame.id,
            seq: 1,
            requestId: "req-2",
            title: "Write file",
            diffs: [{ path: "src/main.ts", patch: 42 }],
            options: [],
          }),
        );
      },
    });
    const badTransport = transportFor({ url: bad.url, token: TOKEN });
    const badRecorder = record(badTransport);
    badTransport.send(prompt("p-bad-evidence"));
    const error = await waitFor(
      () => badRecorder.errorFor("p-bad-evidence"),
      "permission evidence validation error",
    );
    expect(error.message).toContain("permission.diffs");
  });
});

describe("handshake negotiation and structured errors", () => {
  test("rejects a ready frame without a protocol version", async () => {
    const fake = fakeFovead({
      authReply(socket) {
        socket.send(JSON.stringify({ type: "ready" }));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-unversioned"));
    const error = await waitFor(
      () => recorder.errorFor("p-unversioned"),
      "unversioned ready error",
    );
    expect(error.message).toContain("ready.protocolVersion must be a positive safe integer");
    expect(fake.state.frames.filter((frame) => frame.type === "prompt")).toHaveLength(0);
  });

  test("negotiates the protocol version and capabilities in an extended ready", async () => {
    const fake = fakeFovead({
      authReply(socket) {
        socket.send(
          JSON.stringify({
            type: "ready",
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ["structuredErrors", "workspaceGeneration"],
            futureField: true,
          }),
        );
      },
      onRequest(frame, socket) {
        if (frame.type === "prompt") socket.send(event("done", frame.id, 1));
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    expect(fake.state.frames).toHaveLength(0);
    transport.send(prompt("p-negotiated"));
    await waitFor(
      () => recorder.events.find((item) => item.type === "done" && item.id === "p-negotiated"),
      "done after negotiated handshake",
    );
    expect(fake.state.frames[0]).toEqual(authFrame(TOKEN));
    expect(transport.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(transport.capabilities).toEqual(["structuredErrors", "workspaceGeneration"]);
  });

  test("rejects an unsupported server protocol version before flushing queued requests", async () => {
    const fake = fakeFovead({
      authReply(socket) {
        socket.send(
          JSON.stringify({
            type: "ready",
            protocolVersion: PROTOCOL_VERSION + 1,
            capabilities: [],
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-unsupported"));
    const error = await waitFor(
      () => recorder.errorFor("p-unsupported"),
      "unsupported protocol error",
    );
    expect(error.message).toContain("unsupported server protocol version");
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(0);
  });

  test("passes the structured subscriber lag code and keeps the run resumable", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        if (frame.type === "prompt") {
          socket.send(event("delta", frame.id, 1, { text: "partial" }));
          socket.send(
            JSON.stringify({
              type: "error",
              id: frame.id,
              code: "SUBSCRIBER_LAGGED",
              message: "subscriber fell behind; resume from last sequence",
            }),
          );
        } else if (frame.type === "resume") {
          socket.send(event("delta", frame.id, 2, { text: "recovered" }));
          socket.send(event("done", frame.id, 3));
        }
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-lag"));
    const lag = await waitFor(() => recorder.errorFor("p-lag"), "lag control error");
    expect(lag.code).toBe("SUBSCRIBER_LAGGED");
    expect(lag.seq).toBeUndefined();

    transport.send({ type: "resume", id: "p-lag", after: 1 });
    await waitFor(
      () => recorder.events.find((item) => item.type === "done" && item.id === "p-lag"),
      "done after lag resume",
    );
    expect(
      recorder.events
        .filter((item) => item.type === "delta")
        .map((item) => [item.text, item.seq]),
    ).toEqual([
      ["partial", 1],
      ["recovered", 2],
    ]);
    expect(
      fake.state.frames.filter((frame) => frame.type === "prompt"),
    ).toHaveLength(1);
  });

  test("closes on an unknown structured error code", async () => {
    const fake = fakeFovead({
      onRequest(frame, socket) {
        socket.send(
          JSON.stringify({
            type: "error",
            id: frame.id,
            code: "NOT_A_CODE",
            message: "unknown",
          }),
        );
      },
    });
    const transport = transportFor({ url: fake.url, token: TOKEN });
    const recorder = record(transport);
    transport.send(prompt("p-bad-code"));
    const error = await waitFor(
      () => recorder.errorFor("p-bad-code"),
      "unknown code protocol error",
    );
    expect(error.message).toContain("error.code must be one of");
    const closed = await waitFor(
      () => fake.state.closes.find((close) => close.code === 4002),
      "protocol close",
    );
    expect(closed.code).toBe(4002);
  });
});
