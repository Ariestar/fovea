import { expect, test } from "nsh/test";
import { agentTuiCommand } from "./agent-tui";
import type { AgentInfo } from "./model";

function agent(executable?: string): AgentInfo {
  return { id: "agent-1", name: "Agent", executable };
}

test("maps known ACP adapters to their interactive CLI", () => {
  expect(agentTuiCommand(agent("/usr/local/bin/claude-agent-acp"))).toBe("claude");
  expect(agentTuiCommand(agent("C:\\\\Tools\\\\opencode.exe"))).toBe("opencode");
  expect(agentTuiCommand(agent("/opt/bin/codex-acp"))).toBe("codex");
  expect(agentTuiCommand(agent("/opt/bin/cursor-agent"))).toBe("cursor-agent");
});

test("does not guess a TUI for unknown or missing adapters", () => {
  expect(agentTuiCommand(agent("/custom/my-acp-adapter"))).toBeNull();
  expect(agentTuiCommand(agent())).toBeNull();
  expect(agentTuiCommand(null)).toBeNull();
});
