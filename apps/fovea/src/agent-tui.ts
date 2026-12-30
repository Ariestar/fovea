import type { AgentInfo } from "./model";

const TUI_BY_ADAPTER: Record<string, string> = {
  "claude": "claude",
  "claude-agent-acp": "claude",
  "claude-code-acp": "claude",
  "codex-acp": "codex",
  "codex": "codex",
  "opencode": "opencode",
  "opencode-ai": "opencode",
  "gemini": "gemini",
  "qwen": "qwen",
  "qwen-code": "qwen",
  "copilot": "copilot",
  "cursor-agent": "cursor-agent",
  "goose": "goose",
};

/** Interactive CLI for an ACP adapter, when the adapter belongs to a known agent. */
export function agentTuiCommand(agent: AgentInfo | null): string | null {
  const executable = agent?.executable?.trim();
  if (!executable) return null;
  const base = executable.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase() ?? "";
  return TUI_BY_ADAPTER[base] ?? null;
}
