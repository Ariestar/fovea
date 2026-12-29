// @ts-nocheck
// Bun protocol tests for the NSH WebSocket bridge. Run with:
//   bun test apps/fovea/src/bridge.test.ts
// The app itself is type-checked and tested by NSH, whose tsconfig has no Bun
// types; NSH's `nsh test` also discovers `*.test.ts`, so the Bun runner is
// loaded only when the Bun runtime is present.

import { createTransport } from "./bridge";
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
            else socket.send('{"type":"ready"}');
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
      expect(JSON.parse(instances[0].sent[0])).toEqual({
        type: "auth",
        token: TOKEN,
      });

      instances[0].onmessage({ data: '{"type":"ready"}' });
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
  test("sends auth first, then numbers deltas and done with seq", async () => {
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

    expect(fake.state.frames[0]).toEqual({ type: "auth", token: TOKEN });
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
    expect(fakeA.state.frames[0]).toEqual({ type: "auth", token: TOKEN_A });
    expect(fakeB.state.frames[0]).toEqual({ type: "auth", token: TOKEN_B });
  });
});

describe("local validation", () => {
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
    expect(fake.state.frames[0]).toEqual({ type: "auth", token: TOKEN });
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
        socket.send('{"type":"ready"}');
        socket.send('{"type":"ready"}');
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
