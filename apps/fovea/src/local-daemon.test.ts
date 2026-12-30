import { expect, test } from "nsh/test";
import { parseLocalHandshake } from "./local-daemon";

test("local daemon handshake accepts only loopback ws URLs with a long token", () => {
  expect(
    parseLocalHandshake(
      JSON.stringify({ type: "local", url: "ws://127.0.0.1:51234/ws", token: "a".repeat(64) }),
    ),
  ).toEqual({ url: "ws://127.0.0.1:51234/ws", token: "a".repeat(64) });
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
