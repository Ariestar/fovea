import { expect, test } from "nsh/test";
import { parseLocalHandshake, stopLocalDaemon } from "./local-daemon";
import type { LocalDaemonChild, LocalDaemonHandle } from "./local-daemon";

function fakeDaemon(emitExit = true) {
  let exit: ((info?: { code?: number | null }) => void) | null = null;
  let kills = 0;
  const child: LocalDaemonChild = {
    on(event, handler) {
      if (event === "exit") exit = handler as (info?: { code?: number | null }) => void;
      return child;
    },
    kill() {
      kills += 1;
      if (emitExit) exit?.({ code: 0 });
    },
  };
  const handle: LocalDaemonHandle = {
    url: "ws://127.0.0.1:51234/ws",
    token: "a".repeat(64),
    child,
  };
  return { handle, kills: () => kills };
}

test("local daemon handshake accepts only loopback ws URLs with a long token", () => {
  expect(
    parseLocalHandshake(
      JSON.stringify({ type: "local", url: "ws://127.0.0.1:51234/ws", token: "a".repeat(64) }),
    ),
  ).toEqual({
        url: "ws://127.0.0.1:51234/ws",
        token: "a".repeat(64),
        persistent: false,
        serve: false,
      });
  expect(parseLocalHandshake("not json")).toBeNull();
  expect(
    parseLocalHandshake(
      JSON.stringify({ type: "local", url: "ws://10.0.0.2:51234/ws", token: "a".repeat(64) }),
    ),
  ).toBeNull();
  expect(
    parseLocalHandshake(
      JSON.stringify({ type: "local", url: "ws://127.0.0.1:51234/ws", token: "short" }),
    ),
  ).toBeNull();
});

test("stopping a local daemon kills once and resolves after the child exits", async () => {
  const fake = fakeDaemon();
  await stopLocalDaemon(fake.handle);
  await stopLocalDaemon(fake.handle);
  expect(fake.kills()).toBe(1);
});

test("stopping a local daemon waits for a child that does not exit", async () => {
  const fake = fakeDaemon(false);
  await stopLocalDaemon(fake.handle, 5);
  expect(fake.kills()).toBe(1);
});

test("stopping a local daemon ignores a kill error from an already exited child", async () => {
  const child: LocalDaemonChild = {
    kill() {
      throw new Error("already exited");
    },
  };
  await stopLocalDaemon({ url: "ws://127.0.0.1:51234/ws", token: "a".repeat(64), child });
});

test("persistent daemon handshake is retained and explicit quit does not kill it", async () => {
  expect(
    parseLocalHandshake(
      JSON.stringify({
        type: "local",
        url: "ws://127.0.0.1:47831/ws",
        token: "b".repeat(64),
        persistent: true,
        serve: true,
      }),
    ),
  ).toEqual({
    url: "ws://127.0.0.1:47831/ws",
    token: "b".repeat(64),
    persistent: true,
    serve: true,
  });
  const fake = fakeDaemon();
  fake.handle.persistent = true;
  fake.handle.serve = true;
  await stopLocalDaemon(fake.handle);
  expect(fake.kills()).toBe(0);
});
