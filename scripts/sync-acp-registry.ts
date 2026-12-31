// Refresh the reviewed PATH discovery snapshot. Never install or run a distribution.
const url = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
if (!response.ok) throw new Error(`Registry returned ${response.status}`);
const { version, agents } = await response.json();
if (version !== "1.0.0" || !Array.isArray(agents) || !agents.length) throw new Error("Invalid ACP registry");
// Package names do not reliably identify installed commands. Only include verified bins.
const packages = new Map(Object.entries({
  "@augmentcode/auggie": "auggie", cline: "cline", "@tencent-ai/codebuddy-code": "codebuddy-code",
  "deepagents-acp": "deepagents-acp", dimcode: "dimcode", "glm-acp-agent": "glm-acp-agent",
  "pi-acp": "pi-acp", "@qoder-ai/qodercli": "qodercli", "@xai-official/grok": "grok",
}));
const entries = [];
for (const { id, name, distribution } of agents) {
  if (["claude-acp", "codex-acp", "opencode", "opencode-v2", "gemini", "qwen-code", "cursor", "github-copilot-cli", "goose"].includes(id)) continue;
  const commands = new Map<string, string[]>();
  for (const { cmd, args = [] } of Object.values(distribution.binary ?? {}) as {cmd: string, args?: string[]}[]) {
    const bin = cmd.split(/[\\/]/).pop()!.replace(/\.exe$/, "");
    if (/^[a-z][a-z0-9-]*$/.test(bin)) commands.set(bin, args);
  }
  const pkg = distribution.npx?.package;
  const installed = pkg && packages.get(pkg.slice(0, pkg.lastIndexOf("@")));
  if (installed) commands.set(installed, distribution.npx.args ?? []);
  if (commands.size !== 1) continue;
  const [[bin, args]] = commands;
  if (!/^[a-z0-9-]+$/.test(id) || typeof name !== "string" || !Array.isArray(args) || !args.every(s => /^[\w=-]+$/.test(s))) throw new Error(`Invalid entry ${id}`);
  entries.push({ id, name, bin, args });
}
if (!entries.length) throw new Error("No supported registry entries");
await Bun.write(new URL("../crates/fovead/src/acp-registry.json", import.meta.url), JSON.stringify(entries, null, 2) + "\n");
console.log(`${entries.length} ACP commands for review`);
