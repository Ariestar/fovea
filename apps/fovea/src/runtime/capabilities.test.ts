import { expect, test } from "nsh/test";
import type { AgentCapabilityCache } from "../persistence";
import type { AgentModelConfig } from "../store/types";
import {
  capabilityKeyTargetsAgent,
  capabilityKeyTargetsSession,
  capabilityScopeKey,
  CapabilityRuntime,
} from "./capabilities";
import type { CapabilityScope } from "./capabilities";

function scope(overrides: Partial<CapabilityScope> = {}): CapabilityScope {
  return {
    homeId: "home-1",
    conversationId: "conv-1",
    agentId: "agent-a",
    projectId: "project-1",
    worktreePath: null,
    worktreeBranch: null,
    workspaceGeneration: 1,
    ...overrides,
  };
}

function config(optionId: string): AgentModelConfig {
  return {
    current: "model-1",
    models: [{ value: "model-1", name: "Model 1" }],
    options: [
      {
        id: optionId,
        name: optionId,
        current: "high",
        values: [{ value: "high", name: "High" }],
      },
    ],
    mode: "plan",
    modes: [{ id: "plan", name: "Plan", description: "Plan mode" }],
  };
}

test("capability keys separate session, scope, and workspace generation", () => {
  const base = capabilityScopeKey(scope());
  expect(capabilityScopeKey(scope())).toBe(base);
  expect(capabilityScopeKey(scope({ conversationId: "conv-2" }))).not.toBe(base);
  expect(capabilityScopeKey(scope({ agentId: "agent-b" }))).not.toBe(base);
  expect(capabilityScopeKey(scope({ projectId: "project-2" }))).not.toBe(base);
  expect(capabilityScopeKey(scope({ worktreePath: "/w/a" }))).not.toBe(base);
  expect(capabilityScopeKey(scope({ workspaceGeneration: 2 }))).not.toBe(base);
  expect(capabilityKeyTargetsSession(base, "home-1", "conv-1", "agent-a")).toBe(true);
  expect(capabilityKeyTargetsSession(base, "home-1", "conv-2")).toBe(false);
  expect(capabilityKeyTargetsAgent(base, "home-1", "agent-a")).toBe(true);
  expect(capabilityKeyTargetsAgent(base, "home-2", "agent-a")).toBe(false);
});

test("session and agent declarations do not overwrite each other", () => {
  const runtime = new CapabilityRuntime();
  const first = capabilityScopeKey(scope());
  const second = capabilityScopeKey(scope({ conversationId: "conv-2" }));
  const scoped = capabilityScopeKey(scope({ projectId: "project-2", workspaceGeneration: 3 }));

  runtime.setConfig(first, config("thought_level"));
  runtime.setCommands(first, [{ name: "review", description: "Review" }]);
  runtime.setConfig(second, config("reasoning"));
  runtime.setCommands(second, [{ name: "compact", description: "Compact" }]);
  runtime.setConfig(scoped, config("scoped"));

  expect(runtime.configFor(first)?.options[0]?.id).toBe("thought_level");
  expect(runtime.configFor(second)?.options[0]?.id).toBe("reasoning");
  expect(runtime.configFor(scoped)?.options[0]?.id).toBe("scoped");
  expect(runtime.commandsFor(first).map((command) => command.name)).toEqual(["review"]);
  expect(runtime.commandsFor(second).map((command) => command.name)).toEqual(["compact"]);
  expect(runtime.configFor(capabilityScopeKey(scope({ workspaceGeneration: 9 })))).toBe(null);

  runtime.deleteSession("home-1", "conv-2", "agent-a");
  expect(runtime.configFor(second)).toBe(null);
  expect(runtime.commandsFor(second)).toEqual([]);
  expect(runtime.configFor(first)).not.toBe(null);
  expect(runtime.configFor(scoped)).not.toBe(null);

  runtime.deleteAgent("home-1", "agent-a");
  expect(runtime.configFor(first)).toBe(null);
  expect(runtime.configFor(scoped)).toBe(null);
});

test("capability cache round trips and keeps the latest agent fallback", () => {
  const runtime = new CapabilityRuntime();
  const first = capabilityScopeKey(scope());
  const second = capabilityScopeKey(scope({ conversationId: "conv-2" }));
  runtime.setConfig(first, config("thought_level"));
  runtime.setCommands(first, [{ name: "review", description: "Review" }]);
  runtime.setConfig(second, config("latest"));
  runtime.setCommands(second, [{ name: "compact", description: "Compact" }]);

  expect(runtime.latestConfigForAgent("home-1", "agent-a")?.options[0]?.id).toBe("latest");
  expect(runtime.latestCommandsForAgent("home-1", "agent-a").map((command) => command.name)).toEqual([
    "compact",
  ]);

  const cache: Record<string, AgentCapabilityCache> = runtime.toCache();
  expect(Object.keys(cache).length).toBe(2);
  const restored = new CapabilityRuntime(cache);
  expect(restored.configFor(first)?.options[0]?.id).toBe("thought_level");
  expect(restored.commandsFor(first).map((command) => command.name)).toEqual(["review"]);
  expect(restored.configFor(second)?.options[0]?.id).toBe("latest");
});
