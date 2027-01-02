import { expect, test } from "bun:test";
import contract from "../contracts/wire.json";
import {
  CLIENT_CAPABILITIES,
  EVENT_FIELDS,
  PROTOCOL_VERSION,
  REQUEST_FIELDS,
  SERVER_CAPABILITIES,
  SUPPORTED_PROTOCOL_VERSIONS,
  WIRE_ERROR_CODES,
} from "../apps/fovea/src/protocol";

test("contracts/wire.json matches the TypeScript wire definition", () => {
  expect(contract.protocolVersion).toBe(PROTOCOL_VERSION);
  expect(contract.supportedProtocolVersions).toEqual([
    ...SUPPORTED_PROTOCOL_VERSIONS,
  ]);
  expect(contract.clientCapabilities).toEqual([...CLIENT_CAPABILITIES]);
  expect(contract.serverCapabilities).toEqual([...SERVER_CAPABILITIES]);
  expect(contract.errorCodes).toEqual([...WIRE_ERROR_CODES]);
  expect(contract.requests).toEqual(
    Object.fromEntries(
      Object.entries(REQUEST_FIELDS).map(([type, fields]) => [
        type,
        [...fields],
      ]),
    ),
  );
  expect(contract.events).toEqual(
    Object.fromEntries(
      Object.entries(EVENT_FIELDS).map(([type, fields]) => [
        type,
        [...fields],
      ]),
    ),
  );
});

test("contract declares workspaceGeneration and structured error codes", () => {
  expect(contract.requests.prompt).toContain("workspaceGeneration");
  expect(contract.events.error).toContain("code");
  for (const code of [
    "SUBSCRIBER_LAGGED",
    "REPLAY_EXPIRED",
    "RUN_FAILED",
    "RUN_CANCELLED",
    "SCOPE_CHANGED",
  ]) {
    expect(contract.errorCodes).toContain(code);
  }
  for (const capability of CLIENT_CAPABILITIES) {
    expect(SERVER_CAPABILITIES).toContain(capability);
  }
});
