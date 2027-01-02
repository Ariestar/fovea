import { expect, test } from "nsh/test";
import { toAgent } from "./model";

test("TUI availability comes from the host, not a guessed adapter name", () => {
  const profile = { id: "agent-1", name: "Agent", executable: "/bin/claude-agent-acp" };
  expect(toAgent(profile)?.interactive).toBeUndefined();
  expect(toAgent({ ...profile, interactive: "true" })?.interactive).toBeUndefined();
  expect(toAgent({ ...profile, executable: "/custom/adapter", interactive: true })?.interactive).toBe(true);
});
