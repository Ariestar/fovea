import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import { agentCapabilityLedger, capabilityStatusLabel } from "./agentCapabilityLedger";
import type { AgentInfo } from "../model";

setLocale("en");

const agent: AgentInfo = { id: "a", name: "Agent", interactive: true, executable: "/bin/a" };

test("capability ledger reports declared ACP facts and unverified gaps truthfully", () => {
  const rows = agentCapabilityLedger({
    agent,
    probe: { agentId: "a", executable: "/bin/a", exists: true, ok: true, version: "1.2.3", detail: null },
    config: {
      current: "m1",
      models: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }],
      options: [{ id: "effort", name: "Effort", current: "high", values: [{ value: "high", name: "High" }] }],
      mode: "plan",
      modes: [{ id: "plan", name: "Plan", description: "" }, { id: "build", name: "Build", description: "" }],
    },
    commands: [{ name: "review" }, { name: "test" }, { name: "explain" }],
    integrations: {
      agentId: "a",
      adapter: "claude-code",
      mcpServers: ["magpie"],
      skills: ["review", "test"],
      detail: null,
    },
    online: true,
  });
  expect(rows.find((row) => row.id === "acp")?.status).toBe("observed");
  expect(rows.find((row) => row.id === "models")?.detail).toContain("2");
  expect(rows.find((row) => row.id === "options")?.status).toBe("declared");
  expect(rows.find((row) => row.id === "commands")?.detail).toContain("3");
  expect(rows.find((row) => row.id === "skills")?.status).toBe("observed");
  expect(rows.find((row) => row.id === "mcp")?.detail).toContain("1 MCP servers");
  expect(rows.find((row) => row.id === "tui")?.status).toBe("available");
  expect(rows.find((row) => row.id === "account")?.status).toBe("unverified");
});

test("capability ledger does not invent capabilities without declarations", () => {
  const rows = agentCapabilityLedger({
    agent: { ...agent, interactive: false },
    probe: null,
    config: null,
    commands: [],
    integrations: null,
    online: false,
  });
  expect(rows.every((row) => row.status === "unverified" || row.status === "unsupported")).toBe(true);
  expect(rows.find((row) => row.id === "models")?.status).toBe("unverified");
  expect(rows.find((row) => row.id === "tui")?.status).toBe("unsupported");
  expect(capabilityStatusLabel("unverified")).toBe("Unverified");
});
